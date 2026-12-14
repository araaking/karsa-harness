// Internal LLM format: one shape for every adapter.
// This file imports nothing from the project (llm must not import core).

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** JSON Schema document. Core does not validate against it; each tool validates its own input. */
export type JsonSchema = Record<string, unknown>;

export type TextContent = { type: "text"; text: string };

/**
 * The model's reasoning, kept in the history (and the log) but never shown as an answer.
 * `signature` is Anthropic's signed-thinking signature: adapters that require it replay the
 * block only when it is present, and drop unsigned thinking instead of failing the request.
 */
export type ThinkingContent = { type: "thinking"; text: string; signature?: string };

/** A base64 image. OpenAI-compatible servers get a `data:` URL; Anthropic gets a base64 source. */
export type ImageContent = { type: "image"; data: string; mediaType: string };

/**
 * A tool call requested by the model. An adapter that cannot parse the argument JSON
 * sets `argsError` (and `args` to `{}`); the loop then does not execute the tool.
 */
export type ToolCallContent = {
  type: "tool_call";
  id: string;
  name: string;
  args: unknown;
  argsError?: string;
  /** Provider-specific extra fields of the tool call, sent back unchanged to the same provider. */
  providerData?: unknown;
};

/**
 * A provider-specific block (for example an Anthropic thinking block) that is replayed unchanged to
 * the same provider and ignored by everyone else; never shown as text.
 */
export type OpaqueContent = { type: "opaque"; provider: string; data: unknown };

export type Content = TextContent | ThinkingContent | ImageContent | ToolCallContent | OpaqueContent;

/** Why the MODEL stopped one response. The agent-level outcome is `StopReason` in core. */
export type LlmStopReason = "end_turn" | "tool_use" | "max_tokens" | "refusal";

export interface UserMessage {
  role: "user";
  content: Content[];
}

/** Why a provider declined to answer (refusal), when it says so. */
export interface StopDetails {
  category?: string | null;
  explanation?: string | null;
}

export interface AssistantMessage {
  role: "assistant";
  content: Content[];
  usage?: Usage;
  stopReason?: LlmStopReason;
  stopDetails?: StopDetails;
}

export interface ToolMessage {
  role: "tool";
  toolCallId: string;
  content: Content[];
  isError?: boolean;
}

export type Message = UserMessage | AssistantMessage | ToolMessage;

export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  /** A thinking block ended; `signature` carries Anthropic's signature when the provider sent one. */
  | { type: "thinking_end"; signature?: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | { type: "tool_call_end"; id: string }
  | { type: "done"; message: AssistantMessage; usage: Usage; stopReason: LlmStopReason; model?: string }
  | { type: "error"; error: string };

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface LlmRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  /** Output limit. Undefined lets the adapter decide (Anthropic: 64000; OpenAI-compatible: no limit sent). */
  maxTokens?: number;
}

export interface LlmClient {
  stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
}
