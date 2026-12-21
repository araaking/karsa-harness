// The runner behind the `subagent` tool: a fresh child agent with the parent's tools (minus
// `subagent` itself), the parent's gate, a shared cost budget, and its own in-memory log.

import { createTodoTool } from "../tools";
import { Agent, createMemorySink, type CompactionSummaryResult, type Hooks, type Tool } from "../core";
import { costOf, type LlmClient, type PriceOverrides } from "../llm";
import type { Config, FallbackPolicy, SessionModeName, SubagentConfig } from "../config";
import { errorMessage } from "./deps";
import { filterToolsForMode } from "./session-toolset";
import type { RunSubagent } from "./subagent";

export type PlanUpdate = (
  entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: "high" | "medium" | "low" }[],
  planId?: string,
) => void | Promise<void>;

export interface SubagentRunnerInputs {
  config: Pick<Config, "limits" | "compaction">;
  subagent: SubagentConfig;
  sessionId: string;
  cwd: string;
  system: string;
  /** The parent agent, once built (for its live model and cost). */
  parent: () => Agent | undefined;
  /** Model used when the parent has none yet and the config pins none. */
  defaultModel: string;
  /** Client for a model the config pins for subagents; otherwise `mainLlm` is shared. */
  mainLlm: LlmClient;
  primaryLlm?: LlmClient | undefined;
  wrapFallbacks?: ((client: LlmClient, policy?: FallbackPolicy) => LlmClient) | undefined;
  clientForModel: (model: string) => LlmClient;
  windowOf: (model: string) => number | undefined;
  /** The parent's tools minus `subagent`, read at run time (they follow mode switches). */
  childTools: () => Tool[];
  mode: () => SessionModeName;
  gate: () => Hooks["beforeToolCall"] | undefined;
  afterToolCall?: Hooks["afterToolCall"] | undefined;
  compactWith?: ((prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>) | undefined;
  priceOverrides: PriceOverrides;
  now: () => number;
  onPlan?: PlanUpdate | undefined;
  onWarning: (message: string) => void;
}

export function buildSubagentRunner(inputs: SubagentRunnerInputs): RunSubagent {
  const { subagent: cfg, config } = inputs;
  return async (promptText, signal) => {
    const parent = inputs.parent();
    // The parent's CURRENT model (it may have been switched live via ACP set_model), unless
    // the config pins a subagent model of its own.
    const childModel = cfg.model ?? parent?.model ?? inputs.defaultModel;
    const childLlm =
      cfg.model !== undefined
        ? inputs.wrapFallbacks
          ? inputs.wrapFallbacks(inputs.clientForModel(childModel), cfg.fallback)
          : inputs.clientForModel(childModel)
        : cfg.fallback === "none"
          ? (inputs.primaryLlm ?? inputs.mainLlm)
          : inputs.mainLlm;
    const childWindow = inputs.windowOf(childModel);
    // The child shares the session's remaining cost budget instead of spending a fresh one
    // per delegation (its spend is also absorbed into the parent's totals when it returns).
    const maxCost = config.limits.maxCostUsd;
    const parentCost = parent?.cost;
    const childMaxCost =
      maxCost === undefined ? undefined : parentCost === undefined ? maxCost : Math.max(0, maxCost - parentCost);
    let calls = 0;
    const childTools = filterToolsForMode(
      inputs.childTools().map((t) => (t.name === "todo" ? createTodoTool() : t)),
      inputs.mode(),
    );
    const child = new Agent({
      llm: childLlm,
      model: childModel,
      system: inputs.system,
      ...(inputs.compactWith ? { compactWith: inputs.compactWith } : {}),
      tools: childTools,
      sessionId: `${inputs.sessionId}-sub`,
      cwd: inputs.cwd,
      limits: {
        maxTurns: cfg.maxTurns,
        ...(childMaxCost !== undefined ? { maxCostUsd: childMaxCost } : {}),
        ...(childWindow !== undefined ? { contextWindow: childWindow } : {}),
        ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
        ...(config.compaction?.prune !== undefined ? { prune: { enabled: config.compaction.prune } } : {}),
        ...(config.limits.loopGuard !== undefined ? { loopGuard: config.limits.loopGuard } : {}),
      },
      hooks: {
        beforeToolCall:
          inputs.gate() ??
          (async () => ({ decision: "deny" as const, source: "unattended" as const, reason: "no permission gate" })),
        ...(inputs.afterToolCall ? { afterToolCall: inputs.afterToolCall } : {}),
      },
      sink: createMemorySink(),
      costOf: (m, usage) => costOf(m, usage, inputs.priceOverrides),
      now: inputs.now,
      onInternalError: (e) => inputs.onWarning(`subagent internal error: ${errorMessage(e)}`),
    });
    child.subscribe((event) => {
      if (event.type === "turn_start") calls++;
    });
    const onAbort = () => child.abort();
    if (signal) {
      if (signal.aborted) child.abort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    const emitPlan = async (status: "in_progress" | "completed" | "failed"): Promise<void> => {
      if (inputs.onPlan === undefined) return;
      const flat = promptText.replace(/\s+/g, " ").trim();
      const label = `${status === "failed" ? "[failed] " : ""}Subagent: ${
        flat.length > 80 ? `${flat.slice(0, 77)}...` : flat
      }`;
      const mappedStatus = status === "failed" ? ("completed" as const) : status;
      try {
        await inputs.onPlan([{ content: label, status: mappedStatus, priority: "medium" }], "karsa-plan");
      } catch (e) {
        inputs.onWarning(`plan update failed: ${errorMessage(e)}`);
      }
    };
    try {
      await emitPlan("in_progress");
      const result = await child.prompt(promptText);
      parent?.absorbUsage(child.usage, child.cost);
      await emitPlan(result.stopReason === "end_turn" ? "completed" : "failed");
      const last = [...child.messages].reverse().find((m) => m.role === "assistant");
      const text = last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
      return { text, modelCalls: calls, costUsd: child.cost, stopReason: result.stopReason };
    } catch (e) {
      parent?.absorbUsage(child.usage, child.cost);
      await emitPlan("failed");
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}
