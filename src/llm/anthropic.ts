// Adapter for the Anthropic Messages streaming API (`POST {baseUrl}/v1/messages`) with tool use.
//
// Prompt caching: the system block carries an explicit breakpoint (tools render before system, so it
// covers tools + system) and the request has top-level automatic caching, so the growing
// conversation is read from cache on every step of a tool loop. When the request carries an
// ephemeral `trailer` (the status line) the top-level breakpoint is replaced by an explicit one on
// the last real block, and the trailer is rendered AFTER it (see `withTrailer`).
//
// Thinking: this adapter never requests `thinking` blocks (current models think by default when
// it is omitted), but when the model sends them they stream as `thinking_delta` events and are
// kept in the history as signed thinking blocks, replayed unchanged on later requests (dropping
// a signed block can cause 400s in a tool loop). Unsigned thinking is dropped on the way out.
// `redacted_thinking` and any future block types stay opaque and replay verbatim.

import { errorMessage } from "../shared/errors";
import { isRecord } from "../shared/is-record";
import {
  defaultFetch,
  defaultSleep,
  NO_ERROR_OUTPUT,
  parseToolArgs,
  redact,
  textOf,
  type FetchFn,
  type SleepFn,
} from "./http";
import { parseSse } from "./sse";
import { guardedClient, postStream } from "./stream-common";
import type { RequestGuard, TimeoutOptions } from "./timeouts";
import { errorEvent, networkErrorEvent } from "./overflow";
import type {
  AssistantMessage,
  Content,
  LlmClient,
  LlmRequest,
  LlmStopReason,
  Message,
  StopDetails,
  StreamEvent,
  ToolSpec,
  Usage,
} from "./types";

export type AnthropicEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface AnthropicOptions extends TimeoutOptions {
  apiKey: string;
  /** Default `https://api.anthropic.com`. */
  baseUrl?: string;
  fetch?: FetchFn;
  sleep?: SleepFn;
  /** Value of the `anthropic-version` header. Default `2026-10-21`. */
  version?: string;
  /** Top-level automatic caching (`cache_control` on the request body). Default true; some platforms reject the field. */
  autoCache?: boolean;
  /** `eager_input_streaming` on every tool definition, so large tool inputs stream as generated. Default true. */
  eagerInputStreaming?: boolean;
  /** Sent as `output_config.effort` when set; nothing is sent otherwise. */
  effort?: AnthropicEffort;
  /** Extra request headers; they win over the defaults. */
  headers?: Record<string, string>;
}

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_VERSION = "2026-10-21";
/** Used when the request has no `maxTokens`. */
export const DEFAULT_MAX_TOKENS = 64_000;
const EPHEMERAL = { type: "ephemeral" } as const;
const PROVIDER = "anthropic";

type WireBlock = { type: string; [key: string]: unknown };

interface WireMessage {
  role: "user" | "assistant";
  content: WireBlock[];
}

/** Another provider's tool ids may hold characters this API refuses; the same id maps the same way every time. */
const wireId = (id: string): string => id.replace(/[^a-zA-Z0-9_-]/g, "_");

/**
 * Internal messages to wire messages. Tool messages become `tool_result` blocks of a user message;
 * consecutive messages of the same wire role are merged (the API wants alternating roles, and all
 * results of one assistant turn in ONE user message). `tool_result` blocks go first in a user message.
 * Opaque blocks of this provider are replayed verbatim in place; those of other providers are skipped.
 */
