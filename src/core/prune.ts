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
// Prompt-cache friendliness: the pruned region only ever grows, and it grows in steps of
// `chunkTokens` of the ORIGINAL history. Between two steps the outgoing prefix is byte-identical, so
// the provider cache is broken at most once per chunk, not on every turn. Everything below depends
// only on the messages before a position (never on later ones), which is what makes the boundary
// move forward monotonically.

import type { Message, ToolCallContent } from "../llm/types";
import { estimateMessagesChars, trimTextTo } from "./compaction";

export interface PruneSettings {
  enabled: boolean;
  /** The newest this-many assistant messages (and everything after them) are never pruned. Default 3. */
  protectAssistantTurns: number;
  /** Older tool results longer than this keep head+tail only. Default 4000 chars. */
  softTrimChars: number;
  /** Fraction of the context window at which old tool results become stubs. Default 0.5. */
  hardClearFraction: number;
  /** The pruned region only advances in multiples of this many (estimated) tokens. Default 8000. */
  chunkTokens: number;
  /** Where the full output of a tool call was saved (for the stub text); undefined = not saved. */
  spillPath?: (toolCallId: string) => string | undefined;
}

export const DEFAULT_PRUNE_SETTINGS: PruneSettings = {
  enabled: true,
  protectAssistantTurns: 3,
  softTrimChars: 4_000,
  hardClearFraction: 0.5,
  chunkTokens: 8_000,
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

const encoder = new TextEncoder();

function toolTextOf(message: Extract<Message, { role: "tool" }>): string {
  let out = "";
  for (const c of message.content) if (c.type === "text") out += c.text;
  return out;
}

/** Stub text for a cleared tool result. */
export function clearedStub(tool: string, bytes: number, spill: string | undefined): string {
  return `[tool result cleared: ${tool} ${bytes} bytes${spill !== undefined ? `; full output: ${spill}` : ""}]`;
}

/**
 * The messages to send with a request. Returns the very same array contents (new array, same message
 * objects) when nothing is pruned. Never mutates its input; tool-call/result pairing is untouched
 * because only the content of tool messages changes, never which messages exist.
 */
export function pruneForRequest(messages: readonly Message[], s: PruneSettings, ctx: PruneContext = {}): Message[] {
  if (!s.enabled) return messages.slice();

  // Start of the protected tail: the Nth assistant message from the end.
  let protectedFrom = -1;
  let seen = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant" && ++seen === Math.max(1, s.protectAssistantTurns)) {
      protectedFrom = i;
      break;
    }
  }
  if (protectedFrom <= 0) return messages.slice();

  // Token position of every message boundary, from the ORIGINAL sizes (a prefix property).
  const chunk = Math.max(1, s.chunkTokens);
  const end: number[] = new Array<number>(protectedFrom);
  let tokens = 0;
  for (let i = 0; i < protectedFrom; i++) {
    tokens += estimateMessagesChars([messages[i]!]) / 4;
    end[i] = tokens;
  }
  const limit = Math.floor(tokens / chunk) * chunk; // the pruned region ends at a chunk multiple
  if (limit <= 0) return messages.slice();

  // Hard clear is decided on the estimated size of the whole unpruned history, so it is stable.
  let hardClear = false;
  if (ctx.contextWindow !== undefined && ctx.contextWindow > 0) {
    const total = estimateMessagesChars(messages) / 4 + (ctx.overheadTokens ?? 0);
    hardClear = total >= ctx.contextWindow * s.hardClearFraction;
  }

  // Tool names by call id, for the stub text.
  const toolNames = new Map<string, string>();
  for (let i = 0; i < protectedFrom; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant") continue;
    for (const c of m.content) if (c.type === "tool_call") toolNames.set((c as ToolCallContent).id, (c as ToolCallContent).name);
  }

  const out = messages.slice();
  for (let i = 0; i < protectedFrom && end[i]! <= limit; i++) {
    const m = messages[i]!;
    if (m.role !== "tool") continue;
    const text = toolTextOf(m);
    if (hardClear && (text.length >= MIN_CLEAR_CHARS || m.content.some((c) => c.type === "image"))) {
      const name = toolNames.get(m.toolCallId) ?? "tool";
      const stub = clearedStub(name, encoder.encode(text).length, s.spillPath?.(m.toolCallId));
      out[i] = { ...m, content: [{ type: "text", text: stub }] };
      continue;
    }
    if (m.content.some((c) => c.type === "text" && c.text.length > s.softTrimChars)) {
      out[i] = {
        ...m,
        content: m.content.map((c) => (c.type === "text" && c.text.length > s.softTrimChars ? { ...c, text: trimTextTo(c.text, s.softTrimChars) } : c)),
      };
    }
  }
  return out;
}
