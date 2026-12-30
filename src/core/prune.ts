// Context hygiene: old tool output is not re-sent in full on every request. `pruneForRequest` is a
// pure function applied ONLY to the copy of the history that goes out with a request, after the
// per-turn trailer logic: the live history, the session log and replay never see its output, so
// replay stays exact and the stored conversation is untouched.
//
// Two levers, both aimed at the OLD part of the history (everything before the last
// `protectAssistantTurns` assistant messages):
//   - soft trim: a tool result longer than `softTrimChars` keeps head and tail, the middle becomes a marker;
//   - hard clear: once the (unpruned) history fills `hardClearFraction` of the window, old tool results are
//     replaced by a one-line stub (with the spill path when the full output was saved to a file).
//
// Old tool calls are cut the same way: long string arguments (a whole file passed to `write`) keep
// head and tail in the outgoing copy. The arguments stay a JSON object.
//
// Prompt-cache friendliness: the pruned region only ever grows, and it grows in large steps of the
// ORIGINAL history (a tenth of the window, at least 16k tokens). Between two steps the outgoing prefix
// is byte-identical. A step rewrites only what lies behind the previous step's end, so `planPrune`
// also reports the last two step ends for the adapter to put cache breakpoints on. Everything below
// depends only on the messages before a position (never on later ones), which is what makes the
// boundary move forward monotonically.

import type { Message } from "../llm/types";
import { estimateMessagesChars, trimTextTo } from "./compaction";

export interface PruneSettings {
  enabled: boolean;
  /** The newest this-many assistant messages (and everything after them) are never pruned. Default 3. */
  protectAssistantTurns: number;
  /** Older tool results longer than this keep head+tail only. Default 4000 chars. */
  softTrimChars: number;
  /** Fraction of the context window at which old tool results become stubs. Default 0.5. */
  hardClearFraction: number;
  /** The pruned region only advances in multiples of this many (estimated) tokens. Default: from the window. */
  chunkTokens?: number;
  /** Where the full output of a tool call was saved (for the stub text); undefined = not saved. */
  spillPath?: (toolCallId: string) => string | undefined;
}

export const DEFAULT_PRUNE_SETTINGS: PruneSettings = {
  enabled: true,
  protectAssistantTurns: 3,
  softTrimChars: 4_000,
  hardClearFraction: 0.5,
};

export interface PruneContext {
  contextWindow?: number;
  /**
   * Tokens the provider measured on the previous call. Accepted for callers that have it, but NOT
   * used to decide (it shrinks after a prune and would flip the decision back, breaking the cache
   * prefix every other turn); the decision uses the deterministic estimate of the full history.
   */
  lastCallTokens?: number;
  /** Tokens outside the messages (system prompt, tool specs) that share the window. Stable per session. */
  overheadTokens?: number;
}

/** Results shorter than this are never replaced by a stub (the stub would not be smaller). */
const MIN_CLEAR_CHARS = 240;

/** Argument strings of an old call are cut to this once old results are cleared. */
const CLEARED_ARG_CHARS = 600;
const MIN_CHUNK_TOKENS = 16_000;
const CHUNK_FRACTION = 0.1;
/** Nesting deeper than this in tool arguments is left alone. */
const MAX_ARG_DEPTH = 20;

function chunkFor(s: PruneSettings, window: number | undefined): number {
  if (s.chunkTokens !== undefined) return Math.max(1, s.chunkTokens);
  if (window === undefined || window <= 0) return MIN_CHUNK_TOKENS;
  // A small window must still see steps, so the floor gives way there.
  return Math.max(1, Math.floor(Math.min(Math.max(MIN_CHUNK_TOKENS, window * CHUNK_FRACTION), window / 4)));
}

/** `value` with every long string cut to head and tail; the same reference when nothing was cut. */
function trimArgs(value: unknown, max: number, depth: number): unknown {
  if (typeof value === "string") {
    if (value.length <= max) return value;
    const tail = Math.floor(max / 8);
    return `${value.slice(0, max - tail)}\n[… ${value.length - max} chars of this earlier argument are not shown here …]\n${value.slice(value.length - tail)}`;
  }
  if (typeof value !== "object" || value === null || depth >= MAX_ARG_DEPTH) return value;
  let changed = false;
  const entries = Object.entries(value).map(([k, v]) => {
    const next = trimArgs(v, max, depth + 1);
    changed ||= next !== v;
    return [k, next] as const;
  });
  if (!changed) return value;
  return Array.isArray(value) ? entries.map(([, v]) => v) : Object.fromEntries(entries);
}

function toolTextOf(message: Extract<Message, { role: "tool" }>): string {
  let out = "";
  for (const c of message.content) if (c.type === "text") out += c.text;
  return out;
}

/** Stub text for a cleared tool result. */
export function clearedStub(tool: string, bytes: number, spill: string | undefined): string {
  return `[tool result cleared: ${tool} ${bytes} bytes${spill !== undefined ? `; full output: ${spill}` : ""}]`;
}

export interface PrunePlan {
  /** The messages to send: a new array, with the original message objects wherever nothing is pruned. */
  messages: Message[];
  /** Indices of the messages that end the last two prune steps (where cache breakpoints pay off). */
  anchors: number[];
  /** Ids of the tool calls whose RESULT is trimmed or cleared in `messages`. */
  elided: Set<string>;
}

/**
 * What to send with a request. Never mutates its input; tool-call/result pairing is untouched
 * because only the content of messages changes, never which messages exist.
 */
