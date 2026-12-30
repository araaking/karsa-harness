import type { Message, StreamEvent } from "../llm/types";
import type { StopReason, ToolResult } from "./types";

/**
 * Vocabulary: `turn_start` / `turn_end` delimit ONE MODEL CALL plus the tool calls it
 * requested (pi naming). They are NOT one user prompt. One `prompt()` is delimited by
 * `agent_start` / `agent_end` and contains one or more turns.
 *
 * Order for a prompt: agent_start, message_start/end (user), then per turn:
 * turn_start, message_start, message_update*, message_end (assistant), then per tool call
 * tool_execution_start, tool_execution_update*, tool_execution_end, message_start/end (tool),
 * then turn_end. Finally agent_end.
 *
 * Quirks: a turn that fails or is cancelled before any content streamed has no assistant
 * message events; its `turn_end.message` is then an empty assistant message that is NOT in
 * the history. `message_update.message` is the partial assistant message so far and `delta` is
 * the one stream event that changed it: a consumer that only forwards new text reads `delta` alone
 * and never serialises the message. The
 * `args` of a partial tool call stay `{}` until its `tool_call_end` (the JSON is parsed once, there).
 */
export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; stopReason: StopReason; detail?: string; error?: string }
  | { type: "turn_start" }
  | { type: "turn_end"; message: Message; toolResults: ToolResult[] }
  | { type: "message_start" | "message_end"; message: Message }
  | { type: "message_update"; message: Message; delta: StreamEvent }
  | { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
  | { type: "tool_execution_update"; toolCallId: string; toolName: string; partialResult: unknown }
  | {
      type: "tool_execution_end";
      toolCallId: string;
      toolName: string;
      result: ToolResult;
      isError: boolean;
      durationMs?: number;
    }
  /** The older history was replaced by a summary (automatic, or a manual `Agent.compactNow()`). */
  | { type: "compaction"; droppedMessages: number; summary: string }
  /** The provider could not be reached or was busy; attempt `attempt` of `max` starts after `delayMs`. */
  | { type: "retry"; attempt: number; max: number; delayMs: number; status?: number }
  /** The provider rejected an image: the history's images were replaced by a marker before one retry. */
  | { type: "images_removed"; removed: number; reason: string };

export type AgentListener = (event: AgentEvent) => void | Promise<void>;
