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
export type ThinkingContent = {
  type: "thinking";
  text: string;
  signature?: string;
  /** Set when the server (DeepSeek) wants this reasoning sent back under that field on later requests. */
  field?: "reasoning_content";
  /** The configured provider that made it, where a session has several (see `bindToProvider`). */
  origin?: string;
};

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
  /** The configured provider `providerData` came from, where a session has several. */
  origin?: string;
};

/**
 * A provider-specific block (for example an Anthropic thinking block) that is replayed unchanged to
 * the same provider and ignored by everyone else; never shown as text.
 */
export type OpaqueContent = { type: "opaque"; provider: string; data: unknown; origin?: string };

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
  | {
      type: "done";
      message: AssistantMessage;
      usage: Usage;
      stopReason: LlmStopReason;
      model?: string;
      /** The provider reported no token usage for this call: `usage` is a zero placeholder, not a measurement. */
      usageMissing?: boolean;
    }
  | {
      type: "error";
      error: string;
      kind?: LlmErrorKind;
      /** HTTP status of the failed request, when the error came from a response. */
      status?: number;
      /** How long the provider asked us to wait (`retry-after`), in milliseconds. */
      retryAfterMs?: number;
    };

/**
 * Structured class of a provider error, set by the adapters when they can tell. `context_overflow`:
 * the request exceeded the model's context window (the loop compacts once and retries once).
 * `image_rejected`: the provider refused an image in the request (unsupported by the model, too
 * large, undecodable); the loop replaces the images in the history with a marker and retries once.
 */
export type LlmErrorKind =
  | "context_overflow"
  | "image_rejected"
  /** 401/403, bad or missing key: no other attempt with the same key helps, so no fallback. */
  | "auth"
  /** 429 or a quota error: back off (`retryAfterMs`), another provider may serve. */
  | "rate_limit"
  /** 503/529 or an `overloaded_error`: the provider is busy; try another, cool this one down. */
  | "overloaded"
  /** Other 5xx / `api_error`: a provider-side failure. */
  | "server"
  /** The provider declined the request content. */
  | "refusal"
  /** Connection failure, interrupted or idle stream. */
  | "network"
  /** 400/404/422 that is neither overflow nor image: the request itself is wrong. */
  | "invalid_request"
  | "other";

export interface ToolSpec {
  name: string;
  description: string;
  parameters: JsonSchema;
}

/** An attempt to reach the provider failed; the next one starts after `delayMs`. */
export interface RetryNotice {
  /** Number of the attempt that is coming, of at most `max` retries. */
  attempt: number;
  max: number;
  delayMs: number;
  /** The HTTP status that was answered; none for a network failure. */
  status?: number;
}

export interface LlmRequest {
  model: string;
  system: string;
  messages: Message[];
  tools: ToolSpec[];
  /** Output limit. Undefined lets the adapter decide (Anthropic: 64000; OpenAI-compatible: no limit sent). */
  maxTokens?: number;
  /**
   * Ephemeral text for the model (the per-turn status line). NOT part of the history: adapters put
   * it AFTER the prompt-cache breakpoint (Anthropic) or at the end of the last message, so the
   * cached prefix of one request is still the prefix of the next.
   */
  trailer?: string;
  /**
   * Indices into `messages` whose last block should carry a prompt-cache breakpoint. Only the
   * Anthropic adapter needs it; the others cache by prefix on their own.
   */
  cacheAnchors?: number[];
  /** Optional reasoning effort override for this request (`"off"` omits it). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "off";
  /** Usage the provider reported while the response was still streaming: billed even if it then fails. */
  onUsage?: (usage: Usage) => void;
  /** Told before each wait for another attempt. */
  onRetry?: (retry: RetryNotice) => void;
}

export interface LlmClient {
  stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent>;
}