export function planPrune(messages: readonly Message[], s: PruneSettings, ctx: PruneContext = {}): PrunePlan {
  const plan = planToolOutput(messages, s, ctx);
  return s.enabled ? { ...plan, messages: withoutOldImages(plan.messages, messages) } : plan;
}

function planToolOutput(messages: readonly Message[], s: PruneSettings, ctx: PruneContext): PrunePlan {
  const untouched = (): PrunePlan => ({ messages: messages.slice(), anchors: [], elided: new Set() });
  if (!s.enabled) return untouched();

  // Start of the protected tail: the Nth assistant message from the end.
  let protectedFrom = -1;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant" && ++seen === Math.max(1, s.protectAssistantTurns)) {
      protectedFrom = i;
      break;
    }
  }
  if (protectedFrom <= 0) return untouched();

  // Token position of every message boundary, from the ORIGINAL sizes (a prefix property).
  const chunk = chunkFor(s, ctx.contextWindow);
  const end: number[] = new Array<number>(protectedFrom);
  let tokens = 0;
  for (let i = 0; i < protectedFrom; i++) {
    tokens += estimateMessagesChars([messages[i]!]) / 4;
    end[i] = tokens;
  }
  const limit = Math.floor(tokens / chunk) * chunk; // the pruned region ends at a chunk multiple
  if (limit <= 0) return untouched();

  // Hard clear is decided on the estimated size of the whole unpruned history, so it is stable.
  let hardClear = false;
  if (ctx.contextWindow !== undefined && ctx.contextWindow > 0) {
    const total = estimateMessagesChars(messages) / 4 + (ctx.overheadTokens ?? 0);
    hardClear = total >= ctx.contextWindow * s.hardClearFraction;
  }
  const argChars = hardClear ? Math.min(CLEARED_ARG_CHARS, s.softTrimChars) : s.softTrimChars;

  // Tool names by call id, for the stub text.
  const toolNames = new Map<string, string>();
  const out = messages.slice();
  const elided = new Set<string>();
  let previousEnd = -1;
  let last = -1;
  for (let i = 0; i < protectedFrom && end[i]! <= limit; i++) {
    last = i;
    if (end[i]! <= limit - chunk) previousEnd = i;
    const m = messages[i]!;
    if (m.role === "assistant") {
      let changed = false;
      const content = m.content.map((c) => {
        if (c.type !== "tool_call") return c;
        toolNames.set(c.id, c.name);
        const args = trimArgs(c.args, argChars, 0);
        if (args === c.args) return c;
        changed = true;
        return { ...c, args };
      });
      if (changed) out[i] = { ...m, content };
      continue;
    }
    if (m.role !== "tool") continue;
    const text = toolTextOf(m);
    if (hardClear && (text.length >= MIN_CLEAR_CHARS || m.content.some((c) => c.type === "image"))) {
      const name = toolNames.get(m.toolCallId) ?? "tool";
      const stub = clearedStub(name, Buffer.byteLength(text), s.spillPath?.(m.toolCallId));
      out[i] = { ...m, content: [{ type: "text", text: stub }] };
      elided.add(m.toolCallId);
      continue;
    }
    if (m.content.some((c) => c.type === "text" && c.text.length > s.softTrimChars)) {
      out[i] = {
        ...m,
        content: m.content.map((c) => (c.type === "text" && c.text.length > s.softTrimChars ? { ...c, text: trimTextTo(c.text, s.softTrimChars) } : c)),
      };
      elided.add(m.toolCallId);
    }
  }
  return { messages: out, anchors: [...new Set([previousEnd, last])].filter((i) => i >= 0), elided };
}

/** Base64 characters of the newest images that always go out. Anthropic refuses a request over 32 MB. */
const KEEP_IMAGE_CHARS = 16 * 1024 * 1024;
/** Older ones are left out in steps of this many, so the prompt cache is only broken once per step. */
const IMAGE_STEP_CHARS = 4 * 1024 * 1024;
export const IMAGE_NOT_RESENT_TEXT = "[an earlier image is not sent again; ask for it, or read its file, if you need to see it]";

const imageChars = (m: Message): number =>
  m.role === "assistant" ? 0 : m.content.reduce((sum, c) => sum + (c.type === "image" ? c.data.length : 0), 0);

/**
 * `sent` without the oldest images once the history (`original`) holds more than `KEEP_IMAGE_CHARS` of
 * them. How much goes only grows with the history, in whole steps, and counts from the start: between two
 * steps the outgoing prefix stays the same. The images of the prompt being worked on always go out.
 */
function withoutOldImages(sent: Message[], original: readonly Message[]): Message[] {
  let total = 0;
  for (const m of original) total += imageChars(m);
  let drop = Math.floor(Math.max(0, total - KEEP_IMAGE_CHARS) / IMAGE_STEP_CHARS) * IMAGE_STEP_CHARS;
  if (drop <= 0) return sent;
  const answered = original.findLastIndex((m) => m.role === "assistant" && !m.content.some((c) => c.type === "tool_call"));
  const out = sent.slice();
  for (let i = 0; i < answered && drop > 0; i++) {
    const chars = imageChars(original[i]!);
    if (chars === 0) continue;
    drop -= chars;
    const m = out[i]!;
    if (m.role === "assistant") continue;
    const content = m.content.map((c) => (c.type === "image" ? { type: "text" as const, text: IMAGE_NOT_RESENT_TEXT } : c));
    out[i] = { ...m, content };
  }
  return out;
}

/** `planPrune`, messages only. */
export function pruneForRequest(messages: readonly Message[], s: PruneSettings, ctx: PruneContext = {}): Message[] {
  return planPrune(messages, s, ctx).messages;
}
