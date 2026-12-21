// Shared terminal UI primitives for Karsa's interactive CLI (zero dependencies).
// Handles true terminal width, ANSI-safe measurement/truncation, word wrapping,
// edge-to-edge hairline dividers, split left/right rows, full-width highlight rows,
// callouts, and the compact Karsa pixel-block mark.

import type { OutStream } from "./deps";

export interface TtyOutStream extends OutStream {
  columns?: number;
  rows?: number;
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
}

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
const TERMINAL_CONTROL_RE =
  /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b.|[\x00-\x1f\x7f-\x9f]/g;
const ANSI_RESET = "\x1b[0m";

export const DEFAULT_COLUMNS = 80;
export const MIN_COLUMNS = 36;

/** Active terminal width (edge-to-edge, no artificial cap). */
export function getColumns(stdout: TtyOutStream): number {
  const cols = typeof stdout.columns === "number" && Number.isFinite(stdout.columns) ? Math.floor(stdout.columns) : DEFAULT_COLUMNS;
  return Math.max(MIN_COLUMNS, cols);
}

/** Subscribes to terminal resize events when supported by the output stream. */
export function subscribeResize(stdout: TtyOutStream, onResize: () => void): () => void {
  if (typeof stdout.on !== "function") return () => {};
  stdout.on("resize", onResize);
  return () => {
    if (typeof stdout.off === "function") stdout.off("resize", onResize);
    else if (typeof stdout.removeListener === "function") stdout.removeListener("resize", onResize);
  };
}

/** Removes ANSI SGR color/style sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_SGR_RE, "");
}

/** Removes OSC/CSI/DCS/ESC escape sequences and C0/C1 control characters from untrusted terminal text. */
export function stripTerminalControls(text: string): string {
  return text.replace(TERMINAL_CONTROL_RE, "");
}

function charWidth(cp: number): number {
  // Combining marks
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f) ||
    cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f)
  ) {
    return 0;
  }
  // CJK wide / fullwidth / common emoji ranges
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3040 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Terminal display column width ignoring ANSI SGR escape codes. */
export function visibleLength(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) width += charWidth(cp);
  }
  return width;
}

/** Truncates text to at most `maxCols` visible columns while preserving ANSI safety. */
export function truncateVisible(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visibleLength(text) <= maxCols) return text;
  const target = Math.max(0, maxCols - 1);
  let out = "";
  let width = 0;
  let sawAnsi = false;
  for (let i = 0; i < text.length; ) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const m = /^\x1b\[[0-9;]*m/.exec(text.slice(i));
      if (m) {
        out += m[0];
        sawAnsi = true;
        i += m[0].length;
        continue;
      }
    }
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const w = charWidth(cp);
    if (width + w > target) break;
    out += text.slice(i, i + step);
    width += w;
    i += step;
  }
  return `${out}…${sawAnsi ? ANSI_RESET : ""}`;
}

/** Truncates plain text to fit within `maxCols` from the left (keeping the tail, good for paths). */
export function truncateTail(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (visibleLength(text) <= maxCols) return text;
  if (maxCols === 1) return "…";
  const chars = [...text];
  let width = 0;
  let start = chars.length;
  while (start > 0) {
    const ch = chars[start - 1]!;
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (width + w > maxCols - 1) break;
    width += w;
    start--;
  }
  return `…${chars.slice(start).join("")}`;
}

/**
 * Slices a single-line plain input buffer into a horizontal window containing `cursor` so
 * long prompts never wrap past `maxCols` and break framed composer rules.
 */
