// Zero-dependency terminal UI helpers for interactive prompts (used by `chat` and `setup`).
// Uses full-width hairline framing and full-width active highlight rows on raw-mode TTYs,
// and falls back to plain text automatically when stdout/stdin is not a TTY.

import type { InStream, OutStream } from "./deps";
import {
  getColumns,
  hairline,
  highlightRow,
  renderHeaderBlock,
  subscribeResize,
  truncateVisible,
  visibleLength,
  wrapText,
  type TtyOutStream,
} from "./tui";

export interface SelectItem {
  value: string;
  label: string;
  hint?: string;
}

export interface InteractiveSelectOptions {
  /** Optional muted line directly beneath the title (e.g. folder path or "Choose action"). */
  subtitle?: string;
  /** Optional prose description wrapped neatly above the options. */
  body?: string;
  /** Optional custom key hint line below the options. */
  footer?: string;
  /** Render full-width top/bottom hairline rules. Default: true. */
  framed?: boolean;
  /** Erase the selector without printing a `✓ ...` summary line on finish. Default: false. */
  clearOnDone?: boolean;
  /** Force numbered options (`1. `, `2. `). Defaults to true for short non-search lists (<= 9). */
  numbered?: boolean;
  /** Show `[default]` tag beside the default item. Default: true when not `clearOnDone`. */
  showDefaultTag?: boolean;
  /** Accent color for the title bar. Default: "cyan". */
  accent?: "cyan" | "amber";
}

export class PromptCancelledError extends Error {
  readonly reason: "ctrl_c" | "escape";

  constructor(reason: "ctrl_c" | "escape" = "ctrl_c") {
    super(reason === "escape" ? "Cancelled." : "Setup cancelled.");
    this.name = "PromptCancelledError";
    this.reason = reason;
  }
}

interface RawInStream extends InStream {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

const VIEWPORT = 10;
const SEARCH_THRESHOLD = 8;

const paint = (color: boolean, code: string, text: string): string =>
  color ? `\x1b[${code}m${text}\x1b[0m` : text;

export const style = (color: boolean) => ({
  bold: (s: string) => paint(color, "1", s),
  dim: (s: string) => paint(color, "2", s),
  cyan: (s: string) => paint(color, "36", s),
  green: (s: string) => paint(color, "32", s),
  yellow: (s: string) => paint(color, "33", s),
  red: (s: string) => paint(color, "31", s),
});

export function isRawTty(stdin: InStream, stdout: OutStream): boolean {
  return stdin.isTTY === true && stdout.isTTY === true && typeof (stdin as RawInStream).setRawMode === "function";
}

export function renderBanner(title: string, subtitle: string, color: boolean, width?: number): string {
  return renderHeaderBlock({
    title,
    lines: subtitle ? [subtitle] : [],
    color,
    ...(width !== undefined ? { width } : {}),
  });
}

export function renderStep(step: number, total: number, title: string, color: boolean): string {
  const s = style(color);
  return `\n${s.cyan(`Step ${step}/${total}`)} ${s.dim("·")} ${s.bold(title)}`;
}

export function renderDone(question: string, value: string, color: boolean): string {
  const s = style(color);
  const q = question.replace(/[?:]\s*$/, "");
  return `${s.green("✓")} ${s.bold(q)}: ${s.cyan(value)}`;
}

type KeyToken =
  | { type: "up" }
  | { type: "down" }
  | { type: "enter" }
  | { type: "esc" }
  | { type: "backspace" }
  | { type: "ctrl_c" }
  | { type: "char"; ch: string };

/** Splits a raw terminal chunk into key tokens so batched escape sequences work cleanly. */
export function parseKeyChunk(chunk: string): KeyToken[] {
  const tokens: KeyToken[] = [];
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i]!;
    if (ch === "\x1b") {
      const next = chunk[i + 1];
      const third = chunk[i + 2];
      if ((next === "[" || next === "O") && (third === "A" || third === "B")) {
        tokens.push({ type: third === "A" ? "up" : "down" });
        i += 2;
        continue;
      }
      // Consume unknown CSI sequences so stray letters don't pollute search.
      if (next === "[") {
        let j = i + 2;
        while (j < chunk.length && !/[A-Za-z~]/.test(chunk[j]!)) j++;
        i = j;
        continue;
      }
      // Ignore other two-byte SS3/meta sequences except standalone Esc.
      if (next === "O" && third !== undefined) {
        i += 2;
        continue;
      }
      tokens.push({ type: "esc" });
      continue;
    }
    if (ch === "\x03") {
      tokens.push({ type: "ctrl_c" });
    } else if (ch === "\r" || ch === "\n") {
      tokens.push({ type: "enter" });
    } else if (ch === "\x7f" || ch === "\b") {
      tokens.push({ type: "backspace" });
    } else if (ch >= " " && !(ch >= "\x7f" && ch <= "\x9f")) {
      tokens.push({ type: "char", ch });
    }
  }
  return tokens;
}

