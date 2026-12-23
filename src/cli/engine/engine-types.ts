// The contract between an external engine's transport (a DRIVER) and `ExternalAgent`.
//
// A driver owns the process or connection of one engine, speaks its protocol, and translates what
// happens into `EngineEvent`s. `ExternalAgent` owns everything a session needs around that: the running
// flag, listeners, the follow-up and steering queues, the mirrored history and log, usage and cost.
//
// So a driver NEVER emits agent_start / agent_end / turn_start / turn_end, the user message, or
// tool-role messages: ExternalAgent derives them.

import type { AgentEvent, Content, PermissionRequest, StopReason } from "../../core";

/**
 * What happened during one turn, in the order the engine produced it:
 *
 * - `message_start` / `message_update` / `message_end`, for ASSISTANT messages only. A
 *   `message_update.delta` carries only new output (front ends print deltas). `message_end.message`
 *   holds the whole content (text, thinking, tool_call blocks), with `usage` and `stopReason` when known;
 *   a message cut off has no `stopReason`.
 * - `tool_execution_start` for every tool call, before or after its `message_end` (a call missing from
 *   the message content is added to it), and `tool_execution_end` once per call. A call without one when
 *   the turn ends is answered as interrupted.
 * - `tool_execution_update` for progress, and for a sub-agent's own calls (`SubagentActivity`).
 * - `compaction` when the engine compacted its own history.
 * - `engine_session` when the engine's conversation id is (or became) another one: a different id than
 *   the current one is logged as `engine/rebind`.
 * - `engine_info`: the model in use, the context window, how full it is. `engine_notice`: a warning for
 *   the user.
 */
export type EngineEvent =
  | Extract<
      AgentEvent,
      {
        type:
          | "message_start"
          | "message_update"
          | "message_end"
          | "tool_execution_start"
          | "tool_execution_update"
          | "tool_execution_end"
          | "compaction";
      }
    >
  | { type: "engine_session"; externalId: string; reason: string }
  | { type: "engine_info"; model?: string; contextWindow?: number; contextUsed?: number }
  | { type: "engine_notice"; message: string };

/** `partialResult` of a `tool_execution_update` on the call that runs a sub-agent. */
export type SubagentActivity =
  | { subagentCall: { id: string; name: string; input: unknown } }
  | { subagentResult: string };

export interface EngineTurn {
  /** The user's content: text and image blocks (steering texts appended as further text blocks). */
  content: Content[];
  /** Awaited in order: the next event is handed over only when the last one was handled. */
  emit(event: EngineEvent): Promise<void>;
}

export interface EngineTurnResult {
  stopReason: StopReason;
  detail?: string;
  /** Set when `stopReason` is `error`: what the user is told. */
  error?: string;
  /** Logged in `engine/result`. */
  subtype: string;
  isError: boolean;
  numTurns?: number;
  durationMs?: number;
  /** The engine's RUNNING total estimate in USD, if it reports one; ExternalAgent keeps the difference. */
  totalCostUsd?: number;
}

export interface EngineDriver {
  /**
   * Runs one user turn until the engine says it is over. Never rejects for an engine failure (resolve
   * with `stopReason: "error"`). When `signal` aborts, ends the turn and resolves `cancelled` within a
   * bounded time. Only one turn runs at a time. A driver that had to start a new conversation emits
   * `engine_session` before it sends the content there.
   */
  prompt(turn: EngineTurn, signal: AbortSignal): Promise<EngineTurnResult>;
  /** Ends the process or connection and everything it started. Safe to call twice. */
  close(): Promise<void>;
  /** For an engine whose model is not switched by a slash command (ACP `set_config_option`). */
  setModel?(model: string): Promise<void>;
}

/** What every driver is built from (each adds what its protocol needs). */
export interface EngineDriverContext {
  /** The session folder's working directory. */
  cwd: string;
  /** The engine's child environment: no Karsa secrets, no Claude credentials (see engine-env.ts). */
  env: Record<string, string>;
  /** The engine's conversation id (from the log when resuming; a new one otherwise). */
  externalId: string;
  /** True when the log says the conversation already exists in the engine. */
  resume: boolean;
  /** Masks the session's secrets, for text shown from the engine's stderr. */
  redact(text: string): string;
}

export interface EnginePermissionCall {
  /** The engine's id of the tool call (the same one `tool_execution_start` carries). */
  toolCallId: string;
  toolName: string;
  input: unknown;
  /** The engine's own answers (ACP); without them: allow once, or reject. */
  options?: PermissionRequest["options"];
  /** ACP's tool kind: whose rules apply when the agent does not name its tool as Claude does. */
  kind?: string;
  /** The files the call says it works on (ACP locations and diffs). */
  paths?: readonly string[];
  /** The engine's own description of what will run; else it is made from `input`. */
  summary?: string;
  detail?: string;
}

export type EnginePermissionAnswer =
  | { allow: true; optionId?: string }
  | { allow: false; message: string; optionId?: string };

/**
 * Karsa's answer to "may the engine run this?": the emergency stop first, then the user. The claude-cli
 * engine asks through the MCP permission tool; a driver that receives the question itself (ACP
 * `session/request_permission`) is given this.
 */
export type EnginePermissionHandler = (call: EnginePermissionCall, signal: AbortSignal) => Promise<EnginePermissionAnswer>;