export function windowLine(
  text: string,
  cursor: number,
  maxCols: number,
): { visible: string; cursorCol: number; clippedLeft: boolean; clippedRight: boolean } {
  const safeMax = Math.max(8, maxCols);
  const clampedCursor = Math.max(0, Math.min(cursor, text.length));
  const totalWidth = visibleLength(text);
  if (totalWidth <= safeMax) {
    return {
      visible: text,
      cursorCol: visibleLength(text.slice(0, clampedCursor)),
      clippedLeft: false,
      clippedRight: false,
    };
  }
  // Walk code points while keeping cursor comfortably inside the viewport.
  const pts: { ch: string; end: number; w: number }[] = [];
  let cursorPt = 0;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    pts.push({ ch: text.slice(i, i + step), end: i + step, w: charWidth(cp) });
    i += step;
    if (i <= clampedCursor) cursorPt = pts.length;
  }
  const budget = Math.max(4, safeMax - 2);
  let start = 0;
  let widthToCursor = 0;
  for (let i = 0; i < cursorPt; i++) widthToCursor += pts[i]!.w;
  while (start < cursorPt && widthToCursor > budget) {
    widthToCursor -= pts[start]!.w;
    start++;
  }
  let end = start;
  let shownWidth = 0;
  while (end < pts.length && shownWidth + pts[end]!.w <= (start > 0 ? safeMax - 1 : safeMax)) {
    shownWidth += pts[end]!.w;
    end++;
  }
  const clippedLeft = start > 0;
  const clippedRight = end < pts.length;
  // Reserve 1 column for each ellipsis so the rendered slice never exceeds `safeMax`.
  const maxBody = (left: boolean, right: boolean) => safeMax - (left ? 1 : 0) - (right ? 1 : 0);
  if (clippedRight && shownWidth > maxBody(clippedLeft, true)) {
    while (end > cursorPt && shownWidth > maxBody(start > 0, true)) {
      end--;
      shownWidth -= pts[end]!.w;
    }
    while (start < cursorPt && shownWidth > maxBody(start > 0, true)) {
      shownWidth -= pts[start]!.w;
      start++;
    }
  }
  const finalClippedLeft = start > 0;
  const finalClippedRight = end < pts.length;
  const slice = pts.slice(start, end).map((p) => p.ch).join("");
  const visible = `${finalClippedLeft ? "…" : ""}${slice}${finalClippedRight ? "…" : ""}`;
  const cursorCol =
    (finalClippedLeft ? 1 : 0) + pts.slice(start, Math.min(cursorPt, end)).reduce((a, p) => a + p.w, 0);
  return { visible, cursorCol, clippedLeft: finalClippedLeft, clippedRight: finalClippedRight };
}

/** Word-wraps plain text to fit within `maxCols`. Preserves explicit newlines. */
export function wrapText(text: string, maxCols: number): string[] {
  const width = Math.max(1, maxCols);
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    const trimmed = para.trim();
    if (trimmed === "") {
      out.push("");
      continue;
    }
    const words = trimmed.split(/\s+/);
    let line = "";
    let lineW = 0;
    for (const word of words) {
      const ww = visibleLength(word);
      if (line === "") {
        line = word;
        lineW = ww;
      } else if (lineW + 1 + ww <= width) {
        line += ` ${word}`;
        lineW += 1 + ww;
      } else {
        out.push(line);
        line = word;
        lineW = ww;
      }
    }
    if (line !== "") out.push(line);
  }
  return out;
}

/** Full-width crisp hairline divider. */
export function hairline(width: number, color: boolean): string {
  const rule = "─".repeat(Math.max(1, width));
  return color ? `\x1b[2m${rule}${ANSI_RESET}` : rule;
}

/** Right-aligns `right` within `width` columns. */
export function rightAlignRow(right: string, width: number): string {
  const clipped = truncateVisible(right, width);
  const gap = Math.max(0, width - visibleLength(clipped));
  return `${" ".repeat(gap)}${clipped}`;
}

/**
 * Formats a single edge-to-edge row with `left` flush-left and `right` flush-right.
 * Gracefully truncates `right` (or drops it) if the terminal is narrow so it never wraps.
 */
export function splitRow(left: string, right: string, width: number, minGap = 2): string {
  const lw = visibleLength(left);
  const rw = visibleLength(right);
  if (rw === 0) return truncateVisible(left, width);
  if (lw === 0) return rightAlignRow(right, width);
  if (lw + minGap + rw <= width) {
    return `${left}${" ".repeat(width - lw - rw)}${right}`;
  }
  const availRight = width - lw - minGap;
  if (availRight >= 12) {
    const clippedRight = truncateVisible(right, availRight);
    const gap = Math.max(1, width - lw - visibleLength(clippedRight));
    return `${left}${" ".repeat(gap)}${clippedRight}`;
  }
  return truncateVisible(left, width);
}

/**
 * Renders a full-width highlighted selection row (Codex-style active blue bar).
 * Falls back cleanly to plain text with no ANSI codes when `color` is false.
 */
export function highlightRow(content: string, width: number, color: boolean, tone: "blue" | "subtle" = "blue"): string {
  const safe = stripTerminalControls(content);
  const clipped = truncateVisible(safe, width);
  const pad = Math.max(0, width - visibleLength(clipped));
  if (!color) return clipped;
  if (tone === "subtle") {
    return `\x1b[48;5;237m\x1b[97m${clipped}${" ".repeat(pad)}${ANSI_RESET}`;
  }
  return `\x1b[48;5;24m\x1b[97m\x1b[1m${clipped}${" ".repeat(pad)}${ANSI_RESET}`;
}

