// Turns the AgentEvent stream into text for a terminal. Pure apart from the streams it is given.
// Default output is plain text (for pipes and logs); `pretty: true` enables inline Markdown,
// a waiting spinner, compact single-line tool rows, colored diffs, and a concise footer.

import { contextTokens, type AgentEvent, type StopReason, type ToolResult } from "../../core";
import type { Usage } from "../../llm";
import { createTerminalStreamCleaner, stripTerminalControls, stripTerminalControlsMultiline } from "../../shared/terminal-text";
import type { OutStream } from "../deps";
import { createMarkdownStream, type MarkdownStream } from "./markdown";
import { DEFAULT_COLUMNS, truncateVisible, visibleLength, type TtyOutStream } from "./tui";

export interface RenderUsageSnapshot {
  calls: number;
  lastContext?: number;
  contextWindow?: number;
  cost?: number;
  cacheHitPct?: number;
}

export interface RenderOptions {
  /** Where assistant text is streamed. Leave out to not stream it (the caller prints the final text). */
  text?: OutStream;
  /** Tool lines, the status line and notices. */
  info: OutStream;
  /** Colour only when the output is a TTY (the caller decides; pass `false` for pipes). */
  color: boolean;
  /** Rich interactive layout (spinner, markdown, compact tool rows, diffs). Default false. */
  pretty?: boolean;
  /** One-line summary of a tool call, for example "Run: git status". */
  describe: (toolName: string, args: unknown) => string | undefined;
  /** Cost of one model call; `undefined` means unknown. */
  costOf: (usage: Usage) => number | undefined;
  contextWindow?: number;
  /** Model calls one prompt may take; a function when a mode switch can change it. */
  maxTurns: number | (() => number);
  maxCostUsd?: number;
  /** Shown at the end of the status line, for example "<provider>: acme / karsa". */
  memoryLabel?: string;
  /**
   * An external engine does the work: its label, and its own running cost estimate (shown as "est.",
   * instead of Karsa's prices).
   */
  engine?: { label: string; totalCostUsd: () => number | undefined };
  /** What the user is typing on the spinner's row, cut to `width` columns; the spinner keeps it visible. */
  typing?: (width: number) => string;
  /** Stream the model's thinking (dimmed, on the info stream) as it arrives. Default false. */
  showThinking?: boolean;
  /** Called after each turn ends so the composer can display live context % / cost. */
  onUsageUpdate?: (snapshot: RenderUsageSnapshot) => void;
  now: () => number;
  /** Writes pieces of the answer and of the thinking at most once per this many ms. Unset: one write each. */
  frameMs?: number;
  /** The clock of `frameMs`; not `now`, so that pacing never changes a duration shown. */
  frameClock?: FrameClock;
}

export interface FrameClock {
  now(): number;
  /** Runs `fn` once after `ms`. Returns the cancel function. */
  after(ms: number, fn: () => void): () => void;
}

export interface Renderer {
  listener: (event: AgentEvent) => void;
  /** Starts a new line if assistant text (or a spinner/tool row) is still open on the current one. */
  breakLine(): void;
  /** Writes what `frameMs` still holds. Anything else that writes to the terminal calls it first. */
  flush(): void;
  /** Stops any active spinner timer (safe to call multiple times). */
  dispose?(): void;
}

const fmt = (n: number): string => n.toLocaleString("en-US");
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const MAX_DIFF_LINES = 18;
/** Held text beyond this is written without waiting for the frame. */
const MAX_HELD_CHARS = 16 * 1024;

const realFrameClock: FrameClock = {
  now: () => performance.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, ms);
    (timer as { unref?: () => void }).unref?.();
    return () => clearTimeout(timer);
  },
};

function fmtCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

/**
 * Why a bash call failed, in a few words: the exit code, a timeout or an interruption. Uses the tool's
 * `details`, else the `[exit RC, Ns]` status line it appends. `undefined` when the result has neither
 * (a call that never ran, e.g. bad arguments), so the caller shows the first output line instead.
 */
