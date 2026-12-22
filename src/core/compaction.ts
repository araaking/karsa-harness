// Context compaction: when the conversation grows past a fraction of the model's window, the
// older part is replaced by a one-message summary so the session can continue instead of
// stopping. Pure data-in/data-out so replay can reproduce exactly what the agent did, from
// the `compaction/run` log entry alone (summary, keepRecent, and the session context re-attached).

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

/** Keeps the start and the end of `text`, with a visible marker for what was left out. */
function cutMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil(max / 2);
  return `${text.slice(0, head)}\n[… ${text.length - max} chars cut …]\n${text.slice(text.length - (max - head))}`;
}

/** The summary inside an earlier compaction's message, or `undefined` for any other message. */
function previousSummaryOf(message: Message): string | undefined {
  if (message.role !== "user") return undefined;
  // The re-attached session context comes first; the summary is always the last part.
  const last = message.content.at(-1);
  if (last?.type !== "text" || !last.text.startsWith("<compaction>")) return undefined;
  const text = last.text;
  const inner = text
    .replace(/^<compaction>\n?/, "")
    .replace(/\n?<\/compaction>$/, "")
    .replace(COMPACTION_PREFIX, "")
    .trim();
  return inner === "" ? undefined : inner;
}

/** Whether a history is only a summary, with no session context yet: what a handed-off session starts from. */
export function isBareSummary(messages: readonly Message[]): boolean {
  const only = messages.length === 1 ? messages[0]! : undefined;
  return only?.content.length === 1 && previousSummaryOf(only) !== undefined;
}

const OPENING_TAG_RE = /^<([A-Za-z][\w-]*)/;

/**
 * `messages` without the blocks of the kinds (by opening tag) that `context` is about to attach again,
 * so a summary does not carry a second, cut copy of them. A message's last part is never removed.
 */
function withoutContext(messages: readonly Message[], context: readonly string[]): readonly Message[] {
  const tags = new Set(context.map((block) => OPENING_TAG_RE.exec(block)?.[1]));
  tags.delete(undefined);
  if (tags.size === 0) return messages;
  return messages.map((m) =>
    m.role !== "user"
      ? m
      : {
          ...m,
          content: m.content.filter(
            (c, i) => i === m.content.length - 1 || c.type !== "text" || !tags.has(OPENING_TAG_RE.exec(c.text)?.[1]),
          ),
        },
  );
}

/**
 * One transcript for a summary. The previous summary and the first real user message (the goal) come
 * first, each under its own cap, so they are never the part that falls out; the rest of `maxChars`
 * is filled with the newest messages.
 */
function transcript(
  messages: readonly Message[],
  opts: { maxChars: number; previousChars: number; goalChars: number; previousLabel: string; line: (m: Message) => string },
): string {
  const head: string[] = [];
  const pinned = new Set<number>();
  const previousAt = messages.findIndex((m) => previousSummaryOf(m) !== undefined);
  if (previousAt >= 0) {
    pinned.add(previousAt);
    head.push(`${opts.previousLabel}${cutMiddle(previousSummaryOf(messages[previousAt]!)!, opts.previousChars)}`);
  }
  const goalAt = messages.findIndex((m, i) => i !== previousAt && m.role === "user");
  if (goalAt >= 0) {
    pinned.add(goalAt);
    // The user's own words come after the injected context blocks, so a long message is cut in the middle.
    head.push(`USER: ${cutMiddle(textOf(messages[goalAt]!.content).replace(/\s+/g, " ").trim(), opts.goalChars)}`);
  }
  const lines: string[] = [];
  let total = head.reduce((n, l) => n + l.length + 1, 0);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (pinned.has(i)) continue;
    const line = opts.line(messages[i]!);
    if (line === "") continue;
    if (total + line.length + 1 > opts.maxChars && lines.length > 0) break;
    lines.unshift(line);
    total += line.length + 1;
  }
  return [...head, ...lines].join("\n");
}