/** Renders a calm left-bar callout block (inspired by Agy's announcement callout). */
export function renderCallout(
  accent: "amber" | "cyan" | "green" | "red",
  title: string,
  bodyLines: readonly string[],
  color: boolean,
  width = DEFAULT_COLUMNS,
  hint?: string,
): string {
  const accentCode = accent === "amber" ? "33" : accent === "green" ? "32" : accent === "red" ? "31" : "36";
  const bar = color ? `\x1b[${accentCode}m│${ANSI_RESET}` : "│";
  const bold = (t: string) => (color ? `\x1b[1m${t}${ANSI_RESET}` : t);
  const dim = (t: string) => (color ? `\x1b[2m${t}${ANSI_RESET}` : t);
  const maxBody = Math.max(24, width - 3);
  const out: string[] = [`${bar} ${bold(truncateVisible(title, maxBody))}`];
  for (const raw of bodyLines) {
    for (const wrapped of wrapText(raw, maxBody)) {
      out.push(`${bar} ${dim(wrapped)}`);
    }
  }
  if (hint) out.push(`${bar} ${dim(truncateVisible(hint, maxBody))}`);
  return out.join("\n");
}

// 7 x 8 pixel-art geometric "K" (rendered as 4 rows x 14 columns via Unicode half-blocks).
// Color indices: 0 = empty, 1 = bright cyan, 2 = cyan, 3 = sky blue, 4 = azure/indigo, 5 = violet-blue.
const KARSA_PIXELS: readonly string[] = [
  "11...44",
  "11..44.",
  "22.33..",
  "2233...",
  "2233...",
  "22.44..",
  "33..55.",
  "33...55",
];

const PALETTE_256: Readonly<Record<string, number>> = {
  "1": 51,
  "2": 45,
  "3": 39,
  "4": 69,
  "5": 105,
};

/** Compact 4-row half-block pixel logo for Karsa (color) or omitted when plain. */
export function renderKarsaLogo(color: boolean): string[] {
  if (!color) return [];
  const rows: string[] = [];
  for (let y = 0; y < KARSA_PIXELS.length; y += 2) {
    const top = KARSA_PIXELS[y]!;
    const bot = KARSA_PIXELS[y + 1] ?? ".......";
    let line = "";
    for (let x = 0; x < top.length; x++) {
      const tc = PALETTE_256[top[x]!] ?? 0;
      const bc = PALETTE_256[bot[x]!] ?? 0;
      if (tc === 0 && bc === 0) {
        line += "  ";
      } else if (tc === bc) {
        line += `\x1b[38;5;${tc}m██${ANSI_RESET}`;
      } else if (tc !== 0 && bc === 0) {
        line += `\x1b[38;5;${tc}m▀▀${ANSI_RESET}`;
      } else if (tc === 0 && bc !== 0) {
        line += `\x1b[38;5;${bc}m▄▄${ANSI_RESET}`;
      } else {
        line += `\x1b[38;5;${tc};48;5;${bc}m▀▀${ANSI_RESET}`;
      }
    }
    rows.push(line);
  }
  return rows;
}

export interface HeaderBlockOptions {
  title: string;
  badge?: string;
  lines: readonly string[];
  color: boolean;
  width?: number;
}

/**
 * Side-by-side Karsa pixel mark + crisp aligned metadata lines (inspired by Agy / Claude Code).
 * When `color` is false, prints clean plain text without ANSI escapes or box-drawing clutter.
 */
export function renderHeaderBlock(opts: HeaderBlockOptions): string {
  const { title, badge, lines, color } = opts;
  const maxCols = opts.width ?? DEFAULT_COLUMNS;
  if (!color) {
    const head = badge ? `${title} ${badge}` : title;
    return [head, ...lines].join("\n");
  }
  const boldCyan = (t: string) => `\x1b[1;36m${t}${ANSI_RESET}`;
  const dim = (t: string) => `\x1b[2m${t}${ANSI_RESET}`;
  const logo = renderKarsaLogo(true);
  const meta: string[] = [
    `${boldCyan(title)}${badge ? ` ${dim(badge)}` : ""}`,
    ...lines,
  ];
  // Align vertically if terminal is wide enough; stack cleanly on ultra-narrow splits.
  if (maxCols < 52) {
    return [...logo.map((r) => `  ${r}`), ...meta.map((l) => truncateVisible(l, maxCols))].join("\n");
  }
  const totalRows = Math.max(logo.length, meta.length);
  const logoW = 14;
  const padLeft = "  ";
  const gap = "    ";
  const textMax = Math.max(20, maxCols - padLeft.length - logoW - gap.length);
  const out: string[] = [];
  const metaOffset = logo.length > meta.length ? Math.floor((logo.length - meta.length) / 2) : 0;
  for (let i = 0; i < totalRows; i++) {
    const left = logo[i] ?? " ".repeat(logoW);
    const rightIdx = i - metaOffset;
    const right = rightIdx >= 0 && rightIdx < meta.length ? truncateVisible(meta[rightIdx]!, textMax) : "";
    out.push(right ? `${padLeft}${left}${gap}${right}` : `${padLeft}${left}`);
  }
  return out.join("\n");
}