function bashFailure(result: ToolResult): string | undefined {
  const text = textOfResult(result.content);
  const details = typeof result.details === "object" && result.details !== null ? (result.details as Record<string, unknown>) : {};
  const killed = /\[killed after (\d+)s timeout\]\s*$/.exec(text);
  if (details.timedOut === true || killed) return killed ? `timed out after ${killed[1]}s` : "timed out";
  if (/\[interrupted\]\s*$/.test(text)) return "interrupted";
  if (typeof details.exitCode === "number") return `exit ${details.exitCode}`;
  const m = /\[exit (\d+|\?), [\d.]+s\]\s*$/.exec(text);
  if (m) return m[1] === "?" ? "exited without a status" : `exit ${m[1]}`;
  return undefined;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

/** Foreign text on one line: nothing in it can move the cursor or start another line. */
const oneLine = (text: string): string => stripTerminalControls(text.replace(/[\r\n\t]+/g, " "));

function textOfResult(content: readonly { type: string; text?: string }[]): string {
  return content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("\n");
}

function firstLine(text: string, max = 160): string {
  const line = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  const t = oneLine(line).trim();
  return t.length > max ? `${t.slice(0, max - 3)}...` : t;
}

interface DiffChunk {
  oldText?: string;
  newText?: string;
  truncated?: boolean;
}

function extractDiffs(details: unknown): DiffChunk[] {
  if (typeof details !== "object" || details === null) return [];
  const d = details as { diff?: unknown; diffs?: unknown };
  const raw = Array.isArray(d.diffs) ? d.diffs : d.diff !== undefined ? [d.diff] : [];
  const out: DiffChunk[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.newText === "string" || typeof rec.oldText === "string") {
      out.push({
        ...(typeof rec.oldText === "string" ? { oldText: rec.oldText } : {}),
        ...(typeof rec.newText === "string" ? { newText: rec.newText } : {}),
        ...(rec.truncated === true ? { truncated: true } : {}),
      });
    }
  }
  return out;
}

/** One plain sentence for every stop reason except a normal end; `undefined` for `end_turn`. */
export function explainStop(
  reason: StopReason,
  info: { detail?: string; error?: string; maxTurns: number; maxCostUsd?: number },
): string | undefined {
  switch (reason) {
    case "end_turn":
      return undefined;
    case "max_turn_requests":
      if (info.detail === "engine_max_turns") return "Stopped: Claude reached its turn limit. Send another message to let it continue.";
      return info.detail === "max_cost"
        ? `Stopped: the cost limit${info.maxCostUsd !== undefined ? ` of $${info.maxCostUsd}` : ""} was reached (limits.max_cost_usd in the config). Raise it or start a new session.`
        : `Stopped: reached the step limit of ${info.maxTurns} model calls for one prompt (limits.max_turns in the config). Send another message to let it continue.`;
    case "max_tokens":
      return info.detail === "context_limit"
        ? "Stopped: the context window is nearly full. Run /compact or start a new session to continue."
        : "Stopped: the model hit its output limit before it finished. Try a narrower request.";
    case "refusal":
      return `The model refused to answer${info.detail ? `: ${info.detail}` : "."}`;
    case "cancelled":
      return "Cancelled before the model finished.";
    case "error":
      if (info.detail === "spend_cap" && info.error !== undefined) return info.error;
      return `The request failed: ${info.error ?? "unknown error"}`;
  }
}