/**
 * Renders a full-width framed arrow-key selector (Codex-style highlight bar) on a raw-mode TTY
 * and resolves with the selected item's value. Lists longer than 8 entries also support live
 * type-to-filter search and a scrolling viewport.
 */
export function interactiveSelect(
  stdin: InStream,
  stdout: OutStream,
  question: string,
  items: readonly SelectItem[],
  defaultIndex: number,
  color: boolean,
  opts: InteractiveSelectOptions = {},
): Promise<string> {
  if (items.length === 0) return Promise.resolve("");
  const rawIn = stdin as RawInStream;
  const ttyOut = stdout as TtyOutStream;
  const s = style(color);
  const allowSearch = items.length > SEARCH_THRESHOLD;
  const allowDigits = !allowSearch && items.length <= 9;
  const numbered = opts.numbered ?? allowDigits;
  const framed = opts.framed ?? true;
  const showDefaultTag = opts.showDefaultTag ?? !opts.clearOnDone;
  const accentColor = opts.accent === "amber" ? s.yellow : s.cyan;
  const safeDefault = defaultIndex >= 0 && defaultIndex < items.length ? defaultIndex : 0;

  const syncStart = color ? "\x1b[?2026h" : "";
  const syncEnd = color ? "\x1b[?2026l" : "";
  let query = "";
  let cursor = safeDefault;
  let drawnLines = 0;

  const filtered = (): { item: SelectItem; origIdx: number }[] => {
    const q = query.trim().toLowerCase();
    const all = items.map((item, origIdx) => ({ item, origIdx }));
    if (!allowSearch || q === "") return all;
    return all.filter(({ item }) => `${item.label} ${item.hint ?? ""} ${item.value}`.toLowerCase().includes(q));
  };

  const render = (): void => {
    const clear = drawnLines > 0 ? `\x1b[${drawnLines}A\r\x1b[J` : "";
    const width = getColumns(ttyOut);
    const rule = hairline(width, color);
    const rows = filtered();
    if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);
    const lines: string[] = [];

    if (framed) lines.push(rule);
    lines.push(truncateVisible(s.bold(opts.accent === "amber" ? accentColor(question) : question), width));
    if (opts.subtitle) {
      for (const wl of wrapText(opts.subtitle, width)) {
        lines.push(s.dim(wl));
      }
    }
    if (opts.body) {
      lines.push("");
      for (const wl of wrapText(opts.body, width)) {
        lines.push(wl);
      }
    }
    if (allowSearch && query !== "") {
      lines.push(truncateVisible(`${s.dim("Filter:")} ${query}`, width));
    }
    lines.push("");

    if (rows.length === 0) {
      lines.push(s.dim("  (no matching options)"));
    } else {
      const start =
        rows.length <= VIEWPORT ? 0 : Math.max(0, Math.min(cursor - Math.floor(VIEWPORT / 2), rows.length - VIEWPORT));
      const end = Math.min(rows.length, start + VIEWPORT);
      if (start > 0) lines.push(s.dim(`  … ${start} more above`));
      for (let i = start; i < end; i++) {
        const { item, origIdx } = rows[i]!;
        const active = i === cursor;
        const marker = active ? "›" : " ";
        const numPrefix = numbered ? `${origIdx + 1}. ` : "";
        const hintPlain = item.hint ? ` — ${item.hint}` : "";
        const defPlain = showDefaultTag && origIdx === safeDefault ? " [default]" : "";
        if (active) {
          const rowText = `${marker} ${numPrefix}${item.label}${hintPlain}${defPlain}`;
          lines.push(highlightRow(rowText, width, color, "blue"));
        } else {
          const prefix = `  ${numbered ? s.dim(numPrefix) : ""}`;
          const hint = item.hint ? ` ${s.dim(`— ${item.hint}`)}` : "";
          const defTag = defPlain ? ` ${s.dim("[default]")}` : "";
          lines.push(truncateVisible(`${prefix}${item.label}${hint}${defTag}`, width));
        }
      }
      if (end < rows.length) lines.push(s.dim(`  … ${rows.length - end} more below`));
    }

    lines.push("");
    let footer = opts.footer;
    if (!footer) {
      const hintParts = ["↑/↓ move", "enter select"];
      if (allowDigits) hintParts.push(`1-${items.length} jump`);
      if (allowSearch) hintParts.push("type to filter");
      hintParts.push("esc cancel");
      footer = hintParts.join(" · ");
    }
    lines.push(truncateVisible(s.dim(footer), width));
    if (framed) lines.push(rule);

    stdout.write(`${syncStart}${clear}${lines.join("\n")}\n${syncEnd}`);
    drawnLines = lines.length;
  };

  return new Promise<string>((resolve, reject) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;
    let offResize: (() => void) | undefined;

    const cleanup = (finalLine?: string) => {
      if (done) return;
      done = true;
      offResize?.();
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
      rawIn.pause?.();
      const clear = drawnLines > 0 ? `\x1b[${drawnLines}A\r\x1b[J` : "";
      const tail = finalLine !== undefined ? `${finalLine}\n` : "";
      stdout.write(`${syncStart}${clear}${tail}\x1b[?25h${syncEnd}`);
    };

    const finish = (item: SelectItem) => {
      cleanup(opts.clearOnDone ? undefined : renderDone(question, item.label, color));
      resolve(item.value);
    };

    const cancel = (reason: "ctrl_c" | "escape") => {
      cleanup(opts.clearOnDone ? undefined : `${s.yellow("!")} ${s.dim("Cancelled.")}`);
      reject(new PromptCancelledError(reason));
    };

    const onEnd = () => {
      const rows = filtered();
      const chosen = rows[cursor]?.item ?? items[safeDefault]!;
      finish(chosen);
    };

    const onData = (buf: Buffer | string) => {
      if (done) return;
      const tokens = parseKeyChunk(typeof buf === "string" ? buf : buf.toString("utf8"));
      let dirty = false;
      for (const tok of tokens) {
        if (tok.type === "ctrl_c") {
          cancel("ctrl_c");
          return;
        }
        if (tok.type === "esc") {
          cancel("escape");
          return;
        }
        const rows = filtered();
        if (tok.type === "up" || (!allowSearch && tok.type === "char" && tok.ch === "k")) {
          if (rows.length > 0) {
            cursor = (cursor - 1 + rows.length) % rows.length;
            dirty = true;
          }
        } else if (tok.type === "down" || (!allowSearch && tok.type === "char" && tok.ch === "j")) {
          if (rows.length > 0) {
            cursor = (cursor + 1) % rows.length;
            dirty = true;
          }
        } else if (tok.type === "enter") {
          const hit = rows[cursor]?.item;
          if (hit) {
            finish(hit);
            return;
          }
        } else if (tok.type === "backspace" && allowSearch) {
          if (query.length > 0) {
            query = query.slice(0, -1);
            cursor = 0;
            dirty = true;
          }
        } else if (tok.type === "char") {
          if (allowDigits && tok.ch >= "1" && tok.ch <= String(items.length)) {
            const idx = Number(tok.ch) - 1;
            finish(items[idx]!);
            return;
          }
          if (allowSearch) {
            query += tok.ch;
            cursor = 0;
            dirty = true;
          }
        }
      }
      if (dirty && !done) render();
    };

    stdout.write("\x1b[?25l");
    try {
      rawIn.setRawMode?.(true);
    } catch {
      stdout.write("\x1b[?25h");
      reject(new Error("Could not switch terminal to raw mode."));
      return;
    }
    rawIn.resume?.();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    offResize = subscribeResize(ttyOut, () => {
      if (!done) render();
    });
    render();
  });
}

