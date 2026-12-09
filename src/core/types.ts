import type { Content, JsonSchema } from "../llm/types";

export type { JsonSchema };

/**
 * Agent-level outcome of one `prompt()` call. Not to be confused with `LlmStopReason`
 * (llm/types), which says why the model stopped a single response.
 */
export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | "error";

/** Pure data describing what a tool call would do; used by permission gates. */
export interface ToolDescription {
  action: string;
  resource: string;
  summary: string;
}

/** `content` is visible to the model; `details` is for UIs and logs only. */
export interface ToolResult {
  content: Content[];
  details?: unknown;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  /** TypeBox schema, or JSON Schema from an MCP server. Core never validates against it. */
  parameters: JsonSchema;
  describe?(params: unknown): ToolDescription;
  /** Cannot be undone; permission policy treats it more strictly. */
  irreversible?: boolean;
  /** Changes nothing (it only reads); used to tell what a background review actually saved. */
  readOnly?: boolean;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
  ): Promise<ToolResult>;
}

export interface AgentLimits {
  /** Maximum model calls per `prompt()`. Default 50. */
  maxTurns?: number;
  /** Stop once the known cumulative cost reaches this. Not enforced while cost is unknown. */
  maxCostUsd?: number;
  /** Model context window in tokens; enables the 85% guard. */
  contextWindow?: number;
}

export interface PromptResult {
  stopReason: StopReason;
  detail?: string;
  error?: string;
}
