// Detects "the request exceeded the model's context window" provider errors. Adapters tag such
// errors with `kind: "context_overflow"` so the loop never has to read provider wording.

import { describeHttpErrorInfo } from "./http";
import { parseRetryAfter } from "./retry";
import type { LlmErrorKind, StreamEvent } from "./types";

const OVERFLOW_PATTERNS: RegExp[] = [
  /context[_\s-]*(length|window|limit)/i, // context_length_exceeded, "context window", "context limit"
  /maximum context/i,
  /prompt is too long/i, // Anthropic
  /input (is )?too long/i,
  /exceeds? (the )?(maximum|max|model'?s?)\b[^.\n]{0,40}\b(tokens|context)/i,
  /too many (input )?tokens/i,
  /reduce the (length|size) of (the|your) (messages|prompt|input)/i,
];

export function isContextOverflowText(text: string): boolean {
  return OVERFLOW_PATTERNS.some((re) => re.test(text));
}

const IMAGE_REJECTED_PATTERNS: RegExp[] = [
  // "Could not process image", "Invalid image", "unsupported image format", "failed to decode image"
  /\b(could not|cannot|can't|unable to|failed to) (process|decode|read|load|parse)\b[^.\n]{0,30}\bimage/i,
  /\b(invalid|unsupported|corrupt(ed)?|malformed)\b[^.\n]{0,20}\bimage/i,
  // "image exceeds 5 MB maximum", "image dimensions exceed", "image is too large", "image ... not valid"
  /\bimage\b[^.\n]{0,60}\b(exceeds?|too large|too big|dimensions?|not (a )?valid|not supported|unsupported)\b/i,
  // A text-only model: "does not support image input", "image_url is only supported by certain models"
  /\b(does not|doesn't|do not) support (image|images|vision|multimodal)/i,
  /\bimage[_\s-]?(url|input|inputs|content)\b[^.\n]{0,60}\b(only supported|not supported|unsupported|not allowed|not enabled)/i,
  /no endpoints? found that support image/i, // OpenRouter
];

export function isImageRejectedText(text: string): boolean {
  return IMAGE_REJECTED_PATTERNS.some((re) => re.test(text));
}

/** HTTP statuses a context overflow arrives with (400 for most providers, 413 for oversized bodies). */
const OVERFLOW_STATUSES = new Set([400, 413, 422]);
/** HTTP statuses an image rejection arrives with (415: unsupported media type). */
const IMAGE_STATUSES = new Set([400, 404, 413, 415, 422]);

/** Provider error `type`/`code` strings (Anthropic `error.type`, OpenAI `error.code`) to a kind. */
export function kindOfProviderType(type: string | undefined): LlmErrorKind | undefined {
  if (type === undefined) return undefined;
  const t = type.toLowerCase();
  if (/overload/.test(t)) return "overloaded";
  if (/rate[_-]?limit|quota|too_many_requests/.test(t)) return "rate_limit";
  if (/authentication|permission|invalid[_-]?api[_-]?key|unauthori[sz]ed|forbidden/.test(t)) return "auth";
  if (/invalid[_-]?request|not[_-]?found|unprocessable/.test(t)) return "invalid_request";
  if (/api[_-]?error|server[_-]?error|internal|unavailable|timeout/.test(t)) return "server";
  return undefined;
}

/** Kind implied by an HTTP status alone. */
export function kindOfStatus(status: number): LlmErrorKind | undefined {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limit";
  if (status === 503 || status === 529) return "overloaded";
  if (status >= 500) return "server";
  if (status === 400 || status === 404 || status === 413 || status === 422) return "invalid_request";
  return undefined;
}

/**
 * The structured kind for an error, or undefined when it has none. `status` is the HTTP status when
 * known; `type` is the provider's own error type/code. Overflow and image rejection are decided by
 * the text first (they arrive as plain 400s), then the provider type, then the status.
 */
export function errorKindOf(text: string, status?: number, type?: string): LlmErrorKind | undefined {
  if ((status === undefined || OVERFLOW_STATUSES.has(status)) && isContextOverflowText(text)) return "context_overflow";
  if ((status === undefined || IMAGE_STATUSES.has(status)) && isImageRejectedText(text)) return "image_rejected";
  return kindOfProviderType(type) ?? (status !== undefined ? kindOfStatus(status) : undefined);
}

export interface ErrorEventInfo {
  status?: number;
  /** Provider error type/code (for example `overloaded_error`). */
  type?: string;
  retryAfterMs?: number;
  /** Used when nothing else classifies the error (for example `network` for transport failures). */
  fallbackKind?: LlmErrorKind;
}

/** An error stream event with its structured kind, status and retry-after (when known). */
export function errorEvent(error: string, status?: number, info: ErrorEventInfo = {}): Extract<StreamEvent, { type: "error" }> {
  const kind = errorKindOf(error, status, info.type) ?? info.fallbackKind;
  return {
    type: "error",
    error,
    ...(kind !== undefined ? { kind } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(info.retryAfterMs !== undefined ? { retryAfterMs: info.retryAfterMs } : {}),
  };
}

/** A transport-level failure (connection error, interrupted or idle stream). */
export function networkErrorEvent(error: string): Extract<StreamEvent, { type: "error" }> {
  return { type: "error", error, kind: "network" };
}

/** The error event for a non-2xx response: text, structured kind, status and `retry-after`. */
export async function httpErrorEvent(res: Response, secrets: readonly string[]): Promise<Extract<StreamEvent, { type: "error" }>> {
  const info = await describeHttpErrorInfo(res, secrets);
  const retryAfterMs = parseRetryAfter(res.headers);
  return errorEvent(info.text, res.status, {
    ...(info.type !== undefined ? { type: info.type } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}
