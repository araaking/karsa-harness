// Rebuilds the agent's message history from a session log. Pure: text in, data out.

import type { Message, ToolCallContent, Usage } from "../llm/types";
import { applyCompaction } from "./compaction";
import { stripImageBlocks } from "./images";
import { INTERRUPTED_TEXT } from "./loop";
import type { Envelope, EntryType, SessionHeader } from "./session-log";
import type { StopReason } from "./types";
import { addUsage, emptyUsage } from "./usage";

/** Any envelope of a log. Entry types this version does not know are kept and ignored by replay. */
export type LogEnvelope = { type: string; seq: number; time: number; data: unknown };

export interface ParsedLog {
  header: SessionHeader;
  entries: LogEnvelope[];
  /** The last line was cut off (a crash in the middle of a write) and is ignored. */
  tornTail: boolean;
  /**
   * The valid part of the text: the header and every whole line, each ending in a newline. In
   * tolerant mode corrupt middle lines stay in it (only a torn tail is cut), so repairing a torn
   * tail never deletes data.
   */
  validText: string;
  /** 1-based line numbers of corrupt middle lines that tolerant parsing skipped (always empty in strict mode). */
  skippedLines: number[];
}

export interface ParseOptions {
  /**
   * Skip a corrupt line in the middle of the log instead of failing the whole parse. Default false
   * (strict): tests and tools that must see a damaged log as an error keep that behaviour.
   */
  tolerant?: boolean;
}

export type ParseResult = { ok: true; log: ParsedLog } | { ok: false; error: string };

export const SUPPORTED_LOG_VERSION = 1;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asEnvelope(v: unknown): LogEnvelope | undefined {
  if (!isObject(v)) return undefined;
  if (typeof v.type !== "string" || typeof v.seq !== "number" || !Number.isFinite(v.seq)) return undefined;
  return { type: v.type, seq: v.seq, time: typeof v.time === "number" ? v.time : 0, data: v.data };
}

/**
 * Parses the JSONL text of a session log: the header, then envelopes. A last line that does not
 * parse is a torn write and is ignored (`tornTail`); a bad line anywhere else, a missing header
 * or an unknown `version` is an error, unless `tolerant` (then a bad middle line is skipped and listed
 * in `skippedLines`; a bad header is still an error).
 */
export function parseSessionLog(text: string, opts: ParseOptions = {}): ParseResult {
  const raw = text.split("\n");
  if (raw[raw.length - 1] === "") raw.pop();
  // Keep original line numbers for messages; skip blank lines.
  const lines: { n: number; text: string }[] = [];
  raw.forEach((l, i) => {
    const t = l.endsWith("\r") ? l.slice(0, -1) : l;
    if (t.trim() !== "") lines.push({ n: i + 1, text: t });
  });
  if (lines.length === 0) return { ok: false, error: "The session log is empty." };

  let header: SessionHeader;
  try {
    const first: unknown = JSON.parse(lines[0]!.text);
    if (!isObject(first) || first.type !== "session") {
      return { ok: false, error: "This is not a Karsa session log (the first line is not a session header)." };
    }
    if (first.version !== SUPPORTED_LOG_VERSION) {
      return {
        ok: false,
        error: `Unsupported session log version ${JSON.stringify(first.version)}; this Karsa reads version ${SUPPORTED_LOG_VERSION}.`,
      };
    }
    header = first as unknown as SessionHeader;
  } catch {
    return { ok: false, error: "This is not a Karsa session log (the first line is not valid JSON)." };
  }

  const entries: LogEnvelope[] = [];
  const valid: string[] = [lines[0]!.text];
  const skippedLines: number[] = [];
  let tornTail = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    let env: LogEnvelope | undefined;
    try {
      env = asEnvelope(JSON.parse(line.text));
    } catch {
      env = undefined;
    }
    if (!env) {
      if (i === lines.length - 1) {
        tornTail = true;
        break;
      }
      if (opts.tolerant) {
        skippedLines.push(line.n);
        valid.push(line.text); // kept verbatim in validText: repairing a torn tail must not delete data
        continue;
      }
      return { ok: false, error: `Line ${line.n} of the session log is not a valid entry.` };
    }
    entries.push(env);
    valid.push(line.text);
  }
  return { ok: true, log: { header, entries, tornTail, validText: `${valid.join("\n")}\n`, skippedLines } };
}

function synthetic(id: string): Message {
  return { role: "tool", toolCallId: id, content: [{ type: "text", text: INTERRUPTED_TEXT }], isError: true };
}