export function createRenderer(opts: RenderOptions): Renderer {
  const pretty = opts.pretty === true;
  const paint = (code: string, s: string) => (opts.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const dim = (s: string) => paint("2", s);
  const bold = (s: string) => paint("1", s);
  const red = (s: string) => paint("31", s);
  const green = (s: string) => paint("32", s);
  const yellow = (s: string) => paint("33", s);
  const cyan = (s: string) => paint("36", s);

  const clock = opts.frameClock ?? realFrameClock;
  let held = "";
  let heldFor: OutStream | undefined;
  let cancelFrame: (() => void) | undefined;
  let wroteAt = Number.NEGATIVE_INFINITY;
  /** A write that failed off the event path; the next event throws it, where a failed write is handled. */
  let failed: { error: unknown } | undefined;

  const writeHeld = (): void => {
    cancelFrame?.();
    cancelFrame = undefined;
    if (held === "") return;
    const chunk = held;
    held = "";
    wroteAt = clock.now();
    heldFor!.write(chunk);
  };
  const flush = (): void => {
    try {
      writeHeld();
    } catch (error) {
      failed ??= { error };
    }
  };
  /** Every write but a piece of streamed text: what is held goes out first. */
  const emit = (to: OutStream, s: string): void => {
    writeHeld();
    to.write(s);
  };
  const emitDelta = (to: OutStream, s: string): void => {
    if (opts.frameMs === undefined) return void to.write(s);
    if (heldFor !== to) writeHeld();
    heldFor = to;
    held += s;
    if (held.length > MAX_HELD_CHARS) return writeHeld();
    if (cancelFrame) return;
    // Only writes of streamed text count: the spinner clearing its row must not delay the first piece.
    const wait = wroteAt + opts.frameMs - clock.now();
    if (wait <= 0) writeHeld();
    else cancelFrame = clock.after(wait, flush);
  };

  const md: MarkdownStream | undefined =
    pretty && opts.color && opts.text ? createMarkdownStream((s) => emitDelta(opts.text!, s)) : undefined;

  const textCleaner = createTerminalStreamCleaner();
  const thinkingCleaner = createTerminalStreamCleaner();
  const columns = () => (opts.info as TtyOutStream).columns || DEFAULT_COLUMNS;

  let textOpen = false;
  let thinkingOpen = false;
  let toolLineOpen = false;
  let activeTools = 0;
  let spinnerTimer: ReturnType<typeof setInterval> | undefined;
  let spinnerIdx = 0;
  let spinnerActive = false;
  let activeToolSummary = new Map<string, string>();
  let startedAt = opts.now();
  let calls = 0;
  let usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let cost: number | undefined = 0;
  let lastContext: number | undefined;
  let engineStart = opts.engine?.totalCostUsd();

  const line = (s: string) => emit(opts.info, `${s}\n`);

  /** This prompt's cost: the engine's estimate, or what Karsa's prices say. */
  function promptCost(): number | undefined {
    if (!opts.engine) return cost;
    const total = opts.engine.totalCostUsd();
    return total === undefined || engineStart === undefined ? undefined : Math.max(0, total - engineStart);
  }

  const stopSpinner = (): void => {
    if (spinnerTimer !== undefined) {
      clearInterval(spinnerTimer);
      spinnerTimer = undefined;
    }
    if (spinnerActive) {
      emit(opts.info, "\r\x1b[K");
      spinnerActive = false;
    }
  };

  const startSpinner = (label = "Thinking…"): void => {
    if (!pretty || !opts.color || spinnerTimer !== undefined || textOpen || toolLineOpen) return;
    spinnerActive = true;
    const draw = () => {
      const frame = SPINNER_FRAMES[spinnerIdx % SPINNER_FRAMES.length]!;
      spinnerIdx++;
      const elapsed = formatDuration(opts.now() - startedAt);
      const left = `${label} ${elapsed}`;
      const typed = opts.typing?.(columns() - left.length - 6) ?? "";
      emit(opts.info, `\r\x1b[K${cyan(frame)} ${dim(left)}${typed === "" ? "" : ` ${dim("›")} ${typed}`}`);
    };
    draw();
    spinnerTimer = setInterval(draw, 100);
    (spinnerTimer as { unref?: () => void }).unref?.();
  };

  const breakLine = () => {
    stopSpinner();
    if (toolLineOpen) {
      emit(opts.info, "\n");
      toolLineOpen = false;
    }
    if (thinkingOpen) {
      emit(opts.info, "\n");
      thinkingOpen = false;
    }
    if (md) {
      // Also when the last delta ended a line: a code block left open must not carry over.
      md.flush(true);
      textOpen = false;
    } else if (textOpen) {
      emit(opts.text ?? opts.info, "\n");
      textOpen = false;
    }
    // Whoever asked for the line writes next.
    writeHeld();
  };

  function contextBar(used: number, total: number): string {
    const pct = Math.max(0, Math.min(1, used / total));
    const width = 8;
    const filled = Math.max(used > 0 ? 1 : 0, Math.round(pct * width));
    const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
    if (pct >= 0.85) return red(bar);
    if (pct >= 0.6) return yellow(bar);
    return green(bar);
  }

  function status(): string {
    const spent = promptCost();
    const est = opts.engine ? "est. " : "";
    if (!pretty) {
      const parts: string[] = [`${calls} model call${calls === 1 ? "" : "s"}`];
      const used = lastContext;
      if (opts.contextWindow !== undefined && used !== undefined) {
        parts.push(`context ${fmt(used)} / ${fmt(opts.contextWindow)} (${Math.round((used / opts.contextWindow) * 100)}%)`);
      } else if (used !== undefined) {
        parts.push(`context ${fmt(used)} / unknown`);
      } else {
        parts.push("context unknown");
      }
      parts.push(`tokens in ${fmt(usage.input)} / out ${fmt(usage.output)}, cached ${fmt(usage.cacheRead)}`);
      parts.push(spent === undefined ? "cost unknown" : `${opts.engine ? "est." : "cost"} $${spent.toFixed(4)}`);
      parts.push(formatDuration(opts.now() - startedAt));
      if (opts.memoryLabel) parts.push(oneLine(opts.memoryLabel));
      if (opts.engine) parts.push(opts.engine.label);
      return `[${parts.join(" | ")}]`;
    }

    const parts: string[] = [dim(`${calls} call${calls === 1 ? "" : "s"}`)];
    const used = lastContext;
    if (opts.contextWindow !== undefined && used !== undefined) {
      const pct = Math.round((used / opts.contextWindow) * 100);
      parts.push(`${contextBar(used, opts.contextWindow)} ${dim(`${pct}% (${fmtCompact(used)}/${fmtCompact(opts.contextWindow)})`)}`);
    } else if (used !== undefined) {
      parts.push(dim(`ctx ${fmtCompact(used)}`));
    }
    const promptTotal = usage.input + usage.cacheRead;
    parts.push(dim(`in ${fmtCompact(usage.input)} out ${fmtCompact(usage.output)}`));
    if (promptTotal > 0) {
      const hitPct = Math.round((usage.cacheRead / promptTotal) * 100);
      parts.push(hitPct > 0 ? green(`cache ${hitPct}%`) : dim("cache 0%"));
    }
    parts.push(spent === undefined ? dim("cost ?") : dim(`${est}$${spent.toFixed(4)}`));
    parts.push(dim(formatDuration(opts.now() - startedAt)));
    if (opts.engine) parts.push(dim(opts.engine.label));
    return `  ${parts.join(dim(" · "))}`;
  }

  function renderDiffs(details: unknown): void {
    const diffs = extractDiffs(details);
    if (diffs.length === 0) return;
    const gutter = dim("│");
    let shown = 0;
    let hidden = 0;
    for (const d of diffs) {
      const oldLines = d.oldText !== undefined ? stripTerminalControlsMultiline(d.oldText).split("\n") : [];
      const newLines = d.newText !== undefined ? stripTerminalControlsMultiline(d.newText).split("\n") : [];
      for (const l of oldLines) {
        if (shown < MAX_DIFF_LINES) {
          line(`  ${gutter} ${red(`- ${l}`)}`);
          shown++;
        } else hidden++;
      }
      for (const l of newLines) {
        if (shown < MAX_DIFF_LINES) {
          line(`  ${gutter} ${green(`+ ${l}`)}`);
          shown++;
        } else hidden++;
      }
      if (d.truncated) hidden++;
    }
    if (hidden > 0) line(`  ${gutter} ${dim(`… ${hidden} more diff line${hidden === 1 ? "" : "s"}`)}`);
  }

  const handle = (event: AgentEvent): void => {
    switch (event.type) {
      case "agent_start":
        stopSpinner();
        startedAt = opts.now();
        calls = 0;
        usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        cost = 0;
        engineStart = opts.engine?.totalCostUsd();
        lastContext = undefined;
        activeTools = 0;
        activeToolSummary = new Map();
        textCleaner.reset();
        thinkingCleaner.reset();
        startSpinner();
        break;
      case "turn_start":
        calls++;
        if (calls > 1) startSpinner();
        break;
      case "message_update":
        if (event.delta.type === "text_delta" && opts.text) {
          // The Markdown stream cleans its own input.
          const text = md ? event.delta.text : textCleaner.push(event.delta.text);
          if (text === "") break;
          stopSpinner();
          if (md) md.write(text);
          else emitDelta(opts.text, text);
          textOpen = !text.endsWith("\n");
        } else if (event.delta.type === "thinking_delta" && opts.showThinking) {
          const text = thinkingCleaner.push(event.delta.text);
          if (text === "") break;
          stopSpinner();
          emitDelta(opts.info, dim(text));
          thinkingOpen = !text.endsWith("\n");
        }
        break;
      case "message_end": {
        if (thinkingOpen) {
          emit(opts.info, "\n");
          thinkingOpen = false;
        }
        const m = event.message;
        if (m.role === "assistant" && m.usage) {
          usage = {
            input: usage.input + m.usage.input,
            output: usage.output + m.usage.output,
            cacheRead: usage.cacheRead + m.usage.cacheRead,
            cacheWrite: usage.cacheWrite + m.usage.cacheWrite,
          };
          lastContext = contextTokens(m.usage);
          const c = opts.costOf(m.usage);
          cost = cost === undefined || c === undefined ? undefined : cost + c;
        }
        break;
      }
      case "compaction": {
        breakLine();
        // An external engine compacted its own history: it says how.
        if (event.droppedMessages === 0) {
          line(dim(oneLine(event.summary)));
          break;
        }
        line(pretty ? `${cyan("⟲")} ${dim(`Compacted ${event.droppedMessages} earlier messages.`)}` : dim(`Compacted the earlier conversation (dropped ${event.droppedMessages} messages).`));
        break;
      }
      case "retry": {
        breakLine();
        const why = event.status === undefined ? "The provider could not be reached" : `The provider answered ${event.status}`;
        line(dim(`${why}; trying again in ${Math.max(1, Math.round(event.delayMs / 1000))} s (${event.attempt} of ${event.max}).`));
        break;
      }
      case "images_removed": {
        breakLine();
        line(dim(`The provider rejected an image; ${event.removed} image(s) in this conversation were replaced by a note and the request was retried.`));
        break;
      }
      case "tool_execution_start": {
        breakLine();
        const described = opts.describe(event.toolName, event.args);
        const summary = described === undefined ? undefined : oneLine(described);
        const name = oneLine(event.toolName);
        if (!pretty) {
          line(dim(`> ${name}${summary ? `: ${summary}` : ""}`));
        } else {
          activeTools++;
          if (summary) activeToolSummary.set(event.toolCallId, summary);
          // One row only, so that the finished row can be written over it.
          const label = truncateVisible(`  ${cyan("●")} ${bold(name)}${summary ? ` ${dim(summary)}` : ""}`, columns() - 1);
          if (opts.color && activeTools === 1) {
            emit(opts.info, label);
            toolLineOpen = true;
          } else {
            line(label);
          }
        }
        break;
      }
      case "tool_execution_end": {
        const duration = event.durationMs !== undefined ? ` (${formatDuration(event.durationMs)})` : "";
        if (!pretty) {
          if (!event.isError) {
            line(dim(`  ok${duration}`));
            break;
          }
          const text = (event.toolName === "bash" ? bashFailure(event.result) : undefined) ?? firstLine(textOfResult(event.result.content));
          const denied = /^Permission denied:\s*/.exec(text);
          if (denied) {
            const reason = text.slice(denied[0].length).split(/\.\s+Do not retry/)[0] ?? "";
            line(red(`  denied: ${reason.trim()}`));
          } else {
            line(red(`  error${duration}: ${text || "failed"}`));
          }
          break;
        }

        const summary = activeToolSummary.get(event.toolCallId);
        activeToolSummary.delete(event.toolCallId);
        const canOverwrite = toolLineOpen && activeTools === 1;
        const prefix = canOverwrite ? "\r\x1b[K" : "";
        if (canOverwrite) toolLineOpen = false;
        activeTools = Math.max(0, activeTools - 1);
        const name = oneLine(event.toolName);
        if (!event.isError) {
          const room = columns() - 1 - visibleLength(`  ✓ ${name} ${duration}`);
          const tail = summary && room > 0 ? ` ${dim(truncateVisible(summary, room))}` : "";
          emit(opts.info, `${prefix}  ${green("✓")} ${bold(name)}${tail}${dim(duration)}\n`);
          // Any tool that says what it changed: Karsa's edit, or an external engine's own tools.
          renderDiffs(event.result.details);
        } else {
          const text = (event.toolName === "bash" ? bashFailure(event.result) : undefined) ?? firstLine(textOfResult(event.result.content));
          const denied = /^Permission denied:\s*/.exec(text);
          if (denied) {
            const reason = text.slice(denied[0].length).split(/\.\s+Do not retry/)[0] ?? "";
            emit(opts.info, `${prefix}  ${yellow("✗")} ${bold(name)} ${yellow(`denied: ${reason.trim()}`)}\n`);
          } else {
            emit(opts.info, `${prefix}  ${red("✗")} ${bold(name)} ${red(text || "failed")}${dim(duration)}\n`);
          }
        }
        break;
      }
      case "agent_end": {
        breakLine();
        const sentence = explainStop(event.stopReason, {
          ...(event.detail !== undefined ? { detail: stripTerminalControlsMultiline(event.detail) } : {}),
          ...(event.error !== undefined ? { error: stripTerminalControlsMultiline(event.error) } : {}),
          maxTurns: typeof opts.maxTurns === "function" ? opts.maxTurns() : opts.maxTurns,
          ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
        });
        if (sentence) line(red(pretty ? `  ! ${sentence}` : sentence));
        line(pretty ? status() : dim(status()));
        if (opts.onUsageUpdate) {
          const promptTotal = usage.input + usage.cacheRead;
          opts.onUsageUpdate({
            calls,
            ...(lastContext !== undefined ? { lastContext } : {}),
            ...(opts.contextWindow !== undefined ? { contextWindow: opts.contextWindow } : {}),
            ...(promptCost() !== undefined ? { cost: promptCost()! } : {}),
            ...(promptTotal > 0 ? { cacheHitPct: Math.round((usage.cacheRead / promptTotal) * 100) } : {}),
          });
        }
        break;
      }
      default:
        break;
    }
  };

  const listener = (event: AgentEvent): void => {
    if (event.type !== "message_update") flush();
    handle(event);
    const failure = failed;
    failed = undefined;
    if (failure) throw failure.error;
  };

  const dispose = (): void => {
    flush();
    stopSpinner();
  };

  return { listener, breakLine, flush, dispose };
}