export function toWireMessages(messages: Message[], anchors?: readonly number[]): WireMessage[] {
  const out: WireMessage[] = [];
  let marked = false;
  const push = (role: WireMessage["role"], blocks: WireBlock[]): void => {
    if (blocks.length === 0) return;
    if (marked) markLast(blocks);
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };
  for (const [index, m] of messages.entries()) {
    marked = anchors?.includes(index) === true;
    if (m.role === "tool") {
      const text = textOf(m.content);
      const block: WireBlock = { type: "tool_result", tool_use_id: wireId(m.toolCallId) };
      const hasImage = m.content.some((c) => c.type === "image");
      if (hasImage) {
        // Images inside a tool result (MCP screenshots…) become content blocks — dropping them
        // silently would also leave an image-only result with no content at all.
        const parts: WireBlock[] = [];
        for (const c of m.content) {
          if (c.type === "text" && c.text.trim() !== "") parts.push({ type: "text", text: c.text });
          else if (c.type === "image") {
            parts.push({ type: "image", source: { type: "base64", media_type: c.mediaType, data: c.data } });
          }
        }
        block.content = parts;
      } else if (text.trim() !== "") {
        block.content = text;
      } else if (m.isError) {
        // The API refuses a failed result without content (a successful one may have none).
        block.content = NO_ERROR_OUTPUT;
      }
      if (m.isError) block.is_error = true;
      push("user", [block]);
    } else if (m.role === "user") {
      push("user", userBlocks(m.content));
    } else {
      const blocks: WireBlock[] = [];
      for (const c of m.content) {
        if (c.type === "text") {
          if (c.text.trim() !== "") blocks.push({ type: "text", text: c.text });
        } else if (c.type === "tool_call") {
          blocks.push({ type: "tool_use", id: wireId(c.id), name: c.name, input: isRecord(c.args) ? c.args : {} });
        } else if (c.type === "thinking") {
          // Only signed thinking may be replayed; the API rejects unsigned blocks.
          if (c.signature !== undefined && c.signature !== "") {
            blocks.push({ type: "thinking", thinking: c.text, signature: c.signature });
          }
        } else if (c.type === "image") {
          // Images belong to user turns; an image in an assistant turn is dropped.
        } else if (c.provider === PROVIDER && isRecord(c.data) && typeof c.data.type === "string") {
          blocks.push(c.data as WireBlock);
        }
      }
      push("assistant", blocks);
    }
  }
  for (const m of out) {
    if (m.role === "user") m.content.sort((a, b) => Number(b.type === "tool_result") - Number(a.type === "tool_result"));
  }
  return out;
}

/** Block types that cannot carry `cache_control`. */
const UNCACHEABLE = new Set(["thinking", "redacted_thinking"]);

/** Puts a cache breakpoint on the last block that can carry one (on a copy: blocks may be history objects). */
function markLast(blocks: WireBlock[]): void {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (UNCACHEABLE.has(b.type)) continue;
    blocks[i] = { ...b, cache_control: EPHEMERAL };
    return;
  }
}

/**
 * Appends the ephemeral trailer as a final text block of the last wire message. When caching is on,
 * the last real (cacheable) block gets an explicit breakpoint first, so everything before the
 * trailer is the cached prefix. Works on a copy; `messages` is not mutated.
 */
export function withTrailer(messages: WireMessage[], trailer: string | undefined, cache: boolean): WireMessage[] {
  if (trailer === undefined || trailer === "" || messages.length === 0) return messages;
  const out = messages.slice();
  const last = out[out.length - 1]!;
  const blocks = last.content.slice();
  if (cache) markLast(blocks);
  blocks.push({ type: "text", text: `\n${trailer}` });
  out[out.length - 1] = { ...last, content: blocks };
  return out;
}

function userBlocks(content: Content[]): WireBlock[] {
  const blocks: WireBlock[] = [];
  for (const c of content) {
    if (c.type === "text" && c.text.trim() !== "") blocks.push({ type: "text", text: c.text });
    else if (c.type === "image") {
      blocks.push({ type: "image", source: { type: "base64", media_type: c.mediaType, data: c.data } });
    }
  }
  return blocks;
}

export function toWireTools(tools: ToolSpec[], opts: { eagerInputStreaming?: boolean; breakpointOnLast?: boolean } = {}): unknown[] {
  return tools.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(opts.eagerInputStreaming ? { eager_input_streaming: true } : {}),
    ...(opts.breakpointOnLast && i === tools.length - 1 ? { cache_control: EPHEMERAL } : {}),
  }));
}

function mapStop(reason: string | null | undefined): LlmStopReason {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "max_tokens";
    case "refusal":
      return "refusal";
    default: // end_turn, stop_sequence, pause_turn, unknown
      return "end_turn";
  }
}

interface WireUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** Later (cumulative) usage fields overwrite earlier ones; absent fields keep their value. */
function applyUsage(into: Usage, u: WireUsage | undefined): void {
  if (!u) return;
  if (typeof u.input_tokens === "number") into.input = u.input_tokens;
  if (typeof u.output_tokens === "number") into.output = u.output_tokens;
  if (typeof u.cache_read_input_tokens === "number") into.cacheRead = u.cache_read_input_tokens;
  if (typeof u.cache_creation_input_tokens === "number") into.cacheWrite = u.cache_creation_input_tokens;
}

interface WireStopDetails {
  type?: string;
  category?: string | null;
  explanation?: string | null;
}