/**
 * Makes a history valid for both LLM APIs: every tool call of an assistant message gets a result
 * right after its results (a call whose result is missing, for example after a crash in the middle
 * of a turn, gets an error result with `INTERRUPTED_TEXT`), and a tool message that answers no
 * pending call is dropped. Returns a new array; the messages themselves are not copied.
 */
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
      if (i < 0) continue; // an orphan result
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
  /** The history as the agent had it, repaired. */
  messages: Message[];
  /** Highest `seq` in the log (0 when there are no entries). */
  lastSeq: number;
  /** Cumulative usage over the model calls in the log. */
  usage: Usage;
  /** Cumulative cost; `undefined` when any call's cost was unknown (never 0 for unknown). */
  cost: number | undefined;
  /** Usage of the last complete model call, if any. */
  lastCall?: Usage;
  /** Number of complete model calls. */
  calls: number;
  /** Reason of the last `turn/end`, if any. */
  lastReason?: StopReason;
  /** Synthetic results added by the repair. */
  repaired: number;
  /** Recorded spill-file paths keyed by `toolCallId` (for hard-cleared stubs after resume). */
  outputPaths?: Record<string, string>;
}

type Data<K extends EntryType> = Envelope<K>["data"];

/** Replays parsed envelopes into the history the model saw. */
export function replayEntries(header: SessionHeader, entries: readonly LogEnvelope[]): ReplayResult {
  const raw: Message[] = [];
  let lastSeq = 0;
  let usage = emptyUsage();
  let costSum = 0;
  let costKnown = true;
  let lastCall: Usage | undefined;
  let calls = 0;
  let lastReason: StopReason | undefined;
  const outputPaths: Record<string, string> = {};

  for (const e of entries) {
    if (e.seq > lastSeq) lastSeq = e.seq;
    if (!isObject(e.data)) continue;
    switch (e.type) {
      case "user/message": {
        const d = e.data as unknown as Data<"user/message">;
        if (typeof d.text !== "string") break;
        const blocks = Array.isArray(d.contextBlocks) ? d.contextBlocks.filter((b) => typeof b === "string") : [];
        const parts = Array.isArray(d.parts)
          ? d.parts.filter((p) => p !== null && typeof p === "object" && typeof (p as { type?: unknown }).type === "string")
          : undefined;
        raw.push({
          role: "user",
          content: [
            ...blocks.map((t) => ({ type: "text" as const, text: t })),
            ...(parts !== undefined ? parts : [{ type: "text" as const, text: d.text }]),
          ],
        });
        break;
      }
      case "assistant/message": {
        const d = e.data as unknown as Data<"assistant/message">;
        if (!isObject(d.message) || d.message.role !== "assistant") break;
        raw.push(d.message);
        usage = addUsage(usage, d.usage ?? emptyUsage());
        // A partial message (stream failed or was cancelled) has no stop reason and cost nothing.
        if (d.message.stopReason !== undefined) {
          calls++;
          lastCall = { ...(d.usage ?? emptyUsage()) };
          if (typeof d.cost === "number" && Number.isFinite(d.cost)) costSum += d.cost;
          else costKnown = false;
        }
        break;
      }
      case "tool/result": {
        const d = e.data as unknown as Data<"tool/result">;
        if (typeof d.toolCallId !== "string" || !Array.isArray(d.content)) break;
        raw.push({ role: "tool", toolCallId: d.toolCallId, content: d.content, isError: d.isError === true });
        if (typeof d.outputPath === "string" && d.outputPath !== "") outputPaths[d.toolCallId] = d.outputPath;
        break;
      }
      case "turn/end": {
        const d = e.data as unknown as Data<"turn/end">;
        if (typeof d.reason === "string") lastReason = d.reason;
        break;
      }
      case "compaction/run": {
        const d = e.data as unknown as Data<"compaction/run">;
        if (typeof d.summary === "string") {
          const keep =
            typeof d.keepRecent === "number" && Number.isFinite(d.keepRecent) && d.keepRecent >= 1
              ? Math.floor(d.keepRecent)
              : 20;
          const trim = (e.data as { tailTrimChars?: unknown }).tailTrimChars;
          const tailTrim = typeof trim === "number" && Number.isFinite(trim) && trim > 0 ? Math.floor(trim) : undefined;
          const context = Array.isArray(d.context) ? d.context.filter((b) => typeof b === "string") : [];
          const compacted = applyCompaction(raw, d.summary, keep, tailTrim, context);
          raw.splice(0, raw.length, ...compacted);
          // The token count that triggered the compaction no longer describes the window.
          lastCall = undefined;
          if (isObject(d.usage)) {
            const u = d.usage as Partial<Usage>;
            usage = addUsage(usage, {
              input: typeof u.input === "number" ? u.input : 0,
              output: typeof u.output === "number" ? u.output : 0,
              cacheRead: typeof u.cacheRead === "number" ? u.cacheRead : 0,
              cacheWrite: typeof u.cacheWrite === "number" ? u.cacheWrite : 0,
            });
            if (typeof d.cost === "number" && Number.isFinite(d.cost)) costSum += d.cost;
            else costKnown = false;
          }
        }
        break;
      }
      case "usage/record": {
        const d = e.data as unknown as Data<"usage/record">;
        if (!isObject(d.usage)) break;
        usage = addUsage(usage, { ...emptyUsage(), ...d.usage });
        if (typeof d.cost === "number" && Number.isFinite(d.cost)) costSum += d.cost;
        else costKnown = false;
        break;
      }
      case "history/strip-images": {
        const stripped = stripImageBlocks(raw);
        raw.splice(0, raw.length, ...stripped.messages);
        break;
      }
      default:
        break; // tool/call, permission/decision, memory/capture, review/run, and anything newer
    }
  }

  const fixed = repairMessages(raw);
  return {
    header,
    messages: fixed.messages,
    lastSeq,
    usage,
    cost: costKnown ? costSum : undefined,
    ...(lastCall ? { lastCall } : {}),
    calls,
    ...(lastReason !== undefined ? { lastReason } : {}),
    repaired: fixed.repaired,
    ...(Object.keys(outputPaths).length > 0 ? { outputPaths } : {}),
  };
}

