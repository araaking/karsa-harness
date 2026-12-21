// Zero-dependency inline terminal UI helpers for interactive prompts (used by `karsa setup`).
// Falls back to plain text automatically when stdout/stdin is not a raw-mode TTY.

import type { InStream, OutStream } from "./deps";

export interface SelectItem {
  value: string;
  label: string;
  hint?: string;
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Setup cancelled.");
    this.name = "PromptCancelledError";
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
});

export function isRawTty(stdin: InStream, stdout: OutStream): boolean {
  return stdin.isTTY === true && stdout.isTTY === true && typeof (stdin as RawInStream).setRawMode === "function";
}

export function renderBanner(title: string, subtitle: string, color: boolean): string {
  const s = style(color);
  const inner = Math.max(title.length, subtitle.length) + 4;
  const line = "─".repeat(inner);
  const pad = (t: string) => `  ${t}${" ".repeat(inner - t.length - 2)}`;
  return [
    s.cyan(`╭${line}╮`),
    `${s.cyan("│")}${s.bold(pad(title))}${s.cyan("│")}`,
    `${s.cyan("│")}${s.dim(pad(subtitle))}${s.cyan("│")}`,
    s.cyan(`╰${line}╯`),
  ].join("\n");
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
      }
      continue;
    }
    if (ch === "\x03") {
      tokens.push({ type: "ctrl_c" });
    } else if (ch === "\r" || ch === "\n") {
      tokens.push({ type: "enter" });
    } else if (ch === "\x7f" || ch === "\b") {
      tokens.push({ type: "backspace" });
    } else if (ch >= " ") {
      tokens.push({ type: "char", ch });
    }
  }
  return tokens;
}

/**
 * Renders an inline arrow-key picker on a raw-mode TTY and resolves with the selected item's value.
 * Lists longer than 8 entries also support live type-to-filter search and a scrolling viewport.
 */
export function interactiveSelect(
  stdin: InStream,
  stdout: OutStream,
  question: string,
  items: readonly SelectItem[],
  defaultIndex: number,
  color: boolean,
): Promise<string> {
  if (items.length === 0) return Promise.resolve("");
  const rawIn = stdin as RawInStream;
  const s = style(color);
  const allowSearch = items.length > SEARCH_THRESHOLD;
  const allowDigits = !allowSearch && items.length <= 9;
  const safeDefault = defaultIndex >= 0 && defaultIndex < items.length ? defaultIndex : 0;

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
    if (drawnLines > 0) stdout.write(`\x1b[${drawnLines}A\r\x1b[J`);
    const rows = filtered();
    if (cursor >= rows.length) cursor = Math.max(0, rows.length - 1);
    const lines: string[] = [];
    const header = `${s.cyan("?")} ${s.bold(question)}`;
    const hintParts = ["↑/↓ move", "Enter select"];
    if (allowDigits) hintParts.push(`1-${items.length} jump`);
    if (allowSearch) hintParts.push("type to filter");
    lines.push(`${header} ${s.dim(`(${hintParts.join(", ")})`)}`);

    if (allowSearch && query !== "") {
      lines.push(`  ${s.dim("Filter:")} ${query}`);
    }

    if (rows.length === 0) {
      lines.push(`  ${s.dim("(no matching options)")}`);
    } else {
      const start =
        rows.length <= VIEWPORT ? 0 : Math.max(0, Math.min(cursor - Math.floor(VIEWPORT / 2), rows.length - VIEWPORT));
      const end = Math.min(rows.length, start + VIEWPORT);
      if (start > 0) lines.push(`  ${s.dim(`… ${start} more above`)}`);
      for (let i = start; i < end; i++) {
        const { item, origIdx } = rows[i]!;
        const active = i === cursor;
        const marker = active ? s.cyan("❯") : " ";
        const numPrefix = allowDigits ? s.dim(`${origIdx + 1}. `) : "";
        const label = active ? s.bold(s.cyan(item.label)) : item.label;
        const hint = item.hint ? ` ${s.dim(`— ${item.hint}`)}` : "";
        const defTag = origIdx === safeDefault ? ` ${s.dim("[default]")}` : "";
        lines.push(`  ${marker} ${numPrefix}${label}${hint}${defTag}`);
      }
      if (end < rows.length) lines.push(`  ${s.dim(`… ${rows.length - end} more below`)}`);
    }

    stdout.write(`${lines.join("\n")}\n`);
    drawnLines = lines.length;
  };

  return new Promise<string>((resolve, reject) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;

    const cleanup = (finalLine?: string) => {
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
      rawIn.pause?.();
      if (drawnLines > 0) stdout.write(`\x1b[${drawnLines}A\r\x1b[J`);
      if (finalLine !== undefined) stdout.write(`${finalLine}\n`);
      stdout.write("\x1b[?25h");
    };

    const finish = (item: SelectItem) => {
      cleanup(renderDone(question, item.label, color));
      resolve(item.value);
    };

    const cancel = () => {
      cleanup(`${s.yellow("!")} ${s.dim("Cancelled.")}`);
      reject(new PromptCancelledError());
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
          cancel();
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
      reject(new PromptCancelledError());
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
