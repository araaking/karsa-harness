// Translates the lines of `claude -p --output-format stream-json --verbose --include-partial-messages`
// into engine events. Pure: a parsed line in, events out; no I/O.
//
// Checked (2026-12-23) against the official docs and the published types, without running the CLI:
//  - code.claude.com/docs/en/headless and /cli-reference: the flags, `system/init` (mcp_servers,
//    mcp_server_errors), `system/api_retry`, sub-agent traffic marked by `parent_tool_use_id`.
//  - @anthropic-ai/claude-agent-sdk 0.3.357, sdk.d.ts: one assistant message per content block with a
//    shared `message.id`; `stream_event` carries Messages API streaming events; `tool_result` comes in a
//    `user` message; result subtypes; `total_cost_usd` is cumulative; `compact_boundary`. sdk.mjs: the
//    stdin line {type:"user", message:{role,content}, parent_tool_use_id:null}.
//  - /docs/en/errors, "Permission prompt tool returned an invalid result": one text block, no
//    structuredContent. The prompt tool's INPUT names are not documented: tool_name, input and
//    tool_use_id are taken from the SDK's `can_use_tool` request, and the schema is permissive.
//  - Not verified: whether SIGINT ends only the turn (the driver ends the process after it either way).

import type { Content, Message, StreamEvent, ToolResult, Usage } from "../../core";
import { isRecord } from "../../shared/is-record";
import type { EngineEvent, EngineTurnResult } from "./engine-types";

export type TranslatorItem = EngineEvent | { type: "result"; result: EngineTurnResult; userMessageUuids?: string[] };

export interface ClaudeTranslator {
  push(line: unknown): TranslatorItem[];
  /** Ends a message still open (the turn was cut off). */
  end(): TranslatorItem[];
}

type AssistantMessage = Extract<Message, { role: "assistant" }>;
type StopKind = NonNullable<AssistantMessage["stopReason"]>;

interface Block {
  kind: "text" | "thinking" | "tool_use";
  text: string;
  signature?: string;
  id: string;
  name: string;
  json: string;
  args: unknown;
  /** The complete block arrived (in an `assistant` message). */
  confirmed: boolean;
}

interface Open {
  id: string;
  blocks: Block[];
  byIndex: Map<number, Block>;
  usage: Usage | undefined;
  stopReason: StopKind | undefined;
  streamed: boolean;
  cutOff: boolean;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const records = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isRecord) : []);

/** Merges the fields a usage object reports over what is known (`message_delta` repeats only some). */
function mergeUsage(into: Usage | undefined, raw: unknown): Usage | undefined {
  if (!isRecord(raw)) return into;
  const base = into ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  return {
    input: num(raw.input_tokens) ?? base.input,
    output: num(raw.output_tokens) ?? base.output,
    cacheRead: num(raw.cache_read_input_tokens) ?? base.cacheRead,
    cacheWrite: num(raw.cache_creation_input_tokens) ?? base.cacheWrite,
  };
}

function stopKind(v: unknown): StopKind | undefined {
  if (v === "end_turn" || v === "tool_use" || v === "max_tokens" || v === "refusal") return v;
  if (v === "stop_sequence" || v === "pause_turn") return "end_turn";
  if (v === "model_context_window_exceeded") return "max_tokens";
  return undefined;
}

function content(blocks: readonly Block[]): Content[] {
  return blocks.map((b): Content => {
    if (b.kind === "text") return { type: "text", text: b.text };
    if (b.kind === "thinking") return { type: "thinking", text: b.text, ...(b.signature ? { signature: b.signature } : {}) };
    return { type: "tool_call", id: b.id, name: b.name, args: b.args };
  });
}

/** Tool output as `tool_result` carries it: a string, or text and image blocks. */
function resultContent(raw: unknown): Content[] {
  if (typeof raw === "string") return [{ type: "text", text: raw }];
  const out: Content[] = [];
  for (const block of records(raw)) {
    if (block.type === "text") out.push({ type: "text", text: str(block.text) });
    else if (block.type === "image" && isRecord(block.source) && typeof block.source.data === "string") {
      out.push({ type: "image", data: block.source.data, mediaType: str(block.source.media_type) || "image/png" });
    } else out.push({ type: "text", text: `[${str(block.type) || "unknown"} content]` });
  }
  return out;
}

