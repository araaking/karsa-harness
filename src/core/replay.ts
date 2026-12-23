// Rebuilds the agent's message history from a session log. Pure: text in, data out.
// Uses typed runtime validators (no unsafe casts) and supports append-only `conversation/rewind` entries.

import type { AssistantMessage, Content, Message, ToolCallContent, Usage } from "../llm/types";
import { isRecord } from "../shared/is-record";
import { applyCompaction } from "./compaction";
import { stripImageBlocks } from "./images";
import { INTERRUPTED_TEXT } from "./loop";
import type { EntryDataMap, SessionEngineRef, SessionHeader } from "./session-log";
import type { StopReason } from "./types";
import { addUsage, emptyUsage } from "./usage";

/** Any envelope of a log. Entry types this version does not know are kept and ignored by replay. */
export type LogEnvelope = { type: string; seq: number; time: number; data: unknown };

export interface ParsedLog {
  header: SessionHeader;
  entries: LogEnvelope[];
  /** The last line was cut off (a crash in the middle of a write) and is ignored. */
  tornTail: boolean;
  /** The valid part of the text: the header and every whole line, each ending in a newline. */
  validText: string;
  /** 1-based line numbers of corrupt middle lines that tolerant parsing skipped. */
  skippedLines: number[];
}

export interface ParseOptions {
  tolerant?: boolean;
}

export type ParseResult = { ok: true; log: ParsedLog } | { ok: false; error: string };

export const SUPPORTED_LOG_VERSION = 1;

const STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
  "error",
]);

function asEnvelope(v: unknown): LogEnvelope | undefined {
  if (!isRecord(v)) return undefined;
  if (typeof v.type !== "string" || typeof v.seq !== "number" || !Number.isFinite(v.seq)) return undefined;
  return { type: v.type, seq: v.seq, time: typeof v.time === "number" ? v.time : 0, data: v.data };
}

function parseEngineRef(v: unknown): SessionEngineRef | undefined {
  if (!isRecord(v) || (v.kind !== "claude-cli" && v.kind !== "acp")) return undefined;
  if (typeof v.agent !== "string" || typeof v.externalId !== "string") return undefined;
  return { kind: v.kind, agent: v.agent, externalId: v.externalId };
}

function parseHeader(v: Record<string, unknown>): SessionHeader | undefined {
  if (v.type !== "session" || v.version !== SUPPORTED_LOG_VERSION) return undefined;
  if (typeof v.id !== "string" || typeof v.cwd !== "string" || typeof v.model !== "string") return undefined;
  if (typeof v.createdAt !== "number" || !Number.isFinite(v.createdAt)) return undefined;
  const header: SessionHeader = {
    type: "session",
    version: 1,
    id: v.id,
    createdAt: v.createdAt,
    cwd: v.cwd,
    model: v.model,
  };
  if (typeof v.system === "string") header.system = v.system;
  if (typeof v.parentId === "string") header.parentId = v.parentId;
  if (typeof v.branchFromSeq === "number" && Number.isFinite(v.branchFromSeq)) header.branchFromSeq = v.branchFromSeq;
  const engine = parseEngineRef(v.engine);
  if (engine) header.engine = engine;
  return header;
}

function parseUsage(v: unknown): Usage | undefined {
  if (!isRecord(v)) return undefined;
  return {
    input: typeof v.input === "number" && Number.isFinite(v.input) ? v.input : 0,
    output: typeof v.output === "number" && Number.isFinite(v.output) ? v.output : 0,
    cacheRead: typeof v.cacheRead === "number" && Number.isFinite(v.cacheRead) ? v.cacheRead : 0,
    cacheWrite: typeof v.cacheWrite === "number" && Number.isFinite(v.cacheWrite) ? v.cacheWrite : 0,
  };
}

