// The runner behind the `subagent` tool: a fresh child agent with the parent's tools (minus
// `subagent` itself), the parent's gate, a shared cost budget, and its own in-memory log.

import { createTodoTool } from "../../tools";
import { Agent, createMemorySink, type CompactionSummaryResult, type Hooks, type Tool } from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import type { Config, FallbackPolicy, SessionModeName, SubagentConfig } from "../../config";
import type { PathRules } from "../../prompt";
import { composeAfterToolCall } from "./after-tool";
import { errorMessage } from "../deps";
import { filterToolsForMode } from "./session-toolset";
import type { RunSubagent } from "./subagent";
import type { EditBatches } from "./verify";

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
  /** A new `read`/`write`/`edit` set: one child's record of what it has read, shared with nobody. */
  ownFileTools: () => Tool[];
  mode: () => SessionModeName;
  gate: () => Hooks["beforeToolCall"] | undefined;
  verifyHook?: Hooks["afterToolCall"] | undefined;
  pathRules?: PathRules | undefined;
  /** Fed with each child's replies, for the `[verify]` hook. */
  batches: EditBatches;
  compactWith?: ((prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>) | undefined;
  priceOverrides: PriceOverrides;
  now: () => number;
  onPlan?: PlanUpdate | undefined;
  /** The daily / monthly cap, given what the running sub-agents have spent. */
  overSpendCap?: (childrenCost: number) => string | undefined;
  onWarning: (message: string) => void;
}

export function buildSubagentRunner(inputs: SubagentRunnerInputs): RunSubagent {
  const { subagent: cfg, config } = inputs;
  /** Sub-agents running right now; their spend is not in the parent's totals yet. */
  const running = new Set<Agent>();
  const spent = (): number | undefined => {
    let total = inputs.parent()?.cost;
    for (const child of running) {
      if (total === undefined || child.cost === undefined) return undefined;
      total += child.cost;
    }
    return total;
  };
  const runningCost = (): number => [...running].reduce((sum, child) => sum + child.knownCost, 0);
  const budgetSpent = (): boolean => {
    const max = config.limits.maxCostUsd;
    const total = spent();
    return max !== undefined && total !== undefined && total >= max;
  };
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
    // All sub-agents share the session's one cost budget: the child's own limit is what is left
    // now, and it is stopped as soon as parent and all children together have used the rest.
    const maxCost = config.limits.maxCostUsd;
    const used = spent();
    const childMaxCost = maxCost === undefined ? undefined : Math.max(0, maxCost - (used ?? 0));
    let overBudget = false;
    let calls = 0;
    // Tools that keep state about this conversation are the child's own: the parent's would tell the
    // child (and be told by it) what was read and what is left to do.
    const own = new Map([...inputs.ownFileTools(), createTodoTool()].map((t) => [t.name, t]));
    const childTools = filterToolsForMode(
      inputs.childTools().map((t) => own.get(t.name) ?? t),
      inputs.mode(),
    );
    // The child has its own history, so it is shown the rules on its own.
    const rules = inputs.pathRules?.fork();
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
        afterToolCall: composeAfterToolCall(inputs.onWarning, inputs.verifyHook, rules?.afterToolCall),
        spendCheck: async () => () => inputs.overSpendCap?.(runningCost()),
      },
      sink: createMemorySink(),
      costOf: (m, usage) => costOf(m, usage, inputs.priceOverrides),
      now: inputs.now,
      onInternalError: (e) => inputs.onWarning(`subagent internal error: ${errorMessage(e)}`),
    });
    child.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") inputs.batches.note(event.message.content);
      if (event.type === "compaction") rules?.reset();
      if (event.type !== "turn_start") return;
      if (budgetSpent()) {
        overBudget = true;
        child.abort();
      } else {
        calls++;
      }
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
    /** Moves the child's spend into the parent's totals, exactly once. */
    const settle = (): void => {
      if (running.delete(child)) parent?.absorbUsage(child.usage, child.cost);
    };
    running.add(child);
    try {
      await emitPlan("in_progress");
      const result = await child.prompt(promptText);
      settle();
      const stopReason = overBudget ? ("max_turn_requests" as const) : result.stopReason;
      await emitPlan(stopReason === "end_turn" ? "completed" : "failed");
      const last = [...child.messages].reverse().find((m) => m.role === "assistant");
      const text = last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
      return { text, modelCalls: calls, costUsd: child.cost, stopReason };
    } catch (e) {
      settle();
      await emitPlan("failed");
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}
