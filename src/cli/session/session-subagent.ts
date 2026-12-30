// The runner behind the `subagent` tool: a fresh child agent with the parent's tools (minus
// `subagent` itself), the parent's gate, limits, redactor and hooks, a shared cost budget, and its
// own log.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  Agent,
  createFileSink,
  createMemorySink,
  replaySession,
  type CompactionSummaryResult,
  type CompiledStreamRule,
  type Hooks,
  type Message,
  type SecretRedactor,
  type Tool,
} from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import { subagentsDir, type Config, type FallbackPolicy, type SessionModeName, type SubagentConfig } from "../../config";
import type { PathRules } from "../../prompt";
import { createChildWorktree, type ChildWorktree } from "../store/child-worktree";
import { composeAfterToolCall } from "./after-tool";
import { loadAgentProfiles, resolveTierModel, type AgentProfile } from "./agent-profiles";
import { isolationGate, restrictedGate, type ChildGate } from "./child-gate";
import { wrapChildResult } from "./child-result";
import { childToolset, type ChildFolders } from "./child-tools";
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
  /**
   * One child's own tools: its record of what it has read and its todo list are shared with nobody.
   * With `worktree`, every folder-bound tool works there.
   */
  ownFileTools: (worktree?: ChildFolders) => Tool[];
  mode: () => SessionModeName;
  gate: () => ChildGate | undefined;
  /** Unattended permission gate for background children so they never hang waiting on a prompt. */
  unattendedGate?: (() => ChildGate | undefined) | undefined;
  /** The session's gate and `post_tool` hooks, judged against a worktree instead of the session folder. */
  worktreeHooks?: ((cwd: string) => { gate: ChildGate; postTool?: Hooks["afterToolCall"] | undefined }) | undefined;
  verifyHook?: Hooks["afterToolCall"] | undefined;
  /** The user's `post_tool` hooks, run for a child's calls as for the parent's. */
  postTool?: Hooks["afterToolCall"] | undefined;
  pathRules?: PathRules | undefined;
  streamRules?: CompiledStreamRule[] | undefined;
  redactor?: SecretRedactor | undefined;
  /** `--max-time`; else `[limits] max_wall_s`. */
  maxWallS?: number | undefined;
  platform?: string | undefined;
  homedir?: string | undefined;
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

const DENY_ALL: ChildGate = async () => ({ decision: "deny", source: "unattended", reason: "no permission gate" });
const DENY_BACKGROUND: ChildGate = async () => ({
  decision: "deny",
  source: "unattended",
  reason: "background sub-agent cannot prompt for permission",
});

