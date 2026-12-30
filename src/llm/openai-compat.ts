// Adapter for OpenAI-style Chat Completions streaming (`POST {baseUrl}/chat/completions`) with tools.
// Works with OpenAI and with servers that copy its wire format. Reasoning deltas
// (`reasoning_content`, `reasoning`) stream as `thinking_delta` events and are kept in the
// history as thinking blocks. They are not sent back, except to DeepSeek: its thinking mode requires
// `reasoning_content` of every earlier turn when the request has tools
// (https://api-docs.deepseek.com/guides/thinking_mode).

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
import { errorEvent, networkErrorEvent } from "./overflow";
import { parseSse } from "./sse";
import { guardedClient, postStream } from "./stream-common";
import type { RequestGuard, TimeoutOptions } from "./timeouts";
import type {
  AssistantMessage,
  Content,
  LlmClient,
  LlmRequest,
  LlmStopReason,
  Message,
  StreamEvent,
  ToolSpec,
  Usage,
} from "./types";

export interface OpenAiCompatOptions extends TimeoutOptions {
  /** Base URL including the version path, e.g. `https://api.openai.com/v1`. */
  baseUrl: string;
  /** Sent as a bearer token. An empty string (local servers) sends no `authorization` header. */
  apiKey: string;
  fetch?: FetchFn;
  sleep?: SleepFn;
  /** Extra request headers; they win over the defaults. */
  headers?: Record<string, string>;
  /** Told once when the server refused a parameter and it was dropped. */
  onNotice?: (message: string) => void;
  /** Name of the output-limit field. Default `max_tokens` (most compatible servers); OpenAI's newer models want `max_completion_tokens`. */
  maxTokensParam?: "max_tokens" | "max_completion_tokens";
}

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  /** Provider extras of the original tool call (for example extra_content), sent back unchanged. */
  [extra: string]: unknown;
}

type WirePart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type WireMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | WirePart[] }
  | { role: "assistant"; content: string | null; tool_calls?: WireToolCall[]; reasoning_content?: string }
  | { role: "tool"; tool_call_id: string; content: string | WirePart[] };

function isDeepSeek(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname;
    return host === "deepseek.com" || host.endsWith(".deepseek.com");
  } catch {
    return false;
  }
}

/**
 * A copy with a placeholder where the wire message would say nothing: servers may refuse an empty one,
 * and there is no error flag here, so a blank failed result would not even read as a failure.
 */
function fillBlank(m: Message): Message {
  const carries = m.role === "assistant" ? "tool_call" : "image";
  if (textOf(m.content).trim() !== "" || m.content.some((c) => c.type === carries)) return m;
  const text = m.role === "user" ? "(empty message)" : m.role === "tool" && m.isError ? NO_ERROR_OUTPUT : "(no output)";
  return { ...m, content: [...m.content.filter((c) => c.type !== "text"), { type: "text", text }] } as Message;
}

/**
 * Thinking and opaque blocks are not sent back: reasoning is provider-local by convention here.
 * `reasoning` sends the blocks the server marked as `reasoning_content` (DeepSeek).
 */
export function toWireMessages(system: string, messages: Message[], reasoning = false): WireMessage[] {
  const out: WireMessage[] = [];
  if (system !== "") out.push({ role: "system", content: system });
  for (const message of messages) {
    const m = fillBlank(message);
    if (m.role === "user") {
      // With images the content becomes parts; without, the plain string form is kept.
      const parts: WirePart[] = [];
      let hasImage = false;
      for (const c of m.content) {
        if (c.type === "text" && c.text !== "") parts.push({ type: "text", text: c.text });
        else if (c.type === "image") {
          hasImage = true;
          parts.push({ type: "image_url", image_url: { url: `data:${c.mediaType};base64,${c.data}` } });
        }
      }
      out.push({ role: "user", content: hasImage ? parts : textOf(m.content) });
    } else if (m.role === "tool") {
      // Tool-result images (e.g. from an MCP screenshot tool) ride along as parts — the plain
      // string form is kept when there are none, for servers that only accept that.
      const parts: WirePart[] = [];
      let hasImage = false;
      for (const c of m.content) {
        if (c.type === "text" && c.text !== "") parts.push({ type: "text", text: c.text });
        else if (c.type === "image") {
          hasImage = true;
          parts.push({ type: "image_url", image_url: { url: `data:${c.mediaType};base64,${c.data}` } });
        }
      }
      out.push({ role: "tool", tool_call_id: m.toolCallId, content: hasImage ? parts : textOf(m.content) });
    } else {
      const calls: WireToolCall[] = [];
      for (const c of m.content) {
        if (c.type === "tool_call") {
          const extra = isRecord(c.providerData) ? c.providerData : {};
          calls.push({ ...extra, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } });
        }
      }
      const text = textOf(m.content);
      const wire: WireMessage = { role: "assistant", content: text === "" && calls.length > 0 ? null : text };
      if (calls.length > 0) wire.tool_calls = calls;
      if (reasoning) {
        const kept = m.content.map((c) => (c.type === "thinking" && c.field === "reasoning_content" ? c.text : "")).join("");
        if (kept !== "") wire.reasoning_content = kept;
      }
      out.push(wire);
    }
  }
  return out;
}

