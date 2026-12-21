// Context compaction: when the conversation grows past a fraction of the model's window, the
// older part is replaced by a one-message summary so the session can continue instead of
// stopping. Pure data-in/data-out so replay can reproduce exactly what the agent did, from
// the `compaction/run` log entry alone (summary + keepRecent).

import type { Content, Message, Usage } from "../llm/types";

export interface CompactionSettings {
  enabled: boolean;
  /** Compact when the last call used at least this fraction of the window. Default 0.85. */
  thresholdFraction: number;
  /** Newest messages kept verbatim after the summary. Default 20. */
  keepRecent: number;
  /**
   * Token budget of the verbatim tail (estimated, chars/4). When set it replaces the message count:
   * the tail is as many of the newest messages as fit, never splitting a tool call from its result.
   * The log still records the resulting message count (`keepRecent`), so replay is unchanged.
   */
  keepRecentTokens?: number;
  /** Use the injected LLM summarizer when present (default true). False = deterministic only. */
  llmSummary?: boolean;
}

/** What an injected summarizer returns: the summary text and, when known, what the call cost and which model answered. */
export interface CompactionSummaryResult {
  summary: string;
  usage?: import("../llm/types").Usage;
  /** Model id that answered (for pricing when compaction runs on its own model or fallback). */
  model?: string;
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
  return {
    enabled: input?.enabled ?? d.enabled,
    thresholdFraction: threshold,
    keepRecent: keep,
    llmSummary: input?.llmSummary ?? true,
    ...(input?.keepRecentTokens !== undefined && Number.isFinite(input.keepRecentTokens) && input.keepRecentTokens >= 1
      ? { keepRecentTokens: Math.floor(input.keepRecentTokens) }
      : {}),
  };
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

/** What an image block counts for in size estimates (chars, ~1.5k tokens): its base64 payload is not text. */
export const IMAGE_ESTIMATE_CHARS = 6_000;

/** Rough size of a history, for "did compaction actually shrink anything". */
export function estimateMessagesChars(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) {
    try {
      if (m.content.some((c) => c.type === "image")) {
        for (const c of m.content) n += c.type === "image" ? IMAGE_ESTIMATE_CHARS : JSON.stringify(c).length;
      } else {
        n += JSON.stringify(m.content).length;
      }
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
 * Token-budget variant of `compactionSplitIndex`: walks back from the newest message while the
 * estimated tokens (chars/4) fit in `keepTokens`, then further back so a tool result stays with its
 * call. The newest message is always kept (even when it alone exceeds the budget).
 */
export function compactionSplitIndexByTokens(messages: readonly Message[], keepTokens: number): number {
  let used = 0;
  let start = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = estimateMessagesChars([messages[i]!]) / 4;
    if (start < messages.length && used + t > keepTokens) break;
    used += t;
    start = i;
  }
  while (start > 0 && messages[start]?.role === "tool") start--;
  return start;
}

/**
 * The message count a tail of `settings.keepRecentTokens` amounts to for this history (what gets
 * logged as `keepRecent`); `settings.keepRecent` when no token budget is set.
 */
export function effectiveKeepRecent(messages: readonly Message[], settings: CompactionSettings): number {
  if (settings.keepRecentTokens === undefined) return settings.keepRecent;
  return messages.length - compactionSplitIndexByTokens(messages, settings.keepRecentTokens);
}

/** Keep-recent values tried, in order, when the first cut cannot fit the window (see `executeCompaction`). */
export const KEEP_RECENT_LADDER = [20, 10, 6, 4] as const;

/** Max chars per tool-result text block in the kept tail, tried in order after the ladder alone fails. */
export const TAIL_TRIM_LADDER = [8192, 2048] as const;

/** Deterministic head+tail cut of one text: the same input and `max` always give the same output. */
export function trimTextTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const tail = Math.floor(max / 8);
  const head = max - tail;
  const cut = text.length - head - tail;
  return `${text.slice(0, head)}\n[… ${cut} chars trimmed to fit the context window …]\n${text.slice(text.length - tail)}`;
}

/** A copy of the kept tail where every tool-result text block longer than `maxChars` is cut (pure, deterministic). */
export function trimToolResults(messages: readonly Message[], maxChars: number): Message[] {
  return messages.map((m) =>
    m.role !== "tool"
      ? m
      : ({
          ...m,
          content: m.content.map((c) => (c.type === "text" ? { ...c, text: trimTextTo(c.text, maxChars) } : c)),
        } as Message),
  );
}

/**
 * Replaces everything before the kept tail with one summary user message. This is the exact
 * operation both the live agent and replay perform, so both histories stay identical.
 * `tailTrimChars` (recorded in the log when it was needed) also cuts oversized tool results in the kept tail.
 */
export function applyCompaction(
  messages: readonly Message[],
  summary: string,
  keepRecent: number,
  tailTrimChars?: number,
): Message[] {
  const start = compactionSplitIndex(messages, keepRecent);
  if (start === 0) return messages.slice();
  const tail = messages.slice(start);
  return [
    { role: "user", content: [{ type: "text", text: compactionText(summary) }] },
    ...(tailTrimChars !== undefined && tailTrimChars > 0 ? trimToolResults(tail, tailTrimChars) : tail),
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
  tailTrimChars?: number,
): CompactionResult | undefined {
  const start = compactionSplitIndex(messages, settings.keepRecent);
  if (start === 0) return undefined;
  const summary = buildCompactionSummary(messages.slice(0, start));
  const next = applyCompaction(messages, summary, settings.keepRecent, tailTrimChars);
  if (estimateMessagesChars(next) >= estimateMessagesChars(messages)) return undefined;
  return { messages: next, summary, droppedMessages: start };
}

// --- Structured (LLM) summarization: prune first, then let an injected model summarize. ----

export const PRUNE_TEXT_CHARS = 8192;
export const PRUNE_HEAD_CHARS = 4096;
export const PRUNE_TAIL_CHARS = 1024;
const SUMMARY_TRANSCRIPT_CHARS = 100_000;

function pruneText(text: string): string {
  if (text.length <= PRUNE_TEXT_CHARS) return text;
  const pruned = text.length - PRUNE_HEAD_CHARS - PRUNE_TAIL_CHARS;
  return `${text.slice(0, PRUNE_HEAD_CHARS)}\n[… ${pruned} chars pruned for summarization …]\n${text.slice(-PRUNE_TAIL_CHARS)}`;
}

/** A copy of `messages` with oversized text blocks pruned (head+tail kept) — summarizer input only. */
export function pruneMessagesForSummary(messages: readonly Message[]): Message[] {
  return messages.map((m) => ({
    ...m,
    content: m.content.map((c) => (c.type === "text" ? { ...c, text: pruneText(c.text) } : c)),
  })) as Message[];
}

export interface FileOps {
  read: string[];
  modified: string[];
}

function pathOf(args: unknown): string | undefined {
  if (typeof args !== "object" || args === null) return undefined;
  const p = (args as Record<string, unknown>).path;
  return typeof p === "string" && p !== "" ? p : undefined;
}

/** Files the conversation read or modified, from tool calls (deterministic; survives any summarizer). */
export function collectFileOps(messages: readonly Message[]): FileOps {
  const read = new Set<string>();
  const modified = new Set<string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.content) {
      if (c.type !== "tool_call") continue;
      const p = pathOf(c.args);
      if (!p) continue;
      if (c.name === "read" || c.name === "grep" || c.name === "glob" || c.name === "skill_view") read.add(p);
      else if (c.name === "write" || c.name === "edit") modified.add(p);
    }
  }
  return { read: [...read].sort(), modified: [...modified].sort() };
}