/**
 * Masked secret prompt for raw-mode TTYs: echoes bullets (`•`) while typing or pasting, never prints
 * the secret itself, and collapses to a single checkmark line when confirmed.
 */
export function interactiveSecret(
  stdin: InStream,
  stdout: OutStream,
  question: string,
  color: boolean,
): Promise<string> {
  const rawIn = stdin as RawInStream;
  const s = style(color);
  let value = "";

  const render = (): void => {
    const dots = "•".repeat(Math.min(value.length, 48)) + (value.length > 48 ? ` (${value.length})` : "");
    stdout.write(`\r\x1b[K${s.cyan("?")} ${s.bold(question)} ${s.dim(dots)}`);
  };

  return new Promise<string>((resolve, reject) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;

    const cleanup = (finalLine: string) => {
      if (done) return;
      done = true;
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
      rawIn.pause();
      stdout.write(`\r\x1b[K${finalLine}\n`);
      stdout.write("\x1b[?25h");
    };

    const finish = () => {
      const trimmed = value.trim();
      cleanup(renderDone(question, trimmed === "" ? "(skipped)" : "(entered)", color));
      resolve(trimmed);
    };

    const cancel = () => {
      cleanup(`${s.yellow("!")} ${s.dim("Cancelled.")}`);
      reject(new PromptCancelledError("ctrl_c"));
    };

    const onEnd = () => finish();

    const onData = (buf: Buffer | string) => {
      if (done) return;
      const tokens = parseKeyChunk(typeof buf === "string" ? buf : buf.toString("utf8"));
      let dirty = false;
      for (const tok of tokens) {
        if (tok.type === "ctrl_c") {
          cancel();
          return;
        }
        if (tok.type === "esc") {
          cancel();
          return;
        }
        if (tok.type === "enter") {
          finish();
          return;
        }
        if (tok.type === "backspace") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            dirty = true;
          }
        } else if (tok.type === "char") {
          value += tok.ch;
          dirty = true;
        }
      }
      if (dirty && !done) render();
    };

    try {
      rawIn.setRawMode?.(true);
    } catch {
      reject(new Error("Could not switch terminal to raw mode."));
      return;
    }
    rawIn.resume();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    render();
  });
}