export type ReplayParse =
  | { ok: true; log: ParsedLog; replay: ReplayResult }
  | { ok: false; error: string };

/** `parseSessionLog` followed by `replayEntries`. Strict unless `opts.tolerant`. */
export function replaySession(text: string, opts: ParseOptions = {}): ReplayParse {
  const parsed = parseSessionLog(text, opts);
  if (!parsed.ok) return parsed;
  return { ok: true, log: parsed.log, replay: replayEntries(parsed.log.header, parsed.log.entries) };
}

/**
 * One step of a conversation as a person would see it (what a UI shows when a session is loaded):
 * the user's own text (never the injected context blocks), assistant text, tool calls and their results.
 */
export type ConversationItem =
  | { kind: "user"; text: string }
  | { kind: "assistant_text"; text: string }
  | { kind: "tool_call"; id: string; name: string; args: unknown }
  | { kind: "tool_result"; id: string; isError: boolean; text: string }
  | { kind: "compaction"; text: string };

/**
 * Walks the log entries in order and lists the conversation. Unlike `replayEntries` it keeps the
 * user's own text apart from the context blocks, and does not repair anything: a call without a
 * result stays without one (the caller decides how to show it).
 */
export function conversationItems(entries: readonly LogEnvelope[]): ConversationItem[] {
  const out: ConversationItem[] = [];
  for (const e of entries) {
    if (!isObject(e.data)) continue;
    switch (e.type) {
      case "user/message": {
        const d = e.data as unknown as Data<"user/message">;
        if (typeof d.text === "string") out.push({ kind: "user", text: d.text });
        break;
      }
      case "assistant/message": {
        const d = e.data as unknown as Data<"assistant/message">;
        if (!isObject(d.message) || d.message.role !== "assistant" || !Array.isArray(d.message.content)) break;
        for (const c of d.message.content) {
          if (c.type === "text" && c.text !== "") out.push({ kind: "assistant_text", text: c.text });
          else if (c.type === "tool_call") out.push({ kind: "tool_call", id: c.id, name: c.name, args: c.args });
        }
        break;
      }
      case "tool/result": {
        const d = e.data as unknown as Data<"tool/result">;
        if (typeof d.toolCallId !== "string" || !Array.isArray(d.content)) break;
        const text = d.content.map((c) => (c.type === "text" ? c.text : "")).join("");
        out.push({ kind: "tool_result", id: d.toolCallId, isError: d.isError === true, text });
        break;
      }
      case "compaction/run": {
        const d = e.data as unknown as Data<"compaction/run">;
        if (typeof d.summary === "string") out.push({ kind: "compaction", text: d.summary });
        break;
      }
      default:
        break;
    }
  }
  return out;
}