/** The outgoing copy with the ephemeral trailer appended to the last message (server-side caching is by prefix). */
function withTrailer(messages: Message[], trailer: string | undefined): Message[] {
  if (trailer === undefined || trailer === "" || messages.length === 0) return messages;
  const copy = messages.slice();
  // Filled before the trailer goes on: the status line must not stand in for the result.
  const last = fillBlank(copy[copy.length - 1]!);
  copy[copy.length - 1] = { ...last, content: [...last.content, { type: "text", text: `\n${trailer}` }] } as Message;
  return copy;
}

export function toWireTools(tools: ToolSpec[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

interface WireUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } | null;
  prompt_cache_hit_tokens?: number;
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** Internal `input` is the NON-cached prompt part: prompt tokens minus cache reads (and writes, if reported). */
export function mapUsage(u: WireUsage | undefined | null): Usage {
  if (!u) return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const cacheRead = num(u.prompt_tokens_details?.cached_tokens) || num(u.prompt_cache_hit_tokens);
  const cacheWrite = num(u.prompt_tokens_details?.cache_write_tokens);
  return {
    input: Math.max(0, num(u.prompt_tokens) - cacheRead - cacheWrite),
    output: num(u.completion_tokens),
    cacheRead,
    cacheWrite,
  };
}

function mapFinish(reason: string | null | undefined, hasToolCalls: boolean): LlmStopReason {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      // Some servers answer "stop" while still returning tool calls.
      return hasToolCalls ? "tool_use" : "end_turn";
  }
}

interface WireChunk {
  error?: { message?: string; type?: string; code?: unknown } | string;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string | null;
        function?: { name?: string | null; arguments?: string | null };
        [extra: string]: unknown;
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: WireUsage | null;
}

interface PendingCall {
  id: string;
  name: string;
  args: string;
  started: boolean;
  ended: boolean;
  extra: Record<string, unknown>;
}