function parseContentArray(raw: unknown): Content[] {
  if (!Array.isArray(raw)) return [];
  const out: Content[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.type !== "string") continue;
    const origin = typeof item.origin === "string" ? { origin: item.origin } : {};
    if (item.type === "text" && typeof item.text === "string") {
      out.push({ type: "text", text: item.text });
    } else if (item.type === "image" && typeof item.data === "string" && typeof item.mediaType === "string") {
      out.push({ type: "image", data: item.data, mediaType: item.mediaType });
    } else if (item.type === "thinking" && typeof item.text === "string") {
      out.push({
        type: "thinking",
        text: item.text,
        ...(typeof item.signature === "string" ? { signature: item.signature } : {}),
        ...(item.field === "reasoning_content" ? { field: "reasoning_content" } : {}),
        ...origin,
      });
    } else if (item.type === "tool_call" && typeof item.id === "string" && typeof item.name === "string") {
      out.push({
        type: "tool_call",
        id: item.id,
        name: item.name,
        args: item.args,
        ...(typeof item.argsError === "string" ? { argsError: item.argsError } : {}),
        ...(item.providerData !== undefined ? { providerData: item.providerData } : {}),
        ...origin,
      });
    } else if (item.type === "opaque" && typeof item.provider === "string") {
      out.push({ type: "opaque", provider: item.provider, data: item.data, ...origin });
    }
  }
  return out;
}

function parseAssistantMessage(raw: unknown): AssistantMessage | undefined {
  if (!isRecord(raw) || raw.role !== "assistant") return undefined;
  const msg: AssistantMessage = {
    role: "assistant",
    content: parseContentArray(raw.content),
  };
  const u = parseUsage(raw.usage);
  if (u) msg.usage = u;
  if (raw.stopReason === "end_turn" || raw.stopReason === "tool_use" || raw.stopReason === "max_tokens" || raw.stopReason === "refusal") {
    msg.stopReason = raw.stopReason;
  }
  if (isRecord(raw.stopDetails)) {
    msg.stopDetails = {
      ...(typeof raw.stopDetails.category === "string" || raw.stopDetails.category === null
        ? { category: raw.stopDetails.category }
        : {}),
      ...(typeof raw.stopDetails.explanation === "string" || raw.stopDetails.explanation === null
        ? { explanation: raw.stopDetails.explanation }
        : {}),
    };
  }
  return msg;
}

function parseHeaderLine(text: string): { header: SessionHeader } | { error: string } {
  let first: unknown;
  try {
    first = JSON.parse(text);
  } catch {
    return { error: "This is not a Karsa session log (the first line is not valid JSON)." };
  }
  if (!isRecord(first) || first.type !== "session") {
    return { error: "This is not a Karsa session log (the first line is not a session header)." };
  }
  if (first.version !== SUPPORTED_LOG_VERSION) {
    return {
      error: `Unsupported session log version ${JSON.stringify(first.version)}; this Karsa reads version ${SUPPORTED_LOG_VERSION}.`,
    };
  }
  const header = parseHeader(first);
  return header ? { header } : { error: "The session log header is malformed." };
}

/**
 * Parses a session log one line at a time (without its newline), so a long log need not be held as
 * one string. `keepText` collects `validText`; without it that stays empty.
 */
export function createSessionLogParser(opts: ParseOptions & { keepText?: boolean } = {}): {
  push(line: string): void;
  finish(): ParseResult;
} {
  let n = 0;
  let header: SessionHeader | undefined;
  let error: string | undefined;
  /** A line that does not parse: a torn tail if nothing follows it. */
  let bad: { n: number; text: string } | undefined;
  const entries: LogEnvelope[] = [];
  const valid: string[] = [];
  const skippedLines: number[] = [];
  const keep = (text: string): void => {
    if (opts.keepText) valid.push(text);
  };

  return {
    push(line) {
      n++;
      const text = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (error !== undefined || text.trim() === "") return;
      if (header === undefined) {
        const first = parseHeaderLine(text);
        if ("error" in first) error = first.error;
        else {
          header = first.header;
          keep(text);
        }
        return;
      }
      if (bad !== undefined) {
        if (!opts.tolerant) {
          error = `Line ${bad.n} of the session log is not a valid entry.`;
          return;
        }
        skippedLines.push(bad.n);
        keep(bad.text);
        bad = undefined;
      }
      let env: LogEnvelope | undefined;
      try {
        env = asEnvelope(JSON.parse(text));
      } catch {
        env = undefined;
      }
      if (!env) {
        bad = { n, text };
        return;
      }
      entries.push(env);
      keep(text);
    },
    finish() {
      if (error !== undefined) return { ok: false, error };
      if (header === undefined) return { ok: false, error: "The session log is empty." };
      const validText = opts.keepText ? `${valid.join("\n")}\n` : "";
      return { ok: true, log: { header, entries, tornTail: bad !== undefined, validText, skippedLines } };
    },
  };
}

