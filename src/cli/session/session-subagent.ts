// The runner behind the `subagent` tool: a fresh child agent with the parent's tools (minus
// `subagent` itself), the parent's gate, a shared cost budget, and its own in-memory log.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createTodoTool } from "../../tools";
import { Agent, createFileSink, createMemorySink, replaySession, type CompactionSummaryResult, type Hooks, type Tool } from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import { subagentsDir, type Config, type FallbackPolicy, type SessionModeName, type SubagentConfig, type ToolGroup } from "../../config";
import type { PathRules } from "../../prompt";
import { createChildWorktree } from "../store/child-worktree";
import { composeAfterToolCall } from "./after-tool";
import { loadAgentProfiles, resolveTierModel } from "./agent-profiles";
import { wrapChildResult } from "./child-result";
import { childToolset } from "./child-tools";
import { createChildWatchdog } from "./child-watchdog";
import { errorMessage } from "../deps";
import { filterToolsForMode } from "./session-toolset";
import type { RunSubagent } from "./subagent";
import type { EditBatches } from "./verify";

export type PlanUpdate = (
  entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: "high" | "medium" | "low" }[],
  planId?: string,
) => void | Promise<void>;

export interface SubagentRunnerInputs {
  config: Pick<Config, "limits" | "compaction" | "models" | "security">;
  subagent: SubagentConfig;
  home?: string;
  sessionDir?: string;
  outputsDir?: string;
  trusted?: boolean;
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
  /** Names of memory tools (mutating ones are denied to children). */
  memoryToolNames?: ReadonlySet<string>;
  /** A new `read`/`write`/`edit` set: one child's record of what it has read, shared with nobody. */
  ownFileTools: () => Tool[];
  mode: () => SessionModeName;
  gate: () => Hooks["beforeToolCall"] | undefined;
  /** Unattended permission gate for background children so they never hang waiting on a prompt. */
  unattendedGate?: (() => Hooks["beforeToolCall"] | undefined) | undefined;
  /** Optional factory to build a gate narrowed by an agent profile's `groups` / `edit_globs`. */
  gateForProfile?: ((restriction: { groups?: ToolGroup[]; editGlobs?: string[] }, background: boolean) => Hooks["beforeToolCall"]) | undefined;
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
  const resumeCounts = new Map<string, number>();
  return async (promptText, signal, callOpts = {}) => {
    const parent = inputs.parent();
    const profiles = inputs.home
      ? loadAgentProfiles({ home: inputs.home, cwd: inputs.cwd, trusted: inputs.trusted === true })
      : new Map();
    const profile = callOpts.agent ? profiles.get(callOpts.agent) : undefined;
    if (callOpts.agent && !profile) {
      const names = [...profiles.keys()];
      throw new Error(
        `Unknown agent profile "${callOpts.agent}".${names.length > 0 ? ` Available: ${names.join(", ")}` : " No profiles found."}`,
      );
    }

    const persist = cfg.persist !== false && inputs.sessionDir !== undefined;
    const maxResumes = cfg.maxResumes ?? 3;
    let childId = randomUUID().slice(0, 8);
    let resumeState:
      | {
          messages: import("../../core").Message[];
          lastSeq: number;
          headerWritten: boolean;
        }
      | undefined;
    if (callOpts.resume) {
      if (!persist || !inputs.sessionDir) throw new Error("Sub-agent resume requires [subagent] persist = true.");
      const safeResume = callOpts.resume.replace(/[^A-Za-z0-9_-]/g, "");
      if (safeResume !== callOpts.resume || safeResume === "") throw new Error(`Invalid sub-agent resume id: ${callOpts.resume}`);
      const seen = resumeCounts.get(safeResume) ?? 0;
      if (seen >= maxResumes) throw new Error(`Sub-agent "${safeResume}" reached max_resumes (${maxResumes}).`);
      const logPath = join(subagentsDir(inputs.sessionDir), `${safeResume}.jsonl`);
      if (!existsSync(logPath)) throw new Error(`Sub-agent transcript "${safeResume}" not found in this session.`);
      const parsed = replaySession(readFileSync(logPath, "utf8"), { tolerant: true });
      if (!parsed.ok) throw new Error(`Sub-agent transcript "${safeResume}" is unreadable: ${parsed.error}`);
      resumeCounts.set(safeResume, seen + 1);
      childId = safeResume;
      resumeState = { messages: parsed.replay.messages, lastSeq: parsed.replay.lastSeq, headerWritten: true };
    }

    // Optional git worktree isolation for writer children (F2-18).
    let worktree: Awaited<ReturnType<typeof createChildWorktree>> | undefined;
    let childCwd = inputs.cwd;
    if (callOpts.isolation === "worktree") {
      if (!inputs.home) throw new Error("Worktree isolation requires Karsa home path.");
      worktree = await createChildWorktree({
        home: inputs.home,
        sessionId: inputs.sessionId,
        childId,
        repoCwd: inputs.cwd,
      });
      childCwd = worktree.path;
    }

    const baseModel = cfg.model ?? parent?.model ?? inputs.defaultModel;
    const childModel = profile?.model ? resolveTierModel(profile.model, config.models, baseModel) : baseModel;
    const childLlm =
      childModel !== baseModel || cfg.model !== undefined
        ? inputs.wrapFallbacks
          ? inputs.wrapFallbacks(inputs.clientForModel(childModel), cfg.fallback)
          : inputs.clientForModel(childModel)
        : cfg.fallback === "none"
          ? (inputs.primaryLlm ?? inputs.mainLlm)
          : inputs.mainLlm;
    const childWindow = inputs.windowOf(childModel);
    const maxCost = config.limits.maxCostUsd;
    const used = spent();
    const childMaxCost = maxCost === undefined ? undefined : Math.max(0, maxCost - (used ?? 0));
    let overBudget = false;
    let stallReason: string | undefined;
    let calls = 0;

    // Isolated toolset (F1-10): strips delegation, ask_user, skill_manage, memory writes, and deny_tools.
    const own = new Map([...inputs.ownFileTools(), createTodoTool()].map((t) => [t.name, t]));
    const replaced = inputs.childTools().map((t) => own.get(t.name) ?? t);
    const isolated = childToolset(replaced, callOpts.kind ?? "general", cfg.denyTools ?? [], inputs.memoryToolNames);
    const childTools = filterToolsForMode(isolated, inputs.mode());
    const rules = inputs.pathRules?.fork();
    const sink =
      persist && inputs.sessionDir
        ? (() => {
            const d = subagentsDir(inputs.sessionDir);
            mkdirSync(d, { recursive: true, mode: 0o700 });
            return createFileSink(join(d, `${childId}.jsonl`));
          })()
        : createMemorySink();
    const childSystem = profile?.prompt ? `${inputs.system}\n\n${profile.prompt}` : inputs.system;
    const profileRestriction =
      profile && (profile.groups || profile.editGlobs)
        ? {
            ...(profile.groups ? { groups: profile.groups } : {}),
            ...(profile.editGlobs ? { editGlobs: profile.editGlobs } : {}),
          }
        : undefined;
    const childGate: NonNullable<Hooks["beforeToolCall"]> =
      profileRestriction && inputs.gateForProfile
        ? inputs.gateForProfile(profileRestriction, callOpts.background === true)
        : callOpts.background
          ? (inputs.unattendedGate?.() ??
              (async () => ({
                decision: "deny" as const,
                source: "unattended" as const,
                reason: "background sub-agent cannot prompt for permission",
              })))
          : (inputs.gate() ??
              (async () => ({
                decision: "deny" as const,
                source: "unattended" as const,
                reason: "no permission gate",
              })));
    const child = new Agent({
      llm: childLlm,
      model: childModel,
      system: childSystem,
      ...(inputs.compactWith ? { compactWith: inputs.compactWith } : {}),
      tools: childTools,
      sessionId: `${inputs.sessionId}-sub-${childId}`,
      cwd: childCwd,
      limits: {
        maxTurns: profile?.maxTurns ?? cfg.maxTurns,
        ...(childMaxCost !== undefined ? { maxCostUsd: childMaxCost } : {}),
        ...(childWindow !== undefined ? { contextWindow: childWindow } : {}),
        ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
        ...(config.compaction?.prune !== undefined ? { prune: { enabled: config.compaction.prune } } : {}),
        ...(config.limits.loopGuard !== undefined ? { loopGuard: config.limits.loopGuard } : {}),
      },
      hooks: {
        beforeToolCall: childGate,
        afterToolCall: composeAfterToolCall(inputs.onWarning, inputs.verifyHook, rules?.afterToolCall),
        spendCheck: async () => () => inputs.overSpendCap?.(runningCost()),
      },
      sink,
      costOf: (m, usage) => costOf(m, usage, inputs.priceOverrides),
      now: inputs.now,
      ...(resumeState ? { resume: resumeState } : {}),
      onInternalError: (e) => inputs.onWarning(`subagent internal error: ${errorMessage(e)}`),
    });
    callOpts.onSteer?.((text) => child.steer(text));
    const watchdog = createChildWatchdog({
      ...(cfg.stallIdleS !== undefined ? { stallIdleS: cfg.stallIdleS } : {}),
      ...(cfg.stallToolS !== undefined ? { stallToolS: cfg.stallToolS } : {}),
      ...(cfg.timeoutS !== undefined ? { timeoutS: cfg.timeoutS } : {}),
      now: inputs.now,
      onStall(reason) {
        stallReason = reason;
        child.abort();
      },
    });
    child.subscribe((event) => {
      if (event.type === "tool_execution_start") watchdog.noteProgress("tool_start");
      else if (event.type === "tool_execution_end") watchdog.noteProgress("tool_end");
      else if (event.type === "message_update" || event.type === "turn_end") watchdog.noteProgress("idle");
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
    const settle = (): void => {
      watchdog.dispose();
      if (running.delete(child)) parent?.absorbUsage(child.usage, child.cost);
    };
    running.add(child);
    try {
      await emitPlan("in_progress");
      const result = await child.prompt(promptText);
      settle();
      await child.close();
      const stopReason = overBudget || stallReason ? ("max_turn_requests" as const) : result.stopReason;
      await emitPlan(stopReason === "end_turn" ? "completed" : "failed");
      const last = [...child.messages].reverse().find((m) => m.role === "assistant");
      let rawText = last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
      if (stallReason) rawText = `${rawText ? `${rawText}\n\n` : ""}[stopped by watchdog: ${stallReason}. Do not spawn an identical replacement.]`;
      if (worktree) {
        const diff = await worktree.diff();
        rawText = `${rawText}\n\n[worktree diff (not merged)]:\n${diff || "(no changes)"}`;
      }
      const wrapped = wrapChildResult(rawText, {
        childId,
        ...(inputs.outputsDir ? { outputsDir: inputs.outputsDir } : {}),
        ...(cfg.maxResultChars !== undefined ? { maxChars: cfg.maxResultChars } : {}),
        injectionScan: config.security?.injectionScan === "warn",
        ...(persist ? { resumeId: childId } : {}),
      });
      return { text: wrapped.text, modelCalls: calls, costUsd: child.cost, stopReason, ...(persist ? { resumeId: childId } : {}) };
    } catch (e) {
      settle();
      await child.close().catch(() => {});
      await emitPlan("failed");
      throw e;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (worktree) await worktree.cleanup().catch(() => {});
    }
  };
}