/** What Claude's file tools change, from their input, for front ends that show diffs. */
function fileDiffs(name: string, input: unknown): { path: string; oldText?: string; newText: string }[] {
  if (!isRecord(input) || typeof input.file_path !== "string") return [];
  const path = input.file_path;
  const change = (e: Record<string, unknown>) =>
    typeof e.old_string === "string" && typeof e.new_string === "string" ? [{ path, oldText: e.old_string, newText: e.new_string }] : [];
  if (name === "Edit") return change(input);
  if (name === "MultiEdit") return records(input.edits).flatMap(change);
  return name === "Write" && typeof input.content === "string" ? [{ path, newText: input.content }] : [];
}

function parseArgs(json: string): unknown {
  if (json.trim() === "") return {};
  try {
    return JSON.parse(json) as unknown;
  } catch {
    return {};
  }
}

function turnResult(msg: Record<string, unknown>): EngineTurnResult {
  const subtype = str(msg.subtype) || "unknown";
  const isError = msg.is_error === true;
  const errors = Array.isArray(msg.errors) ? msg.errors.filter((e): e is string => typeof e === "string") : [];
  let outcome: Pick<EngineTurnResult, "stopReason" | "detail" | "error">;
  if (subtype === "success" && !isError) {
    const stop = stopKind(msg.stop_reason);
    outcome = { stopReason: stop === "max_tokens" || stop === "refusal" ? stop : "end_turn" };
  } else if (subtype === "error_max_turns") {
    outcome = { stopReason: "max_turn_requests", detail: "engine_max_turns" };
  } else if (subtype === "error_max_budget_usd") {
    outcome = { stopReason: "max_turn_requests", detail: "max_cost" };
  } else {
    const text = subtype === "success" ? str(msg.result) : errors.join("; ") || str(msg.result);
    outcome = { stopReason: "error", error: text || `Claude ended the turn with ${subtype}.` };
  }
  const numTurns = num(msg.num_turns);
  const durationMs = num(msg.duration_ms);
  const totalCostUsd = num(msg.total_cost_usd);
  return {
    ...outcome,
    subtype,
    isError: isError || subtype !== "success",
    ...(numTurns !== undefined ? { numTurns } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
  };
}

export function createClaudeTranslator(): ClaudeTranslator {
  let open: Open | undefined;
  let lastEnded: string | undefined;
  let counter = 0;
  let model: string | undefined;
  /** Tool calls seen so far, to name their results. */
  const names = new Map<string, string>();
  /** Calls already announced with `tool_execution_start`, with their input. */
  const announced = new Map<string, unknown>();

  const partial = (): AssistantMessage => ({ role: "assistant", content: content(open?.blocks ?? []) });
  const update = (delta: StreamEvent): EngineEvent => ({ type: "message_update", message: partial(), delta });

  function start(id: string, usage: unknown, out: TranslatorItem[]): Open {
    open = { id, blocks: [], byIndex: new Map(), usage: mergeUsage(undefined, usage), stopReason: undefined, streamed: false, cutOff: false };
    out.push({ type: "message_start", message: partial() });
    return open;
  }

  function announce(id: string, name: string, args: unknown, out: TranslatorItem[]): void {
    if (announced.has(id)) return;
    announced.set(id, args);
    out.push({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
  }

  function end(complete: boolean): TranslatorItem[] {
    const message = open;
    if (!message) return [];
    const out: TranslatorItem[] = [];
    for (const b of message.blocks) if (b.kind === "tool_use") announce(b.id, b.name, b.args, out);
    const calls = message.blocks.some((b) => b.kind === "tool_use");
    const stopReason = message.cutOff ? undefined : (message.stopReason ?? (complete ? (calls ? "tool_use" : "end_turn") : undefined));
    out.push({
      type: "message_end",
      message: {
        role: "assistant",
        content: content(message.blocks),
        ...(message.usage ? { usage: message.usage } : {}),
        ...(stopReason ? { stopReason } : {}),
      },
    });
    lastEnded = message.id;
    open = undefined;
    return out;
  }

  function streamEvent(event: Record<string, unknown>, out: TranslatorItem[]): void {
    switch (event.type) {
      case "message_start": {
        const message = isRecord(event.message) ? event.message : {};
        out.push(...end(true));
        start(str(message.id) || `msg_${++counter}`, message.usage, out).streamed = true;
        return;
      }
      case "content_block_start": {
        const block = isRecord(event.content_block) ? event.content_block : {};
        const kind = block.type;
        if (kind !== "text" && kind !== "thinking" && kind !== "tool_use") return;
        const message = open ?? start(`msg_${++counter}`, undefined, out);
        message.streamed = true;
        const b: Block = { kind, text: str(block.text) || str(block.thinking), id: str(block.id), name: str(block.name), json: "", args: {}, confirmed: false };
        message.blocks.push(b);
        message.byIndex.set(num(event.index) ?? message.blocks.length - 1, b);
        if (kind === "tool_use") {
          names.set(b.id, b.name);
          out.push(update({ type: "tool_call_start", id: b.id, name: b.name }));
        }
        return;
      }
      case "content_block_delta": {
        const b = open?.byIndex.get(num(event.index) ?? -1);
        const delta = isRecord(event.delta) ? event.delta : {};
        if (!b || b.confirmed) return;
        if (delta.type === "text_delta") {
          b.text += str(delta.text);
          out.push(update({ type: "text_delta", text: str(delta.text) }));
        } else if (delta.type === "thinking_delta") {
          b.text += str(delta.thinking);
          out.push(update({ type: "thinking_delta", text: str(delta.thinking) }));
        } else if (delta.type === "signature_delta") {
          b.signature = (b.signature ?? "") + str(delta.signature);
        } else if (delta.type === "input_json_delta") {
          b.json += str(delta.partial_json);
          out.push(update({ type: "tool_call_delta", id: b.id, argsDelta: str(delta.partial_json) }));
        }
        return;
      }
      case "content_block_stop": {
        const b = open?.byIndex.get(num(event.index) ?? -1);
        if (b?.kind !== "tool_use" || b.confirmed) return;
        b.args = parseArgs(b.json);
        out.push(update({ type: "tool_call_end", id: b.id }));
        return;
      }
      case "message_delta": {
        if (!open) return;
        const delta = isRecord(event.delta) ? event.delta : {};
        open.stopReason = stopKind(delta.stop_reason) ?? open.stopReason;
        open.usage = mergeUsage(open.usage, event.usage);
        return;
      }
      case "message_stop":
        out.push(...end(true));
        return;
    }
  }

  /** One complete block: confirms the streamed one, or shows it now when nothing was streamed. */
  function confirm(raw: Record<string, unknown>, out: TranslatorItem[]): void {
    const message = open!;
    const kind = raw.type;
    if (kind !== "text" && kind !== "thinking" && kind !== "tool_use") return;
    const id = str(raw.id);
    let b = message.blocks.find((x) => !x.confirmed && x.kind === kind && (kind !== "tool_use" || x.id === id));
    const shown = b !== undefined;
    if (!b) {
      b = { kind, text: "", id, name: str(raw.name), json: "", args: {}, confirmed: false };
      message.blocks.push(b);
    }
    b.confirmed = true;
    if (kind === "tool_use") {
      b.id = id;
      b.name = str(raw.name);
      b.args = raw.input ?? {};
      names.set(id, b.name);
      if (!shown) {
        out.push(update({ type: "tool_call_start", id, name: b.name }));
        out.push(update({ type: "tool_call_delta", id, argsDelta: JSON.stringify(b.args) }));
        out.push(update({ type: "tool_call_end", id }));
      }
      announce(id, b.name, b.args, out);
      return;
    }
    b.text = kind === "text" ? str(raw.text) : str(raw.thinking);
    if (kind === "thinking" && typeof raw.signature === "string") b.signature = raw.signature;
    if (!shown && b.text !== "") out.push(update({ type: kind === "text" ? "text_delta" : "thinking_delta", text: b.text }));
  }

  function assistant(msg: Record<string, unknown>, out: TranslatorItem[]): void {
    const message = isRecord(msg.message) ? msg.message : {};
    const blocks = records(message.content);
    if (typeof msg.parent_tool_use_id === "string") {
      for (const b of blocks) {
        if (b.type !== "tool_use") continue;
        const call = { id: str(b.id), name: str(b.name), input: b.input ?? {} };
        out.push({ type: "tool_execution_update", toolCallId: msg.parent_tool_use_id, toolName: names.get(msg.parent_tool_use_id) ?? "Task", partialResult: { subagentCall: call } });
      }
      return;
    }
    const id = str(message.id) || `msg_${++counter}`;
    if (open?.id !== id) {
      // A block of a message already ended: only a call not announced yet matters.
      if (id === lastEnded) {
        for (const b of blocks) if (b.type === "tool_use") announce(str(b.id), str(b.name), b.input ?? {}, out);
        return;
      }
      out.push(...end(true));
      start(id, message.usage, out);
    }
    if (msg.aborted === true) open!.cutOff = true;
    for (const b of blocks) confirm(b, out);
    open!.stopReason = stopKind(message.stop_reason) ?? open!.stopReason;
  }

  function user(msg: Record<string, unknown>, out: TranslatorItem[]): void {
    const message = isRecord(msg.message) ? msg.message : {};
    const results = records(message.content).filter((b) => b.type === "tool_result");
    if (results.length === 0) return;
    if (typeof msg.parent_tool_use_id === "string") {
      for (const r of results) {
        out.push({
          type: "tool_execution_update",
          toolCallId: msg.parent_tool_use_id,
          toolName: names.get(msg.parent_tool_use_id) ?? "Task",
          partialResult: { subagentResult: str(r.tool_use_id) },
        });
      }
      return;
    }
    // Without stream events nothing else says that the message is complete.
    if (open && !open.streamed) out.push(...end(true));
    for (const r of results) {
      const id = str(r.tool_use_id);
      const name = names.get(id);
      if (name === undefined) continue;
      const diffs = r.is_error === true ? [] : fileDiffs(name, announced.get(id));
      const result: ToolResult = { content: resultContent(r.content), isError: r.is_error === true, ...(diffs.length > 0 ? { details: { diffs } } : {}) };
      out.push({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: r.is_error === true });
    }
  }

  function system(msg: Record<string, unknown>, out: TranslatorItem[]): void {
    if (msg.subtype === "init") {
      model = str(msg.model) || model;
      if (model) out.push({ type: "engine_info", model });
      if (typeof msg.session_id === "string") out.push({ type: "engine_session", externalId: msg.session_id, reason: "Claude continues in another conversation" });
      if (records(msg.mcp_servers).some((s) => s.name === "karsa" && s.status !== "connected" && s.status !== "pending")) {
        out.push({ type: "engine_notice", message: "Claude could not connect to Karsa's MCP server: memory and MCP tools are missing, and permission requests are denied." });
      }
      for (const e of records(msg.mcp_server_errors)) {
        out.push({ type: "engine_notice", message: `Claude skipped the MCP server "${str(e.name)}": ${str(e.message)}` });
      }
    } else if (msg.subtype === "compact_boundary") {
      const meta = isRecord(msg.compact_metadata) ? msg.compact_metadata : {};
      const summary = `Compacted by Claude (${str(meta.trigger) || "auto"}, ${num(meta.pre_tokens) ?? "?"} tokens)`;
      out.push({ type: "compaction", droppedMessages: 0, summary });
    } else if (msg.subtype === "api_retry") {
      const delay = Math.round((num(msg.retry_delay_ms) ?? 0) / 1000);
      out.push({
        type: "engine_notice",
        message: `Claude's API request failed (${str(msg.error) || "unknown"}); retry ${num(msg.attempt) ?? "?"} of ${num(msg.max_retries) ?? "?"} in ${delay}s.`,
      });
    }
  }

  function result(msg: Record<string, unknown>, out: TranslatorItem[]): void {
    out.push(...end(msg.subtype === "success" && msg.is_error !== true));
    const usage = isRecord(msg.modelUsage) ? msg.modelUsage : {};
    const own = model !== undefined && isRecord(usage[model]) ? [usage[model]] : Object.values(usage);
    const windows = own.map((u) => (isRecord(u) ? num(u.contextWindow) : undefined)).filter((w) => w !== undefined);
    if (windows.length > 0) out.push({ type: "engine_info", contextWindow: Math.max(...windows) });
    const uuids = Array.isArray(msg.user_message_uuids)
      ? msg.user_message_uuids.filter((u): u is string => typeof u === "string")
      : typeof msg.user_message_uuid === "string"
        ? [msg.user_message_uuid]
        : undefined;
    out.push({ type: "result", result: turnResult(msg), ...(uuids ? { userMessageUuids: uuids } : {}) });
  }

  return {
    push(line) {
      if (!isRecord(line)) return [];
      const out: TranslatorItem[] = [];
      if (line.type === "stream_event") {
        if (typeof line.parent_tool_use_id !== "string" && isRecord(line.event)) streamEvent(line.event, out);
      } else if (line.type === "assistant") assistant(line, out);
      else if (line.type === "user") user(line, out);
      else if (line.type === "system") system(line, out);
      else if (line.type === "result") result(line, out);
      return out;
    },
    end: () => end(false),
  };
}