/**
 * Parses the JSONL text of a session log: the header, then envelopes.
 */
export function parseSessionLog(text: string, opts: ParseOptions = {}): ParseResult {
  const parser = createSessionLogParser({ ...opts, keepText: true });
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) parser.push(line);
  return parser.finish();
}

function synthetic(id: string): Message {
  return { role: "tool", toolCallId: id, content: [{ type: "text", text: INTERRUPTED_TEXT }], isError: true };
}

export function repairMessages(messages: readonly Message[]): { messages: Message[]; repaired: number } {
  const out: Message[] = [];
  let pending: string[] = [];
  let repaired = 0;
  const flush = (): void => {
    for (const id of pending) {
      out.push(synthetic(id));
      repaired++;
    }
    pending = [];
  };
  for (const m of messages) {
    if (m.role === "tool") {
      const i = pending.indexOf(m.toolCallId);
      if (i < 0) continue;
      pending.splice(i, 1);
      out.push(m);
      continue;
    }
    flush();
    out.push(m);
    if (m.role === "assistant") {
      pending = m.content.filter((c): c is ToolCallContent => c.type === "tool_call").map((c) => c.id);
    }
  }
  flush();
  return { messages: out, repaired };
}

export interface ReplayResult {
  header: SessionHeader;
  messages: Message[];
  lastSeq: number;
  usage: Usage;
  cost: number | undefined;
  lastCall?: Usage;
  calls: number;
  lastReason?: StopReason;
  repaired: number;
  outputPaths?: Record<string, string>;
  /** The model the user last switched to (`model/switch`); absent when they never did. */
  modelSwitch?: EntryDataMap["model/switch"];
  /** Checkpoints recorded in the log (`checkpoint/taken`). */
  checkpoints?: { ref: string; atSeq: number }[];
}

/**
 * Resolves the append-only `conversation/rewind` and `conversation/redo` markers into the entries
 * whose effect is still in the history. A redo brings back what the last rewind dropped; like the
 * live agent, a new prompt or a compaction after the rewind rules that out.
 */
function applyRewinds(entries: readonly LogEnvelope[]): { active: LogEnvelope[]; maxSeq: number } {
  let maxSeq = 0;
  let active: LogEnvelope[] = [];
  let undone: { entries: LogEnvelope[]; at: number } | undefined;
  for (const e of entries) {
    if (e.seq > maxSeq) maxSeq = e.seq;
    if (e.type === "conversation/rewind" && isRecord(e.data) && typeof e.data.toSeq === "number" && Number.isFinite(e.data.toSeq)) {
      const toSeq = e.data.toSeq;
      undone = { entries: active, at: e.seq };
      active = active.filter((item) => item.seq <= toSeq);
      continue;
    }
    if (e.type === "conversation/redo") {
      if (undone) {
        const since = undone.at;
        active = [...undone.entries, ...active.filter((item) => item.seq > since)];
        undone = undefined;
      }
      continue;
    }
    if (e.type === "user/message" || e.type === "compaction/run") undone = undefined;
    active.push(e);
  }
  return { active, maxSeq };
}

/**
 * What the model calls of the log spent. A rewind drops messages, not money: every call counts,
 * whichever history it is part of now, so a resumed session's spend limits are not loosened.
 */
