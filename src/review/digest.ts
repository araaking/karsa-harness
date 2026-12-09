// The history a review agent starts from: the recent tail of the main conversation verbatim (with
// long tool results shortened), and everything older collapsed into one short summary. Bounded in
// size however long the conversation is. Pattern: hermes-agent `_digest_history`.

import type { Content, Message } from "../llm/types";
import { repairMessages } from "../core";

/** How many recent messages the review sees verbatim. */
export const DIGEST_TAIL = 24;
/** A tool result in the kept tail is cut to this many characters per text part. */
export const MAX_RESULT_CHARS = 2000;
/** Total size of the summary of the older turns (the most recent lines are kept). */
export const MAX_SUMMARY_CHARS = 6000;

const USER_CHARS = 300;
const ASSISTANT_CHARS = 200;

const HEADER =
  "[Earlier conversation, summarised: older turns are shortened to bound the size of this review. The recent messages follow in full.]";

function flat(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}...` : t;
}

function textParts(content: readonly Content[]): string[] {
  return content.filter((c): c is Extract<Content, { type: "text" }> => c.type === "text").map((c) => c.text);
}

/** One line per user message, one or two per assistant message; tool results are left out. */
function summaryLines(older: readonly Message[]): string[] {
  const lines: string[] = [];
  for (const m of older) {
    if (m.role === "user") {
      // The user's own text is the last part; the parts before it are injected context blocks.
      const parts = textParts(m.content);
      const text = parts[parts.length - 1] ?? "";
      if (text.trim() !== "") lines.push(`USER: ${flat(text, USER_CHARS)}`);
    } else if (m.role === "assistant") {
      const names = m.content.flatMap((c) => (c.type === "tool_call" ? [c.name] : []));
      if (names.length > 0) lines.push(`ASSISTANT[tools: ${names.join(", ")}]`);
      const text = textParts(m.content).join(" ");
      if (text.trim() !== "") lines.push(`ASSISTANT: ${flat(text, ASSISTANT_CHARS)}`);
    }
  }
  return lines;
}

/** The summary text, at most `maxChars` long, keeping the most recent lines. */
function summaryText(older: readonly Message[], maxChars: number): string {
  const lines = summaryLines(older);
  let used = HEADER.length;
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const cost = lines[i]!.length + 1;
    if (used + cost > maxChars) break;
    kept.unshift(lines[i]!);
    used += cost;
  }
  const dropped = lines.length - kept.length;
  const note = dropped > 0 ? [`(${dropped} earlier line${dropped === 1 ? "" : "s"} left out)`] : [];
  return [HEADER, ...note, ...kept].join("\n");
}

/** A copy of the message whose tool-result text is cut; the original is never changed. */
function capResult(m: Message, maxChars: number): Message {
  if (m.role !== "tool") return m;
  let changed = false;
  const content = m.content.map((c): Content => {
    if (c.type !== "text" || c.text.length <= maxChars) return c;
    changed = true;
    return { ...c, text: `${c.text.slice(0, maxChars)}\n[... ${c.text.length - maxChars} chars cut for the review]` };
  });
  return changed ? { ...m, content } : m;
}

export interface DigestOptions {
  tail?: number;
  maxResultChars?: number;
  maxSummaryChars?: number;
}

/**
 * The last `tail` messages verbatim, moved back only while they would start on a tool result (so
 * the run starts at the assistant message that made the calls), with each tool result cut to
 * `maxResultChars`. Everything older becomes one summary: an extra text part of the first kept
 * message when that is a user message, otherwise a user message of its own placed first. So the
 * history starts with a user message and never has two user messages in a row. The result goes
 * through the same repair as a replayed log. The input is never modified.
 */
export function digestHistory(messages: readonly Message[], options: DigestOptions | number = {}): Message[] {
  const o: DigestOptions = typeof options === "number" ? { tail: options } : options;
  const tail = Math.max(1, o.tail ?? DIGEST_TAIL);
  let start = Math.max(0, messages.length - tail);
  while (start > 0 && messages[start]?.role === "tool") start--;

  const kept = messages.slice(start).map((m) => capResult(m, o.maxResultChars ?? MAX_RESULT_CHARS));
  const older = messages.slice(0, start);
  if (older.length > 0) {
    const text = summaryText(older, o.maxSummaryChars ?? MAX_SUMMARY_CHARS);
    const first = kept[0];
    if (first?.role === "user") {
      kept[0] = { ...first, content: [{ type: "text", text }, ...first.content] };
    } else {
      kept.unshift({ role: "user", content: [{ type: "text", text }] });
    }
  }
  return repairMessages(kept).messages;
}