function lineOf(message: Message): string {
  if (message.role === "user") return `USER: ${flatten(textOf(message.content), 600)}`;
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
 * A bounded digest of `messages` (the same shape the review digest uses): the previous summary and
 * the goal, then one flattened line per newest message, capped per role and in total.
 */
export function buildCompactionSummary(messages: readonly Message[]): string {
  return transcript(messages, {
    maxChars: SUMMARY_MAX_CHARS,
    previousChars: SUMMARY_MAX_CHARS / 2,
    goalChars: 1_000,
    previousLabel: "",
    line: lineOf,
  });
}

/** What an image block counts for in size estimates (chars, ~1.5k tokens): its base64 payload is not text. */
export const IMAGE_ESTIMATE_CHARS = 6_000;

// Messages are never changed once they are in a history (every rewrite makes new objects).
const messageChars = new WeakMap<Message, number>();

function charsOf(m: Message): number {
  const known = messageChars.get(m);
  if (known !== undefined) return known;
  let n = 0;
  try {
    if (m.content.some((c) => c.type === "image")) {
      for (const c of m.content) n += c.type === "image" ? IMAGE_ESTIMATE_CHARS : JSON.stringify(c).length;
    } else {
      n = JSON.stringify(m.content).length;
    }
  } catch {
    n = 0;
  }
  messageChars.set(m, n);
  return n;
}

/** Rough size of a history, for "did compaction actually shrink anything". */
export function estimateMessagesChars(messages: readonly Message[]): number {
  let n = 0;
  for (const m of messages) n += charsOf(m);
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
 * `context` (the session-scoped blocks, recorded in the log too) goes before the summary in that
 * message, except a block the kept tail still carries.
 */
export function applyCompaction(
  messages: readonly Message[],
  summary: string,
  keepRecent: number,
  tailTrimChars?: number,
  context: readonly string[] = [],
): Message[] {
  const start = compactionSplitIndex(messages, keepRecent);
  if (start === 0) return messages.slice();
  const tail = messages.slice(start);
  const carried = new Set(
    tail.flatMap((m) => (m.role === "user" ? m.content.map((c) => (c.type === "text" ? c.text : "")) : [])),
  );
  const parts = [...context.filter((block) => !carried.has(block)), compactionText(summary)];
  return [
    { role: "user", content: parts.map((text) => ({ type: "text" as const, text })) },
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
  context: readonly string[] = [],
): CompactionResult | undefined {
  const start = compactionSplitIndex(messages, settings.keepRecent);
  if (start === 0) return undefined;
  const summary = buildCompactionSummary(withoutContext(messages.slice(0, start), context));
  const next = applyCompaction(messages, summary, settings.keepRecent, tailTrimChars, context);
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
/** Tool output is cut harder than what the user or the model said, so more turns fit. */
const SUMMARY_TOOL_CHARS = 1_500;
const SUMMARY_PREVIOUS_CHARS = 20_000;
const FOCUS_CHARS = 1_000;

function summaryLineOf(message: Message): string {
  if (message.role === "user") return `USER: ${flatten(textOf(message.content), SUMMARY_LINE_CHARS)}`;
  if (message.role === "tool") {
    // Head and tail: the error that matters is usually at the end of the output.
    return `TOOL RESULT: ${cutMiddle(textOf(message.content).replace(/\s+/g, " ").trim(), SUMMARY_TOOL_CHARS)}`;
  }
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
export function buildStructuredCompactionPrompt(messages: readonly Message[], focus?: string): string {
  // The pinned head is cut to its own caps, so it is read from the unpruned messages.
  const pruned = pruneMessagesForSummary(messages).map((m, i) =>
    messages[i]!.role === "user" ? messages[i]! : m,
  );
  const lines = transcript(pruned, {
    maxChars: SUMMARY_TRANSCRIPT_CHARS,
    previousChars: SUMMARY_PREVIOUS_CHARS,
    goalChars: SUMMARY_LINE_CHARS,
    previousLabel: "PREVIOUS SUMMARY:\n",
    line: summaryLineOf,
  });
  const ops = formatFileOps(collectFileOps(messages));
  return [
    "You are compacting the earlier part of a long coding-agent conversation. Replace it with ONE structured summary using exactly these headings (omit a heading only if truly empty):",
    COMPACTION_SUMMARY_TEMPLATE,
    "",
    "Rules: keep identifiers, file paths, commands and exact error strings verbatim; newer messages supersede older ones when they conflict (note the conflict); do not invent progress that the transcript does not show; output ONLY the summary, no preamble.",
    "",
    ...(focus ? [`The user asked you to keep this in particular: ${cutMiddle(focus, FOCUS_CHARS)}`, ""] : []),
    "Transcript (the previous summary and the first request come first; other older messages may be missing):",
    lines,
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
  /** What the user asked to keep (manual compaction). */
  focus?: string;
  /** The session-scoped context blocks, attached again in front of the summary. */
  context?: readonly string[];
  /** Tokens besides the messages that share the window: system prompt, tool specs, room for the answer. */
  overheadTokens?: number;
  /** Size in chars of a history as it will be sent (after request pruning). Default `estimateMessagesChars`. */
  measure?: (messages: readonly Message[]) => number;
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
  /** The session context that was attached (recorded in the log for exact replay). */
  context?: string[];
  usage?: Usage;
  cost?: number;
}

/** An automatic compaction aims below this fraction of the window, everything included. */
export const COMPACTION_TARGET_FRACTION = 0.6;

/**
 * Shared compaction runner used by both auto-compaction in `runLoop` and manual `Agent.compactNow`.
 *
 * With `requireFit` (auto-compaction near the window) the kept tail is shortened (`KEEP_RECENT_LADDER`),
 * then oversized tool results in it are cut (`TAIL_TRIM_LADDER`), until the request is under
 * `COMPACTION_TARGET_FRACTION` of the window; when no rung gets there the smallest that fits is taken.
 * A manual compaction tries the configured cut only.
 */
export async function executeCompaction(params: ExecuteCompactionParams): Promise<ExecuteCompactionOutcome | undefined> {
  const outcome = await compactHistory(params);
  if (outcome || !params.requireFit || !params.context?.length || params.signal.aborted) return outcome;
  // A tiny window, or instructions bigger than what there is to drop: going on without them beats
  // stopping the session at the context limit.
  const bare = await compactHistory({ ...params, context: [] });
  if (bare) params.internalError(new Error("The session context did not fit after compacting and was left out."));
  return bare;
}

async function compactHistory(params: ExecuteCompactionParams): Promise<ExecuteCompactionOutcome | undefined> {
  const { signal, messages, contextWindow } = params;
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

  const measure = params.measure ?? estimateMessagesChars;
  const window = contextWindow ?? Number.POSITIVE_INFINITY;
  const target = window * COMPACTION_TARGET_FRACTION - (params.overheadTokens ?? 0);
  const keeps = [settings.keepRecent, ...KEEP_RECENT_LADDER.filter((k) => k < settings.keepRecent)];
  let best: { keep: number; trim: number | undefined; tokens: number } | undefined;
  for (const trim of [undefined, ...TAIL_TRIM_LADDER]) {
    for (const keep of keeps) {
      if (signal.aborted) return undefined;
      const cut = tryCompactMessages(messages, { ...settings, keepRecent: keep }, trim, params.context);
      if (!cut) continue;
      const tokens = measure(cut.messages) / 4;
      if (tokens >= window) continue;
      if (tokens < target) return attemptCompaction(params, { ...settings, keepRecent: keep }, trim);
      if (best === undefined || tokens < best.tokens) best = { keep, trim, tokens };
    }
  }
  return best && attemptCompaction(params, { ...settings, keepRecent: best.keep }, best.trim);
}

async function attemptCompaction(
  params: ExecuteCompactionParams,
  settings: CompactionSettings,
  tailTrimChars: number | undefined,
): Promise<ExecuteCompactionOutcome | undefined> {
  const { messages, contextWindow, model, signal, compactWith, costOf, recordUsage, internalError, requireFit, focus } = params;
  const context = params.context ?? [];
  const measure = params.measure ?? estimateMessagesChars;
  const deterministic = tryCompactMessages(messages, settings, tailTrimChars, context);
  if (!deterministic) return undefined;

  const originalChars = estimateMessagesChars(messages);
  const dropped = messages.slice(0, deterministic.droppedMessages);
  const kept = focus ? `Keep (asked by the user): ${cutMiddle(focus, FOCUS_CHARS)}\n` : "";
  const detSummary = withFileOps(`${kept}${deterministic.summary}`, dropped);
  const detMessages = applyCompaction(messages, detSummary, settings.keepRecent, tailTrimChars, context);
  const detFits =
    (!requireFit || contextWindow === undefined || measure(detMessages) / 4 < contextWindow) &&
    estimateMessagesChars(detMessages) < originalChars;

  // Size probe: skip spending an LLM call when auto-compacting and even the deterministic cut cannot fit.
  if (requireFit && !detFits) return undefined;

  const shape = {
    droppedMessages: deterministic.droppedMessages,
    keepRecent: settings.keepRecent,
    ...(tailTrimChars !== undefined ? { tailTrimChars } : {}),
    ...(context.length > 0 ? { context: [...context] } : {}),
  };
  let spentUsage: Usage | undefined;
  let spentCost: number | undefined;
  if (settings.llmSummary !== false && compactWith) {
    try {
      const llmResult = await compactWith(buildStructuredCompactionPrompt(withoutContext(dropped, context), focus), signal);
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
        const candidateMessages = applyCompaction(messages, candidate, settings.keepRecent, tailTrimChars, context);
        const fits = contextWindow === undefined || measure(candidateMessages) / 4 < contextWindow;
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