interface WireEvent {
  type?: string;
  index?: number;
  message?: { usage?: WireUsage; stop_details?: WireStopDetails | null };
  content_block?: Record<string, unknown> & { type?: string; id?: string; name?: string; text?: string };
  delta?: {
    type?: string;
    text?: string;
    partial_json?: string;
    thinking?: string;
    signature?: string;
    stop_reason?: string | null;
    stop_details?: WireStopDetails | null;
  };
  usage?: WireUsage;
  stop_details?: WireStopDetails | null;
  error?: { type?: string; message?: string };
}

type Block =
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string; name: string; args: string; ended: boolean }
  | { kind: "thinking"; text: string; signature: string }
  | { kind: "opaque"; start: Record<string, unknown>; thinking: string; signature: string };

export function createAnthropicClient(options: AnthropicOptions): LlmClient {
  const doFetch = options.fetch ?? defaultFetch;
  const sleep = options.sleep ?? defaultSleep;
  const url = `${(options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "")}/v1/messages`;
  const version = options.version ?? DEFAULT_VERSION;
  const autoCache = options.autoCache ?? true;
  const eager = options.eagerInputStreaming ?? true;
  const secrets = [options.apiKey];

  async function* run(request: LlmRequest, signal: AbortSignal, guard: RequestGuard): AsyncGenerator<StreamEvent, void, void> {
    {
      if (signal.aborted) return;
      const hasTrailer = request.trailer !== undefined && request.trailer !== "";
      const body: Record<string, unknown> = {
        model: request.model,
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        stream: true,
        // Four breakpoints at most: the system block, the two prune boundaries and the end.
        messages: withTrailer(
          toWireMessages(request.messages, autoCache ? request.cacheAnchors?.slice(-2) : undefined),
          request.trailer,
          autoCache,
        ),
      };
      // Without a trailer the top-level auto breakpoint lands on the last block, as before. With one,
      // the breakpoint sits explicitly on the last REAL block (see `withTrailer`) and the trailer
      // follows it, so the status line is never inside the cached prefix.
      if (autoCache && !hasTrailer) body.cache_control = EPHEMERAL;
      if (request.system !== "") body.system = [{ type: "text", text: request.system, cache_control: EPHEMERAL }];
      if (request.tools.length > 0) {
        // Without a system block the tools are the last stable part of the prefix.
        body.tools = toWireTools(request.tools, { eagerInputStreaming: eager, breakpointOnLast: request.system === "" && !autoCache });
      }
      const effectiveEffort = request.effort === "off" ? undefined : (request.effort ?? options.effort);
      if (effectiveEffort) body.output_config = { effort: effectiveEffort };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        "x-api-key": options.apiKey,
        "anthropic-version": version,
        ...options.headers,
      };
      const payload = JSON.stringify(body);

      const responseBody = yield* postStream({ url, headers, body: payload, doFetch, sleep, signal, guard, secrets, onRetry: request.onRetry });
      if (!responseBody) return;

      const blocks = new Map<number, Block>();
      const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      let stop: string | null | undefined;
      let stopDetails: WireStopDetails | null | undefined;
      let stopped = false;
      let sawUsage = false;

      try {
        const bodyStream = guard.watchBody(responseBody);
        for await (const sse of parseSse(bodyStream, guard.signal)) {
          let ev: WireEvent;
          try {
            ev = JSON.parse(sse.data) as WireEvent;
          } catch {
            yield { type: "error", error: "Malformed JSON in stream" };
            return;
          }
          const type = ev.type ?? sse.event;
          const index = ev.index ?? 0;
          switch (type) {
            case "message_start":
              if (ev.message?.usage) sawUsage = true;
              applyUsage(usage, ev.message?.usage);
              if (sawUsage) request.onUsage?.({ ...usage });
              break;
            case "content_block_start": {
              const cb = ev.content_block;
              if (cb?.type === "text") {
                const block: Block = { kind: "text", text: "" };
                blocks.set(index, block);
                if (cb.text) {
                  block.text = cb.text;
                  yield { type: "text_delta", text: cb.text };
                }
              } else if (cb?.type === "tool_use") {
                const id = cb.id ?? `toolu_${index}`;
                blocks.set(index, { kind: "tool", id, name: cb.name ?? "", args: "", ended: false });
                yield { type: "tool_call_start", id, name: cb.name ?? "" };
              } else if (cb?.type === "thinking") {
                const block: Block = {
                  kind: "thinking",
                  text: typeof cb.thinking === "string" ? cb.thinking : "",
                  signature: typeof cb.signature === "string" ? cb.signature : "",
                };
                blocks.set(index, block);
                if (block.text !== "") yield { type: "thinking_delta", text: block.text };
              } else if (cb) {
                const thinking = typeof cb.thinking === "string" ? cb.thinking : "";
                const signature = typeof cb.signature === "string" ? cb.signature : "";
                blocks.set(index, { kind: "opaque", start: { ...cb }, thinking, signature });
              }
              break;
            }
            case "content_block_delta": {
              const block = blocks.get(index);
              const d = ev.delta;
              if (!block || !d) break;
              if (block.kind === "text" && d.type === "text_delta" && d.text) {
                block.text += d.text;
                yield { type: "text_delta", text: d.text };
              } else if (block.kind === "tool" && d.type === "input_json_delta" && d.partial_json) {
                block.args += d.partial_json;
                yield { type: "tool_call_delta", id: block.id, argsDelta: d.partial_json };
              } else if (block.kind === "thinking") {
                if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking !== "") {
                  block.text += d.thinking;
                  yield { type: "thinking_delta", text: d.thinking };
                } else if (d.type === "signature_delta" && typeof d.signature === "string") {
                  block.signature += d.signature;
                }
              } else if (block.kind === "opaque") {
                if (d.type === "thinking_delta" && typeof d.thinking === "string") block.thinking += d.thinking;
                else if (d.type === "signature_delta" && typeof d.signature === "string") block.signature += d.signature;
              }
              break;
            }
            case "content_block_stop": {
              const block = blocks.get(index);
              if (block?.kind === "tool" && !block.ended) {
                block.ended = true;
                yield { type: "tool_call_end", id: block.id };
              } else if (block?.kind === "thinking") {
                yield block.signature !== ""
                  ? { type: "thinking_end", signature: block.signature }
                  : { type: "thinking_end" };
              }
              break;
            }
            case "message_delta":
              if (ev.delta?.stop_reason !== undefined) stop = ev.delta.stop_reason;
              stopDetails = ev.delta?.stop_details ?? ev.stop_details ?? stopDetails;
              if (ev.usage) sawUsage = true;
              applyUsage(usage, ev.usage);
              if (sawUsage) request.onUsage?.({ ...usage });
              break;
            case "message_stop":
              stopped = true;
              break;
            case "error": {
              const e = ev.error;
              const msg = `Provider error${e?.type ? ` (${e.type})` : ""}: ${e?.message ?? "unknown error"}`;
              yield errorEvent(redact(msg, secrets), undefined, e?.type !== undefined ? { type: e.type } : {});
              return;
            }
            default: // ping and event types added later
              break;
          }
        }
      } catch (e) {
        if (signal.aborted) return;
        if (guard.idleTimedOut) {
          yield networkErrorEvent(guard.idleMessage());
          return;
        }
        yield networkErrorEvent(redact(`Stream interrupted: ${errorMessage(e)}`, secrets));
        return;
      }
      if (signal.aborted) return;
      if (guard.idleTimedOut) {
        yield networkErrorEvent(guard.idleMessage());
        return;
      }
      if (!stopped && stop == null) {
        yield networkErrorEvent("Stream ended before the model finished");
        return;
      }

      const content: Content[] = [];
      for (const [, block] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
        if (block.kind === "text") {
          if (block.text === "") continue;
          const last = content[content.length - 1];
          if (last?.type === "text") last.text += block.text;
          else content.push({ type: "text", text: block.text });
        } else if (block.kind === "tool") {
          if (!block.ended) yield { type: "tool_call_end", id: block.id };
          const parsed = parseToolArgs(block.args);
          content.push({
            type: "tool_call",
            id: block.id,
            name: block.name,
            args: parsed.args,
            ...(parsed.argsError !== undefined ? { argsError: parsed.argsError } : {}),
          });
        } else if (block.kind === "thinking") {
          if (block.text === "" && block.signature === "") continue;
          content.push({
            type: "thinking",
            text: block.text,
            ...(block.signature !== "" ? { signature: block.signature } : {}),
          });
        } else {
          const data: Record<string, unknown> = { ...block.start };
          if (block.start.type === "thinking") data.thinking = block.thinking;
          if (block.signature !== "" || "signature" in data) data.signature = block.signature;
          content.push({ type: "opaque", provider: PROVIDER, data });
        }
      }
      const stopReason = mapStop(stop);
      const message: AssistantMessage = { role: "assistant", content, usage: { ...usage }, stopReason };
      if (stopReason === "refusal" && stopDetails) {
        const details: StopDetails = { category: stopDetails.category ?? null, explanation: stopDetails.explanation ?? null };
        message.stopDetails = details;
      }
      yield {
        type: "done",
        message,
        usage: { ...usage },
        stopReason,
        ...(sawUsage ? {} : { usageMissing: true }),
      };
    }
  }

  return guardedClient(options, run);
}
