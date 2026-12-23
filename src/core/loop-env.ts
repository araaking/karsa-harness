// What the parts of the agent loop share: its environment, its outcome and a few small helpers.

import type { AssistantMessage, LlmClient, Message, Usage } from "../llm/types";
import type { CompactionSettings, CompactionSummaryResult } from "./compaction";
import type { AgentEvent } from "./events";
import type { Hooks } from "./hooks";
import type { LoopGuard } from "./loop-guard";
import type { PruneSettings } from "./prune";
import type { CompiledStreamRule } from "./repetition";
import type { SecretRedactor } from "./secret-redact";
import type { EntryDataMap, EntryType } from "./session-log";
import type { StopReason, Tool, ToolResult } from "./types";
import type { UsageTracker } from "./usage";

export const INTERRUPTED_TEXT = "[interrupted by the user before this finished]";
export const CONTEXT_LIMIT_FRACTION = 0.85;

export const ABORTED = Symbol("aborted");

export interface ResolvedLimits {
  maxTurns: number;
  maxCostUsd?: number;
  contextWindow?: number;
  compaction?: CompactionSettings;
  parallelTools?: boolean;
  toolConcurrency?: "serial" | "safe" | "all";
  maxParallel?: number;
  lengthContinuations?: number;
  repetitionGuard?: "off" | "abort";
  maxWallS?: number;
  maxTotalTokens?: number;
  wrapUpAt?: number;
  /** Pruning of old tool output in the outgoing request (never the history). Absent = defaults (on). */
  prune?: Partial<PruneSettings>;
  /** `advisory` (default): reminders only. `strict`: a detected loop also ends the prompt. */
  loopGuard?: "advisory" | "strict";
}

/** Everything the loop needs; the Agent builds one per `prompt()`. */
export interface LoopEnv {
  llm: LlmClient;
  model: string;
  system: string;
  maxTokens?: number;
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "off";
  tools: Tool[];
  limits: ResolvedLimits;
  hooks: Partial<Hooks>;
  /** Live message history; the loop appends to it. */
  messages: Message[];
  usage: UsageTracker;
  /** The message that ends the prompt once its spending cap is reached (see `Hooks.spendCheck`). */
  spendCheck?: () => string | undefined;
  costOf?: (model: string, usage: Usage) => number | undefined;
  now: () => number;
  signal: AbortSignal;
  /** Resolves (with a marker) when `signal` aborts. */
  aborted: Promise<typeof ABORTED>;
  emit(event: AgentEvent): Promise<void>;
  log<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void>;
  internalError(err: unknown): void;
  /** Whether a follow-up prompt is queued (then the stop gate stays quiet: more work is coming). */
  hasFollowUps?: () => boolean;
  /** Takes the queued steering texts (see `Agent.steer`); empty when none. */
  takeSteering?: () => string[];
  /** Whether a steering text is queued (so an `end_turn` can still continue the prompt). */
  hasSteering?: () => boolean;
  /** Loop guard (repeat/cycle/failure-spiral detection); may persist across prompts (halved per prompt). */
  loopGuard?: LoopGuard;
  /** Set when the loop guard (strict mode) decided the run must stop; `runTurn` ends the prompt on it. */
  loopStop?: string;
  /** Ephemeral per-turn status line for the model; set by `runLoop` before each model call. */
  statusLine?: string;
  /** History size (estimated tokens) after the last compaction; kept by the Agent across prompts. */
  compaction: { mark?: number };
  /** Optional LLM summarizer for structured compaction (injected by the wiring layer). */
  compactWith?: (prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>;
  /** The session-scoped context blocks as they read now; a compaction attaches them again. */
  sessionContext?: () => Promise<string[]>;
  /** Looks up the spill file saved for a previous tool call (for hard-cleared stubs). */
  spillPath?: (toolCallId: string) => string | undefined;
  /** Records the spill file path emitted by a tool result (so later requests can name it). */
  recordSpillPath?: (toolCallId: string, path: string) => void;
  /** Optional secret redactor applied to tool results and live updates (F1-11). */
  redactor?: SecretRedactor;
  /** Optional compiled stream rules for TTSR-lite detection (F2-15). */
  streamRules?: CompiledStreamRule[];
  /** Runtime wall-clock/budget tracking fields initialized by `runLoop` (F1-09). */
  promptStartedAt?: number;
  pausedMs?: number;
  promptTokensStart?: number;
  wrapUpSent?: boolean;
  /** Runtime stop-gate / rejection / stream-rule state for this prompt (F1-05, F2-15). */
  userDeclinedInPrompt?: boolean;
  /** Identity of the current model reply's tool calls (see `ToolCallInfo.batch`). */
  batch?: object;
  stopNudges?: number;
  toolCallsSinceNudge?: number;
  lengthContinuationsUsed?: number;
  streamInterruptMessage?: string;
  /**
   * Reminders of non-interrupt stream rules still to be delivered before a model call. The Agent owns
   * the array, so a reminder on a final answer reaches the model with the next prompt.
   */
  streamReminders?: string[];
  /** Ids of the stream rules that fired in this prompt: a rule fires at most once per prompt. */
  streamRulesFired?: Set<string>;
}

export interface LoopOutcome {
  stopReason: StopReason;
  detail?: string;
  error?: string;
  /** The last assistant message this prompt added to the history. */
  message?: AssistantMessage;
}

export function createAbortedPromise(signal: AbortSignal): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
}

export function textResult(text: string, isError: boolean): ToolResult {
  return { content: [{ type: "text", text }], isError };
}

export { isRecord as isPlainObject } from "../shared/is-record";