export function formatFileOps(ops: FileOps): string {
  const parts: string[] = [];
  if (ops.read.length > 0) parts.push(`Files read: ${ops.read.join(", ")}`);
  if (ops.modified.length > 0) parts.push(`Files modified: ${ops.modified.join(", ")}`);
  return parts.join("\n");
}

/** Appends the deterministic file lists to a summary (both LLM and deterministic paths). */
export function withFileOps(summary: string, messages: readonly Message[]): string {
  const ops = collectFileOps(messages);
  const readLine = ops.read.length > 0 ? `Files read: ${ops.read.join(", ")}` : "";
  const modLine = ops.modified.length > 0 ? `Files modified: ${ops.modified.join(", ")}` : "";
  const missing = [readLine, modLine].filter((l) => l !== "" && !summary.includes(l));
  return missing.length === 0 ? summary : `${summary}\n${missing.join("\n")}`;
}

const SUMMARY_LINE_CHARS = 6_000;

function summaryLineOf(message: Message): string {
  if (message.role === "user") {
    const text = textOf(message.content);
    if (text.startsWith("<compaction>")) {
      const inner = text
        .replace(/^<compaction>\n?/, "")
        .replace(/\n?<\/compaction>$/, "")
        .replace(COMPACTION_PREFIX, "")
        .trim();
      if (inner !== "") return `PREVIOUS SUMMARY:\n${inner}`;
    }
    return `USER: ${flatten(text, SUMMARY_LINE_CHARS)}`;
  }
  if (message.role === "tool") return `TOOL RESULT: ${flatten(textOf(message.content), SUMMARY_LINE_CHARS)}`;
  const calls = message.content
    .filter((c) => c.type === "tool_call")
    .map((c) => (c.type === "tool_call" ? `${c.name} ${JSON.stringify(c.args).slice(0, 200)}` : ""));
  const text = flatten(textOf(message.content), 1000);
  const tools = calls.length > 0 ? `ASSISTANT[tools: ${calls.join("; ")}]` : "ASSISTANT";
  return text !== "" ? `${tools}: ${text}` : tools;
}

