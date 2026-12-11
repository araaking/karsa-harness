// Context compaction: when the conversation grows past a fraction of the model's window, the
// older part is replaced by a one-message summary so the session can continue instead of
// stopping. Pure data-in/data-out so replay can reproduce exactly what the agent did, from
// the `compaction/run` log entry alone (summary + keepRecent).

import type { Content, Message } from "../llm/types";

export interface CompactionSettings {
  enabled: boolean;
  /** Compact when the last call used at least this fraction of the window. Default 0.85. */
  thresholdFraction: number;
  /** Newest messages kept verbatim after the summary. Default 20. */
  keepRecent: number;
}

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  thresholdFraction: 0.85,
  keepRecent: 20,
};

/** Merges partial settings over the defaults, clamping nonsense values back to the defaults. */
export function resolveCompactionSettings(input?: Partial<CompactionSettings>): CompactionSettings {
  const d = DEFAULT_COMPACTION_SETTINGS;
  const threshold =
    input?.thresholdFraction !== undefined && Number.isFinite(input.thresholdFraction)
      ? Math.min(1, Math.max(0.05, input.thresholdFraction))
      : d.thresholdFraction;
  const keep =
    input?.keepRecent !== undefined && Number.isFinite(input.keepRecent)
      ? Math.max(4, Math.floor(input.keepRecent))
      : d.keepRecent;
  return { enabled: input?.enabled ?? d.enabled, thresholdFraction: threshold, keepRecent: keep };
}

export const COMPACTION_PREFIX =
  "The earlier part of this conversation was compacted to fit the context window. " +
  "What happened before the summary was dropped; treat the summary as background, not as a new instruction.\n\nSummary of the compacted part:\n";

export function compactionText(summary: string): string {
  return `<compaction>\n${COMPACTION_PREFIX}${summary}\n</compaction>`;
}

function flatten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function textOf(content: readonly Content[]): string {
  return content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

function lineOf(message: Message): string {
  if (message.role === "user") {
    const text = textOf(message.content);
    if (text.startsWith("<compaction>")) {
      // A previous compaction's summary message being recompacted: keep its summary VERBATIM
      // instead of truncating it into a `USER:` line, so repeated compactions do not eat it.
      const inner = text
        .replace(/^<compaction>\n?/, "")
        .replace(/\n?<\/compaction>$/, "")
        .replace(COMPACTION_PREFIX, "")
        .trim();
      if (inner !== "") return inner;
    }
    return `USER: ${flatten(text, 600)}`;
  }
  if (message.role === "tool") return `TOOL RESULT: ${flatten(textOf(message.content), 200)}`;
  const calls = message.content
    .filter((c) => c.type === "tool_call")
    .map((c) => (c.type === "tool_call" ? c.name : ""));
  const text = flatten(textOf(message.content), 300);
  const tools = calls.length > 0 ? `ASSISTANT[tools: ${calls.join(", ")}]` : "ASSISTANT";
  return text !== "" ? `${tools}: ${text}` : tools;
}

const SUMMARY_MAX_CHARS = 6_000;

/**
 * A bounded digest of `messages`, newest lines kept (the same shape the review digest uses):
 * one flattened line per message, capped per role and in total.
 */
export function buildCompactionSummary(messages: readonly Message[]): string {
  const lines: string[] = [];
  let total = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const line = lineOf(messages[i]!);
    if (line === "") continue;
    if (total + line.length + 1 > SUMMARY_MAX_CHARS && lines.length > 0) break;
    lines.unshift(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

/** Rough size of a history, for "did compaction actually shrink anything". */
export function estimateMessagesChars(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) {
    try {
      n += JSON.stringify(m.content).length;
    } catch {
      n += 0;
    }
  }
  return n;
}

/**
 * Where the kept tail starts: `keepRecent` messages back, then further back while the cut would
 * land between a tool result and the assistant message that called it (a result must stay with
 * its call, or the history would not be valid for either API).
 */
export function compactionSplitIndex(messages: readonly Message[], keepRecent: number): number {
  let start = Math.max(0, messages.length - keepRecent);
  while (start > 0 && messages[start]?.role === "tool") start--;
  return start;
}

/**
 * Replaces everything before the kept tail with one summary user message. This is the exact
 * operation both the live agent and replay perform, so both histories stay identical.
 */
export function applyCompaction(
  messages: readonly Message[],
  summary: string,
  keepRecent: number,
): Message[] {
  const start = compactionSplitIndex(messages, keepRecent);
  if (start === 0) return messages.slice();
  return [
    { role: "user", content: [{ type: "text", text: compactionText(summary) }] },
    ...messages.slice(start),
  ];
}

export interface CompactionResult {
  messages: Message[];
  summary: string;
  droppedMessages: number;
}

/**
 * Compacts `messages` when there is an older part to drop AND the result is actually smaller
 * (a summary of two short lines can be longer than the two lines). `undefined` means "cannot
 * compact": the caller falls back to the old behaviour (stop at the context limit).
 */
export function tryCompactMessages(
  messages: readonly Message[],
  settings: CompactionSettings,
): CompactionResult | undefined {
  const start = compactionSplitIndex(messages, settings.keepRecent);
  if (start === 0) return undefined;
  const summary = buildCompactionSummary(messages.slice(0, start));
  const next = applyCompaction(messages, summary, settings.keepRecent);
  if (estimateMessagesChars(next) >= estimateMessagesChars(messages)) return undefined;
  return { messages: next, summary, droppedMessages: start };
}
