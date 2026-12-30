import type { Message } from "../llm/types";
import type { StopReason, ToolDescription, ToolResult } from "./types";

/**
 * Result of a permission check. `source` says who decided: a configured `rule`, the `user`
 * (interactively), `unattended` (non-interactive run), or `default` (no gate installed,
 * or the gate itself failed).
 */
export interface GateDecision {
  decision: "allow" | "deny";
  source: "rule" | "user" | "unattended" | "default";
  reason?: string;
}

export interface ToolCallInfo {
  id: string;
  name: string;
  args: unknown;
  /** Output of the tool's `describe(params)`; absent when the tool has none or it threw. */
  describe?: ToolDescription;
  /** Optional multi-target descriptions (e.g. `apply_patch`); policy evaluates every target. */
  resources?: ToolDescription[];
  /**
   * Set when the model reply this call came from holds several calls (compared by identity): a reject
   * note applies to the calls of one such batch only.
   */
  batch?: object;
  /** Optional preview callback run by the gate ONLY when the policy verdict is `ask`; secrets are masked. */
  preview?: (signal?: AbortSignal) => Promise<{ diff: string; files: string[]; truncated: boolean } | undefined>;
}

/**
 * Handed to `Hooks.onTurnEnd`. `userText` is the user's own text WITHOUT injected context blocks.
 * `assistantText` is the text of the final assistant message ("" if none).
 */
export interface TurnSnapshot {
  sessionId: string;
  userText: string;
  assistantText: string;
  messages: Message[];
  stopReason: StopReason;
}

export interface Hooks {
  /** Called once, at the first `prompt()` of a session, before the first user message is built. */
  onSessionStart(): Promise<void>;
  /**
   * Optional: called at the START of every `prompt()`, before the user message is built and
   * before any model/tool work — the moment to snapshot the workspace (checkpoints).
   */
  onPromptStart?(info: { sessionId: string }): Promise<void>;
  /**
   * Optional spending cap: called at the start of every `prompt()`. The returned check gets the cost
   * of this prompt so far; a message from it refuses the prompt, or ends it before the next model call.
   * A throw, here or in the check, does the same (fail closed): return `undefined` when there is no cap.
   */
  spendCheck?(): Promise<((promptCost: number) => string | undefined) | undefined>;
  /** Called before each tool call that passes validation. A denied call is never executed. */
  beforeToolCall(call: ToolCallInfo, signal: AbortSignal): Promise<GateDecision>;
  /**
   * Optional transform applied to a successful tool result before it enters history
   * (e.g. appending a post-edit verify/lint run). Never called for errors; a throw leaves
   * the original result untouched.
   */
  afterToolCall?(call: ToolCallInfo, result: ToolResult, signal?: AbortSignal): Promise<ToolResult>;
  /**
   * Optional: called when the model ends a turn with `end_turn` and no tool calls (stop-gate chain).
   * Returning a non-empty string appends it as a recorded user message and continues the loop.
   */
  beforeStop?(info: { nudges: number; toolCallsSinceNudge: number }): Promise<string | undefined>;
  /**
   * Optional: called before compaction drops older messages (e.g. to flush durable facts to memory).
   * Must be time-bounded by the caller; throwing never blocks compaction.
   */
  beforeCompaction?(dropped: Message[], signal: AbortSignal): Promise<void>;
  /**
   * Fires ONCE PER `prompt()` call, after `agent_end` is emitted, for EVERY stop reason
   * (the snapshot carries `stopReason`; consumers decide what to do with it). Note this is
   * unrelated to the `turn_start` / `turn_end` events, which delimit one model call.
   */
  onTurnEnd(snapshot: TurnSnapshot): Promise<void>;
}

/**
 * Supplies tagged blocks prepended to user messages. `session` (default) runs on the first prompt
 * and again at each compaction (which drops that message); `prompt` runs on every prompt and
 * receives the user's own text.
 */
export interface ContextProvider {
  scope?: "session" | "prompt";
  /** `signal` aborts when the user cancels the prompt; a slow provider must stop waiting then. */
  blocks(query?: string, signal?: AbortSignal): Promise<string[]>;
}

export interface PermissionRequest {
  id: string;
  toolCallId: string;
  tool: string;
  /** One short line; may be cut. Untrusted text: strip terminal controls before printing it. */
  summary: string;
  /**
   * The complete text of what will run or change (for bash the full command, newlines kept), set
   * whenever `summary` does not show all of it. Front-ends must show it before they accept an approval.
   */
  detail?: string;
  /** `name` is the label shown to the user (mirrors ACP's permission option name). */
  options: { id: string; name: string; kind: "allow_once" | "allow_always" | "reject_once"; scope?: PermissionScope }[];
}

/**
 * What the rule stored by an "always allow" answer covers, for a front end that words the option itself.
 * Only the option that stores a rule has one.
 */
export interface PermissionScope {
  kind: "bash_prefix" | "tool_in_cwd" | "tool" | "tool_resource";
  /** `bash_prefix`: the command prefix. `tool_resource`: the resource (of the request's `tool`). Else the tool. */
  value: string;
}

export type PermissionOutcome =
  | { outcome: "selected"; optionId: string; feedback?: string }
  | { outcome: "cancelled" };

export type AskPermission = (req: PermissionRequest, signal: AbortSignal) => Promise<PermissionOutcome>;

export interface AskUserOption {
  id: string;
  label: string;
}

export interface AskUserRequest {
  question: string;
  options?: AskUserOption[];
  allowFreeText?: boolean;
}

export type AskUserAnswer =
  | { kind: "option"; id: string }
  | { kind: "text"; text: string }
  | { kind: "cancelled" };

export type AskUser = (req: AskUserRequest, signal: AbortSignal) => Promise<AskUserAnswer>;