export const COMPACTION_SUMMARY_TEMPLATE = `## Goal
## Constraints & preferences
## Progress (Done / In Progress / Blocked)
## Key decisions
## Next steps
## Critical context (files, commands, errors, identifiers)`;

/**
 * The prompt an injected summarizer receives: a strict template, the (pruned) transcript, and
 * the deterministic file lists. Core builds it so every wiring layer summarizes identically.
 */
export function buildStructuredCompactionPrompt(messages: readonly Message[]): string {
  const pruned = pruneMessagesForSummary(messages);
  const lines: string[] = [];
  let total = 0;
  for (let i = pruned.length - 1; i >= 0; i--) {
    const line = summaryLineOf(pruned[i]!);
    if (line === "") continue;
    if (total + line.length + 1 > SUMMARY_TRANSCRIPT_CHARS && lines.length > 0) break;
    lines.unshift(line);
    total += line.length + 1;
  }
  const ops = formatFileOps(collectFileOps(messages));
  return [
    "You are compacting the earlier part of a long coding-agent conversation. Replace it with ONE structured summary using exactly these headings (omit a heading only if truly empty):",
    COMPACTION_SUMMARY_TEMPLATE,
    "",
    "Rules: keep identifiers, file paths, commands and exact error strings verbatim; newer messages supersede older ones when they conflict (note the conflict); do not invent progress that the transcript does not show; output ONLY the summary, no preamble.",
    "",
    "Transcript (older messages may be truncated at the start):",
    lines.join("\n"),
    ...(ops !== "" ? ["", `Files involved (verify and keep):\n${ops}`] : []),
  ].join("\n");
}