/** The worktree's changes as text for the result. The worktree is removed only once they are captured. */
async function harvest(worktree: ChildWorktree, onWarning: (message: string) => void): Promise<string> {
  let diff: string;
  try {
    diff = await worktree.diff();
  } catch (e) {
    return `[the worktree diff could not be captured (${errorMessage(e)}); the worktree was kept at ${worktree.path}]`;
  }
  await worktree.cleanup().catch((e) => onWarning(`could not remove the worktree ${worktree.path}: ${errorMessage(e)}`));
  return `[worktree diff (not merged)]:\n${diff || "(no changes)"}`;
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
  const redact = (text: string): string => inputs.redactor?.redact(text) ?? text;
  return async (promptText, signal, callOpts = {}) => {
    const parent = inputs.parent();
    const profiles = inputs.home
      ? loadAgentProfiles({ home: inputs.home, cwd: inputs.cwd, trusted: inputs.trusted === true })
      : new Map<string, AgentProfile>();
    const profile = callOpts.agent ? profiles.get(callOpts.agent) : undefined;
    if (callOpts.agent && !profile) {
      const names = [...profiles.keys()];
      throw new Error(
        `Unknown agent profile "${callOpts.agent}".${names.length > 0 ? ` Available: ${names.join(", ")}` : " No profiles found."}`,
      );
    }
    if (profile?.error !== undefined) throw new Error(`Agent profile "${profile.name}" is not usable: ${profile.error}`);

    const persist = cfg.persist !== false && inputs.sessionDir !== undefined;
    const maxResumes = cfg.maxResumes ?? 3;
    let childId = randomUUID().slice(0, 8);
    let resumeState:
      | {
          messages: Message[];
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

    // Optional git worktree isolation for writer children (F2-18, off unless `[subagent] worktree`).
    let worktree: ChildWorktree | undefined;
    if (callOpts.isolation === "worktree") {
      if (cfg.worktree !== true) throw new Error("Worktree isolation is off ([subagent] worktree = true turns it on).");
      if (!inputs.home) throw new Error("Worktree isolation requires Karsa home path.");
      worktree = await createChildWorktree({ home: inputs.home, sessionId: inputs.sessionId, childId, repoCwd: inputs.cwd });
    }
    const childCwd = worktree?.cwd ?? inputs.cwd;

    // Isolated toolset (F1-10): strips delegation, ask_user, skill_manage, memory writes, and deny_tools.
    const own = new Map(inputs.ownFileTools(worktree).map((t) => [t.name, t]));
    // In a worktree, a tool that was not rebuilt for it may only read: it would write to the session folder.
    const replaced = inputs.childTools().flatMap((t) => own.get(t.name) ?? (worktree && t.readOnly !== true ? [] : t));
    const isolated = childToolset(replaced, callOpts.kind ?? "general", cfg.denyTools ?? [], inputs.memoryToolNames);
    const childTools = filterToolsForMode(isolated, inputs.mode());

    // The parent's gate (or, for a worktree, the same rules judged there), only ever made narrower.
    const inWorktree = worktree ? inputs.worktreeHooks?.(childCwd) : undefined;
    let gate: ChildGate = worktree
      ? (inWorktree?.gate ?? DENY_ALL)
      : callOpts.background
        ? (inputs.unattendedGate?.() ?? DENY_BACKGROUND)
        : (inputs.gate() ?? DENY_ALL);
    if (profile && (profile.groups || profile.editGlobs)) {
      gate = restrictedGate(gate, {
        restriction: {
          ...(profile.groups ? { groups: profile.groups } : {}),
          ...(profile.editGlobs ? { editGlobs: profile.editGlobs } : {}),
        },
        cwd: childCwd,
        platform: inputs.platform,
        readOnlyTools: new Set(childTools.filter((t) => t.readOnly === true).map((t) => t.name)),
      });
    }
    if (worktree) {
      gate = isolationGate(gate, { worktree: worktree.path, repoRoot: worktree.repoRoot, cwd: inputs.cwd, homedir: inputs.homedir });
    }

    let child: Agent | undefined;
    const watchdog = createChildWatchdog({
      ...(cfg.stallIdleS !== undefined ? { stallIdleS: cfg.stallIdleS } : {}),
      ...(cfg.stallToolS !== undefined ? { stallToolS: cfg.stallToolS } : {}),
      ...(cfg.timeoutS !== undefined ? { timeoutS: cfg.timeoutS } : {}),
      now: inputs.now,
      onStall(reason) {
        stallReason = reason;
        child?.abort();
      },
    });
    // A child waiting for the user (or behind another child's question) is not stuck.
    const watchedGate: ChildGate = async (call, gateSignal) => {
      watchdog.noteProgress("ask_start");
      try {
        return await gate(call, gateSignal);
      } finally {
        watchdog.noteProgress("ask_end");
      }
    };

    // Project rules and `[verify]` are about the session folder, so a worktree child gets neither.
    const rules = worktree ? undefined : inputs.pathRules?.fork();
    const afterToolCall = composeAfterToolCall(
      inputs.onWarning,
      ...(worktree ? [inWorktree?.postTool] : [inputs.verifyHook, rules?.afterToolCall, inputs.postTool]),
    );
    const maxWallS = inputs.maxWallS ?? config.limits.maxWallS;
    const system = [
      inputs.system,
      ...(profile?.prompt ? [profile.prompt] : []),
      ...(worktree
        ? [`You work in an isolated git worktree at ${childCwd}. Use paths relative to it. Your changes are returned to the caller as a diff; they are not merged.`]
        : []),
    ].join("\n\n");
    const onAbort = () => child?.abort();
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
      if (child && running.delete(child)) parent?.absorbUsage(child.usage, child.cost);
    };
    try {
      const sink =
        persist && inputs.sessionDir
          ? (() => {
              const d = subagentsDir(inputs.sessionDir);
              mkdirSync(d, { recursive: true, mode: 0o700 });
              return createFileSink(join(d, `${childId}.jsonl`));
            })()
          : createMemorySink();
      const maxTurns = profile?.maxTurns;
      const agent = new Agent({
        llm: childLlm,
        model: childModel,
        system,
        ...(inputs.compactWith ? { compactWith: inputs.compactWith } : {}),
        tools: childTools,
        sessionId: `${inputs.sessionId}-sub-${childId}`,
        cwd: childCwd,
        limits: {
          // A project's own profile may shorten a child's run, not lengthen it.
          maxTurns:
            maxTurns === undefined ? cfg.maxTurns : profile?.source === "project" ? Math.min(maxTurns, cfg.maxTurns) : maxTurns,
          ...(childMaxCost !== undefined ? { maxCostUsd: childMaxCost } : {}),
          ...(childWindow !== undefined ? { contextWindow: childWindow } : {}),
          ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
          ...(config.compaction?.prune !== undefined ? { prune: { enabled: config.compaction.prune } } : {}),
          ...(config.limits.loopGuard !== undefined ? { loopGuard: config.limits.loopGuard } : {}),
          ...(config.limits.repetitionGuard !== undefined ? { repetitionGuard: config.limits.repetitionGuard } : {}),
          ...(maxWallS !== undefined ? { maxWallS } : {}),
          ...(config.limits.maxTotalTokens !== undefined ? { maxTotalTokens: config.limits.maxTotalTokens } : {}),
          ...(config.limits.wrapUpAt !== undefined ? { wrapUpAt: config.limits.wrapUpAt } : {}),
        },
        ...(inputs.redactor ? { redactor: inputs.redactor } : {}),
        ...(inputs.streamRules && inputs.streamRules.length > 0 ? { streamRules: inputs.streamRules } : {}),
        hooks: {
          beforeToolCall: watchedGate,
          afterToolCall,
          spendCheck: async () => () => inputs.overSpendCap?.(runningCost()),
        },
        sink,
        costOf: (m, usage) => costOf(m, usage, inputs.priceOverrides),
        now: inputs.now,
        ...(resumeState ? { resume: resumeState } : {}),
        onInternalError: (e) => inputs.onWarning(`subagent internal error: ${errorMessage(e)}`),
      });
      child = agent;
      callOpts.onSteer?.((text) => agent.steer(text));
      agent.subscribe((event) => {
        if (event.type === "tool_execution_start") watchdog.noteProgress("tool_start");
        else if (event.type === "tool_execution_end") watchdog.noteProgress("tool_end");
        else if (event.type === "message_update" || event.type === "turn_end") watchdog.noteProgress("idle");
        if (event.type === "message_end" && event.message.role === "assistant") inputs.batches.note(event.message.content);
        if (event.type === "compaction") rules?.reset();
        if (event.type !== "turn_start") return;
        // A cancel that came before the child's prompt began had nothing to abort yet.
        if (signal?.aborted) agent.abort();
        else if (budgetSpent()) {
          overBudget = true;
          agent.abort();
        } else {
          calls++;
        }
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      running.add(agent);
      await emitPlan("in_progress");
      const result = signal?.aborted ? { stopReason: "cancelled" as const } : await agent.prompt(promptText);
      settle();
      await agent.close();
      const stopReason = overBudget || stallReason ? ("max_turn_requests" as const) : result.stopReason;
      await emitPlan(stopReason === "end_turn" ? "completed" : "failed");
      const last = [...agent.messages].reverse().find((m) => m.role === "assistant");
      let rawText = last ? last.content.map((c) => (c.type === "text" ? c.text : "")).join("") : "";
      const note = (text: string): void => {
        rawText = rawText ? `${rawText}\n\n${text}` : text;
      };
      if (stallReason) note(`[stopped by watchdog: ${stallReason}. Do not spawn an identical replacement.]`);
      else if ("error" in result && result.error !== undefined && !overBudget) note(`[stopped: ${result.error}]`);
      if (worktree) note(await harvest(worktree, inputs.onWarning));
      const wrapped = wrapChildResult(redact(rawText), {
        childId,
        ...(inputs.outputsDir ? { outputsDir: inputs.outputsDir } : {}),
        ...(cfg.maxResultChars !== undefined ? { maxChars: cfg.maxResultChars } : {}),
        injectionScan: config.security?.injectionScan === "warn",
        ...(persist ? { resumeId: childId } : {}),
      });
      return { text: wrapped.text, modelCalls: calls, costUsd: agent.cost, stopReason, ...(persist ? { resumeId: childId } : {}) };
    } catch (e) {
      settle();
      await child?.close().catch(() => {});
      await emitPlan("failed");
      if (!worktree) throw e;
      throw new Error(redact(`${errorMessage(e)}\n${await harvest(worktree, inputs.onWarning)}`));
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };
}