function spentIn(entries: readonly LogEnvelope[]): { usage: Usage; cost: number | undefined; calls: number; lastCall?: Usage } {
  let usage = emptyUsage();
  let costSum = 0;
  let costKnown = true;
  let calls = 0;
  /** The last call says how full the window is: meaningless once the history was rewritten. */
  let lastCall: Usage | undefined;
  const add = (u: Usage, cost: unknown): void => {
    usage = addUsage(usage, u);
    if (typeof cost === "number" && Number.isFinite(cost)) costSum += cost;
    else costKnown = false;
  };
  for (const e of entries) {
    if (e.type === "conversation/rewind" || e.type === "conversation/redo") lastCall = undefined;
    if (!isRecord(e.data)) continue;
    const d = e.data;
    if (e.type === "assistant/message") {
      const msg = parseAssistantMessage(d.message);
      if (!msg) continue;
      const u = parseUsage(d.usage) ?? emptyUsage();
      // A partial message (stream failed or was cancelled) has no stop reason and cost nothing.
      if (msg.stopReason === undefined) {
        usage = addUsage(usage, u);
        continue;
      }
      calls++;
      lastCall = { ...u };
      add(u, d.cost);
    } else if (e.type === "compaction/run" && typeof d.summary === "string") {
      lastCall = undefined;
      const u = parseUsage(d.usage);
      if (u) add(u, d.cost);
    } else if (e.type === "usage/record") {
      const u = parseUsage(d.usage);
      if (u) add(u, d.cost);
    }
  }
  return { usage, cost: costKnown ? costSum : undefined, calls, ...(lastCall ? { lastCall } : {}) };
}

/**
 * The message one `user/message`, `assistant/message` or `tool/result` entry adds to the history. Also
 * the way a mirrored conversation (an external engine's) is added to it, so that replay is exact.
 */
export function messageFromEntry(type: string, data: unknown): Message | undefined {
  if (!isRecord(data)) return undefined;
  const d = data;
  switch (type) {
    case "user/message": {
      if (typeof d.text !== "string") return undefined;
      const blocks = Array.isArray(d.contextBlocks)
        ? d.contextBlocks.filter((b): b is string => typeof b === "string")
        : [];
      const parts = Array.isArray(d.parts) ? parseContentArray(d.parts) : undefined;
      return {
        role: "user",
        content: [
          ...blocks.map((t) => ({ type: "text" as const, text: t })),
          ...(parts !== undefined ? parts : [{ type: "text" as const, text: d.text }]),
        ],
      };
    }
    case "assistant/message":
      return parseAssistantMessage(d.message);
    case "tool/result":
      if (typeof d.toolCallId !== "string" || !Array.isArray(d.content)) return undefined;
      return { role: "tool", toolCallId: d.toolCallId, content: parseContentArray(d.content), isError: d.isError === true };
    default:
      return undefined;
  }
}

/** The user's last model choice. A rewind drops messages, not the choice, so every entry counts. */
function lastModelSwitch(entries: readonly LogEnvelope[]): EntryDataMap["model/switch"] | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== "model/switch" || !isRecord(e.data) || typeof e.data.model !== "string" || e.data.model === "") continue;
    const p = e.data.provider;
    return {
      model: e.data.model,
      ...(isRecord(p) && typeof p.id === "string" && typeof p.name === "string" ? { provider: { id: p.id, name: p.name } } : {}),
    };
  }
  return undefined;
}