export interface ExecuteCompactionParams {
  messages: readonly Message[];
  settings: CompactionSettings;
  contextWindow?: number;
  model: string;
  signal: AbortSignal;
  compactWith?: (prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>;
  costOf?: (model: string, usage: Usage) => number | undefined;
  recordUsage: (usage: Usage, cost: number | undefined) => void;
  internalError: (err: unknown) => void;
  requireFit: boolean;
}

export interface ExecuteCompactionOutcome {
  summary: string;
  messages: Message[];
  droppedMessages: number;
  via: "llm" | "deterministic";
  /** The tail length actually kept (what the log records, so replay cuts at the same place). */
  keepRecent: number;
  /** Set when oversized tool results in the kept tail were cut (recorded in the log for exact replay). */
  tailTrimChars?: number;
  usage?: Usage;
  cost?: number;
}

/**
 * Shared compaction runner used by both auto-compaction in `runLoop` and manual `Agent.compactNow`.
 *
 * With `requireFit` (auto-compaction near the window) a first cut that cannot fit is retried with a
 * shorter kept tail (`KEEP_RECENT_LADDER`), then with oversized tool results in the tail cut
 * (`TAIL_TRIM_LADDER`), before giving up. A manual compaction tries the configured cut only.
 */
export async function executeCompaction(params: ExecuteCompactionParams): Promise<ExecuteCompactionOutcome | undefined> {
  const { signal } = params;
  // A token budget becomes the equivalent message count first: everything below (and the log, and
  // replay) works on counts, so the cut is reproduced exactly.
  const settings: CompactionSettings =
    params.settings.keepRecentTokens !== undefined
      ? (() => {
          const { keepRecentTokens: _unused, ...rest } = params.settings;
          void _unused;
          return { ...rest, keepRecent: effectiveKeepRecent(params.messages, params.settings) };
        })()
      : params.settings;
  if (!params.requireFit) return attemptCompaction(params, settings, undefined);
  const keeps = [settings.keepRecent, ...KEEP_RECENT_LADDER.filter((k) => k < settings.keepRecent)];
  const trims: (number | undefined)[] = [undefined, ...TAIL_TRIM_LADDER];
  for (const trim of trims) {
    for (const keep of keeps) {
      if (signal.aborted) return undefined;
      const outcome = await attemptCompaction(params, { ...settings, keepRecent: keep }, trim);
      if (outcome) return outcome;
    }
  }
  return undefined;
}

async function attemptCompaction(
  params: ExecuteCompactionParams,
  settings: CompactionSettings,
  tailTrimChars: number | undefined,
): Promise<ExecuteCompactionOutcome | undefined> {
  const { messages, contextWindow, model, signal, compactWith, costOf, recordUsage, internalError, requireFit } = params;
  const deterministic = tryCompactMessages(messages, settings, tailTrimChars);
  if (!deterministic) return undefined;

  const originalChars = estimateMessagesChars(messages);
  const dropped = messages.slice(0, deterministic.droppedMessages);
  const detSummary = withFileOps(deterministic.summary, dropped);
  const detMessages = applyCompaction(messages, detSummary, settings.keepRecent, tailTrimChars);
  const detFits =
    (!requireFit || contextWindow === undefined || estimateMessagesChars(detMessages) / 4 < contextWindow) &&
    estimateMessagesChars(detMessages) < originalChars;

  // Size probe: skip spending an LLM call when auto-compacting and even the deterministic cut cannot fit.
  if (requireFit && !detFits) return undefined;

  const shape = {
    droppedMessages: deterministic.droppedMessages,
    keepRecent: settings.keepRecent,
    ...(tailTrimChars !== undefined ? { tailTrimChars } : {}),
  };
  let spentUsage: Usage | undefined;
  let spentCost: number | undefined;
  if (settings.llmSummary !== false && compactWith) {
    try {
      const llmResult = await compactWith(buildStructuredCompactionPrompt(dropped), signal);
      if (llmResult?.usage) {
        let cost: number | undefined;
        try {
          cost = costOf?.(llmResult.model ?? model, llmResult.usage);
        } catch (err) {
          internalError(err);
        }
        recordUsage(llmResult.usage, cost);
        spentUsage = llmResult.usage;
        spentCost = cost;
      }
      if (signal.aborted) return undefined;
      const llmSummary = llmResult?.summary?.trim();
      if (llmSummary) {
        const candidate = withFileOps(llmSummary, dropped);
        const candidateMessages = applyCompaction(messages, candidate, settings.keepRecent, tailTrimChars);
        const fits = contextWindow === undefined || estimateMessagesChars(candidateMessages) / 4 < contextWindow;
        if (fits && estimateMessagesChars(candidateMessages) < originalChars) {
          return {
            summary: candidate,
            messages: candidateMessages,
            via: "llm",
            ...shape,
            ...(spentUsage !== undefined ? { usage: spentUsage } : {}),
            ...(spentCost !== undefined ? { cost: spentCost } : {}),
          };
        }
      }
    } catch (err) {
      if (signal.aborted) return undefined;
      internalError(err);
    }
  }

  if (signal.aborted || !detFits) return undefined;
  return {
    summary: detSummary,
    messages: detMessages,
    via: "deterministic",
    ...shape,
    ...(spentUsage !== undefined ? { usage: spentUsage } : {}),
    ...(spentCost !== undefined ? { cost: spentCost } : {}),
  };
}
