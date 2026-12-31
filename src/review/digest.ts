// The history a review agent starts from: the recent tail of the main conversation verbatim (with
// long tool results shortened), and everything older collapsed into one short summary. Bounded in
// size however long the conversation is. Pattern: hermes-agent `_digest_history`.

import type { Content, Message } from "../llm/types";
import { repairMessages } from "../core";

/** How many recent messages the review sees verbatim. */
export const DIGEST_TAIL = 24;
/** A tool result in the kept tail is cut to this many characters per text part. */
export const MAX_RESULT_CHARS = 2000;
/** A tool call's arguments in the kept tail are cut to this many characters (per string; as a whole JSON, see `capArgs`). */
export const MAX_ARGS_CHARS = 2000;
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

function capStrings(v: unknown, max: number, depth = 0): unknown {
  if (typeof v === "string") return v.length > max ? `${v.slice(0, max)}[... ${v.length - max} chars cut for the review]` : v;
  if (depth > 8 || typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => capStrings(x, max, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) out[k] = capStrings(x, max, depth + 1);
  return out;
}

/** Tool-call arguments with every string cut and, if the JSON is still large, replaced by a short excerpt. */
function capArgs(args: unknown, max: number): unknown {
  let json: string;
  try {
    json = JSON.stringify(args) ?? "";
  } catch {
    return {};
  }
  if (json.length <= max) return args;
  const capped = capStrings(args, max);
  let cappedJson = "";
  try {
    cappedJson = JSON.stringify(capped) ?? "";
  } catch {
    cappedJson = "";
  }
  if (cappedJson !== "" && cappedJson.length <= max * 2) return capped;
  return { _truncated_for_review: `${json.slice(0, max)}[... ${json.length - max} chars cut]` };
}

/** The tags around a tool result in the digest; `fence` is unknown to whatever produced the result. */
export function fenceTag(fence: string): string {
  return `tool-output-${fence}`;
}

function fenced(text: string, fence: string): string {
  return `<${fenceTag(fence)}>\n${text.replaceAll(fence, "")}\n</${fenceTag(fence)}>`;
}

/**
 * A copy of the message bounded for the review: tool-result text cut, tool-call arguments cut,
 * images replaced by `[image]` (the review model may be text-only and a base64 image can be
 * megabytes), thinking and provider-opaque blocks dropped. The original is never changed.
 */
function capMessage(m: Message, maxResultChars: number, maxArgsChars: number, fence: string | undefined, omitted: ReadonlySet<string>): Message {
  if (m.role === "tool" && omitted.has(m.toolCallId)) return { ...m, content: [{ type: "text", text: OMITTED_RESULT }] };
  let changed = false;
  const content: Content[] = [];
  for (const c of m.content) {
    if (c.type === "image") {
      changed = true;
      content.push({ type: "text", text: "[image]" });
    } else if (c.type === "thinking" || c.type === "opaque") {
      changed = true;
    } else if (c.type === "tool_call") {
      const args = capArgs(c.args, maxArgsChars);
      if (args !== c.args) {
        changed = true;
        content.push({ ...c, args });
      } else content.push(c);
    } else if (m.role === "tool" && c.type === "text" && (fence !== undefined || c.text.length > maxResultChars)) {
      changed = true;
      const cut = c.text.length - maxResultChars;
      const text = cut > 0 ? `${c.text.slice(0, maxResultChars)}\n[... ${cut} chars cut for the review]` : c.text;
      content.push({ ...c, text: fence === undefined ? text : fenced(text, fence) });
    } else content.push(c);
  }
  if (!changed) return m;
  if (content.length === 0) content.push({ type: "text", text: "(no text)" });
  return { ...m, content } as Message;
}

/** What stands for a result that `DigestOptions.omitResult` leaves out. */
export const OMITTED_RESULT = "[not shown to the review: text from the web or an MCP server]";

export interface DigestOptions {
  tail?: number;
  maxResultChars?: number;
  /** Cut for tool-call arguments in the kept tail (default {@link MAX_ARGS_CHARS}). */
  maxArgsChars?: number;
  maxSummaryChars?: number;
  /** Calls whose result the review must not see: it could tell the review what to save. */
  omitResult?: ((tool: string, args: unknown) => boolean) | undefined;
  /** Wraps every kept tool result in tags carrying this id (see {@link fenceTag}). */
  fence?: string;
}

/**
 * The last `tail` messages verbatim, moved back only while they would start on a tool result (so
 * the run starts at the assistant message that made the calls), with each tool result cut to
 * `maxResultChars`, tool-call arguments cut, images replaced by `[image]` and thinking dropped. Everything older becomes one summary: an extra text part of the first kept
 * message when that is a user message, otherwise a user message of its own placed first. So the
 * history starts with a user message and never has two user messages in a row. The result goes
 * through the same repair as a replayed log. The input is never modified.
 */
export function digestHistory(messages: readonly Message[], options: DigestOptions | number = {}): Message[] {
  const o: DigestOptions = typeof options === "number" ? { tail: options } : options;
  const tail = Math.max(1, o.tail ?? DIGEST_TAIL);
  let start = Math.max(0, messages.length - tail);
  while (start > 0 && messages[start]?.role === "tool") start--;

  const omitted = new Set<string>();
  if (o.omitResult) {
    for (const m of messages.slice(start)) {
      if (m.role !== "assistant") continue;
      for (const c of m.content) if (c.type === "tool_call" && o.omitResult(c.name, c.args)) omitted.add(c.id);
    }
  }
  const kept = messages
    .slice(start)
    .map((m) => capMessage(m, o.maxResultChars ?? MAX_RESULT_CHARS, o.maxArgsChars ?? MAX_ARGS_CHARS, o.fence, omitted));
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