export function createOpenAiCompatClient(options: OpenAiCompatOptions): LlmClient {
  const doFetch = options.fetch ?? defaultFetch;
  const sleep = options.sleep ?? defaultSleep;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const maxTokensParam = options.maxTokensParam ?? "max_tokens";
  const secrets = [options.apiKey];
  const deepSeek = isDeepSeek(options.baseUrl);
  let effortUnsupported = false;

  async function* run(request: LlmRequest, signal: AbortSignal, guard: RequestGuard): AsyncGenerator<StreamEvent, void, void> {
    {
      if (signal.aborted) return;
      const body: Record<string, unknown> = {
        model: request.model,
        messages: toWireMessages(request.system, withTrailer(request.messages, request.trailer), deepSeek),
        stream: true,
        stream_options: { include_usage: true },
      };
      if (request.maxTokens !== undefined) body[maxTokensParam] = request.maxTokens;
      if (request.tools.length > 0) body.tools = toWireTools(request.tools);
      const sentEffort = !effortUnsupported && request.effort !== undefined && request.effort !== "off";
      if (sentEffort) {
        // OpenAI-compatible servers commonly accept low|medium|high; clamp xhigh/max to high.
        body.reasoning_effort = request.effort === "xhigh" || request.effort === "max" ? "high" : request.effort;
      }
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "text/event-stream",
        ...(options.apiKey === "" ? {} : { authorization: `Bearer ${options.apiKey}` }),
        ...options.headers,
      };
      let payload = JSON.stringify(body);

      let responseBody: ReadableStream<Uint8Array> | undefined;
      let droppedEffort = false;
      const gen = postStream({ url, headers, body: payload, doFetch, sleep, signal, guard, secrets, onRetry: request.onRetry });
      for (;;) {
        const next = await gen.next();
        if (next.done) {
          responseBody = next.value;
          break;
        }
        const ev = next.value;
        if (
          ev.type === "error" &&
          sentEffort &&
          !droppedEffort &&
          ev.status === 400 &&
          /reasoning_effort|effort|unknown.*param|unrecognized/i.test(ev.error)
        ) {
          droppedEffort = true;
          effortUnsupported = true;
          options.onNotice?.(`The server refused reasoning_effort for model ${request.model}; it is left out for the rest of this session.`);
          delete body.reasoning_effort;
          payload = JSON.stringify(body);
          break;
        }
        yield ev;
      }
      if (droppedEffort) {
        responseBody = yield* postStream({ url, headers, body: payload, doFetch, sleep, signal, guard, secrets, onRetry: request.onRetry });
      }
      if (!responseBody) return;

      let text = "";
      let reasoning = "";
      let reasoningField = false;
      const calls: PendingCall[] = [];
      const byIndex = new Map<number, PendingCall>();
      let finish: string | null | undefined;
      let usage: WireUsage | undefined;

      function* endOpen(): Generator<StreamEvent> {
        for (const c of calls) {
          if (c.started && !c.ended) {
            c.ended = true;
            yield { type: "tool_call_end", id: c.id };
          }
        }
      }

      try {
        const bodyStream = guard.watchBody(responseBody);
        for await (const sse of parseSse(bodyStream, guard.signal)) {
          let chunk: WireChunk;
          try {
            chunk = JSON.parse(sse.data) as WireChunk;
          } catch {
            yield { type: "error", error: "Malformed JSON in stream" };
            return;
          }
          if (chunk.error) {
            const e = chunk.error;
            const msg = typeof e === "string" ? e : (e.message ?? e.type ?? "unknown error");
            const etype = typeof e === "string" ? undefined : (e.type ?? (typeof e.code === "string" ? e.code : undefined));
            yield errorEvent(redact(`Provider error: ${msg}`, secrets), undefined, etype !== undefined ? { type: etype } : {});
            return;
          }
          if (chunk.usage) {
            usage = chunk.usage;
            request.onUsage?.(mapUsage(usage));
          }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          const delta = choice.delta;
          if (delta) {
            // Servers that mirror one reasoning stream into BOTH fields must not double it:
            // take reasoning_content when present, else reasoning — never both from one delta.
            const r =
              typeof delta.reasoning_content === "string" && delta.reasoning_content !== ""
                ? delta.reasoning_content
                : delta.reasoning;
            if (typeof r === "string" && r !== "") {
              reasoningField ||= r === delta.reasoning_content;
              reasoning += r;
              yield { type: "thinking_delta", text: r };
            }
            if (typeof delta.content === "string" && delta.content !== "") {
              text += delta.content;
              yield { type: "text_delta", text: delta.content };
            }
            for (const [pos, tc] of (delta.tool_calls ?? []).entries()) {
              const index = tc.index ?? pos;
              let call = byIndex.get(index);
              // Some servers reuse index 0 for every call but give each its own id.
              if (call && tc.id && call.id !== "" && tc.id !== call.id) call = undefined;
              if (!call) {
                call = { id: tc.id ?? "", name: "", args: "", started: false, ended: false, extra: {} };
                byIndex.set(index, call);
                calls.push(call);
              }
              if (tc.id && call.id === "") call.id = tc.id;
              for (const [k, v] of Object.entries(tc)) {
                if (k !== "index" && k !== "id" && k !== "type" && k !== "function") call.extra[k] = v;
              }
              if (tc.function?.name) call.name += tc.function.name;
              const argsDelta = tc.function?.arguments ?? "";
              call.args += argsDelta;
              if (!call.started && call.name !== "") {
                yield* endOpen(); // calls arrive one after the other: the previous one is complete
                if (call.id === "") call.id = `call_${calls.indexOf(call)}`;
                call.started = true;
                yield { type: "tool_call_start", id: call.id, name: call.name };
                if (call.args !== "") yield { type: "tool_call_delta", id: call.id, argsDelta: call.args };
              } else if (call.started && argsDelta !== "") {
                yield { type: "tool_call_delta", id: call.id, argsDelta };
              }
            }
          }
          if (choice.finish_reason) finish = choice.finish_reason;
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
      if (finish == null) {
        yield networkErrorEvent("Stream ended before the model finished");
        return;
      }

      yield* endOpen();
      const content: Content[] = [];
      if (reasoning !== "") {
        content.push({ type: "thinking", text: reasoning, ...(deepSeek && reasoningField ? { field: "reasoning_content" as const } : {}) });
      }
      if (text !== "") content.push({ type: "text", text });
      for (const c of calls) {
        if (!c.started) continue;
        const parsed = parseToolArgs(c.args);
        content.push({
          type: "tool_call",
          id: c.id,
          name: c.name,
          args: parsed.args,
          ...(parsed.argsError !== undefined ? { argsError: parsed.argsError } : {}),
          ...(Object.keys(c.extra).length > 0 ? { providerData: c.extra } : {}),
        });
      }
      const stopReason = mapFinish(finish, calls.some((c) => c.started));
      const mapped = mapUsage(usage);
      const message: AssistantMessage = { role: "assistant", content, usage: mapped, stopReason };
      // A server that ignores `stream_options.include_usage` (or reports all zeros) did not measure anything.
      const usageMissing = usage === undefined || (num(usage.prompt_tokens) === 0 && num(usage.completion_tokens) === 0);
      yield { type: "done", message, usage: mapped, stopReason, ...(usageMissing ? { usageMissing: true } : {}) };
    }
  }

  return guardedClient(options, run);
}