/** Replays parsed envelopes into the history the model saw. */
export function replayEntries(header: SessionHeader, entries: readonly LogEnvelope[]): ReplayResult {
  const { active, maxSeq } = applyRewinds(entries);
  const raw: Message[] = [];
  let lastReason: StopReason | undefined;
  const outputPaths: Record<string, string> = {};
  const checkpoints: { ref: string; atSeq: number }[] = [];

  for (const e of active) {
    if (!isRecord(e.data)) continue;
    const d = e.data;
    switch (e.type) {
      case "user/message":
      case "assistant/message": {
        const msg = messageFromEntry(e.type, d);
        if (msg) raw.push(msg);
        break;
      }
      case "tool/result": {
        const msg = messageFromEntry(e.type, d);
        if (msg?.role !== "tool") break;
        raw.push(msg);
        if (typeof d.outputPath === "string" && d.outputPath !== "") outputPaths[msg.toolCallId] = d.outputPath;
        break;
      }
      case "turn/end": {
        if (typeof d.reason === "string" && STOP_REASONS.has(d.reason)) {
          lastReason = d.reason as StopReason;
        }
        break;
      }
      case "compaction/run": {
        if (typeof d.summary === "string") {
          const keep =
            typeof d.keepRecent === "number" && Number.isFinite(d.keepRecent) && d.keepRecent >= 1
              ? Math.floor(d.keepRecent)
              : 20;
          const tailTrim =
            typeof d.tailTrimChars === "number" && Number.isFinite(d.tailTrimChars) && d.tailTrimChars > 0
              ? Math.floor(d.tailTrimChars)
              : undefined;
          const context = Array.isArray(d.context)
            ? d.context.filter((b): b is string => typeof b === "string")
            : [];
          const compacted = applyCompaction(raw, d.summary, keep, tailTrim, context);
          raw.splice(0, raw.length, ...compacted);
        }
        break;
      }
      case "history/strip-images": {
        const stripped = stripImageBlocks(raw);
        raw.splice(0, raw.length, ...stripped.messages);
        break;
      }
      case "checkpoint/taken": {
        if (typeof d.ref === "string" && typeof d.atSeq === "number" && Number.isFinite(d.atSeq)) {
          checkpoints.push({ ref: d.ref, atSeq: d.atSeq });
        }
        break;
      }
      default:
        break;
    }
  }

  const fixed = repairMessages(raw);
  const modelSwitch = lastModelSwitch(entries);
  return {
    header,
    messages: fixed.messages,
    lastSeq: maxSeq,
    ...spentIn(entries),
    ...(lastReason !== undefined ? { lastReason } : {}),
    repaired: fixed.repaired,
    ...(Object.keys(outputPaths).length > 0 ? { outputPaths } : {}),
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
    ...(modelSwitch ? { modelSwitch } : {}),
  };
}

export type ReplayParse =
  | { ok: true; log: ParsedLog; replay: ReplayResult }
  | { ok: false; error: string };

export function replaySession(text: string, opts: ParseOptions = {}): ReplayParse {
  const parsed = parseSessionLog(text, opts);
  if (!parsed.ok) return parsed;
  return { ok: true, log: parsed.log, replay: replayEntries(parsed.log.header, parsed.log.entries) };
}

export type ConversationItem =
  | { kind: "user"; text: string }
  | { kind: "assistant_text"; text: string }
  | { kind: "tool_call"; id: string; name: string; args: unknown }
  | { kind: "tool_result"; id: string; isError: boolean; text: string }
  | { kind: "compaction"; text: string };

export function conversationItems(entries: readonly LogEnvelope[]): ConversationItem[] {
  const { active } = applyRewinds(entries);
  const out: ConversationItem[] = [];
  for (const e of active) {
    if (!isRecord(e.data)) continue;
    const d = e.data;
    switch (e.type) {
      case "user/message": {
        if (typeof d.text === "string") out.push({ kind: "user", text: d.text });
        break;
      }
      case "assistant/message": {
        const msg = parseAssistantMessage(d.message);
        if (!msg) break;
        for (const c of msg.content) {
          if (c.type === "text" && c.text !== "") out.push({ kind: "assistant_text", text: c.text });
          else if (c.type === "tool_call") out.push({ kind: "tool_call", id: c.id, name: c.name, args: c.args });
        }
        break;
      }
      case "tool/result": {
        if (typeof d.toolCallId !== "string" || !Array.isArray(d.content)) break;
        const text = parseContentArray(d.content)
          .map((c) => (c.type === "text" ? c.text : ""))
          .join("");
        out.push({ kind: "tool_result", id: d.toolCallId, isError: d.isError === true, text });
        break;
      }
      case "compaction/run": {
        if (typeof d.summary === "string") out.push({ kind: "compaction", text: d.summary });
        break;
      }
      default:
        break;
    }
  }
  return out;
}
