// Shared terminal UI primitives for Karsa's interactive CLI (zero dependencies).
// Handles true terminal width, ANSI-safe measurement/truncation, word wrapping,
// edge-to-edge hairline dividers, split left/right rows, full-width highlight rows,
// callouts, and the compact Karsa pixel-block mark.

import { stripTerminalControls } from "../../shared/terminal-text";
import type { OutStream } from "../deps";

export { stripTerminalControls };

export interface TtyOutStream extends OutStream {
  columns?: number;
  rows?: number;
  on?: (event: string, listener: () => void) => unknown;
  off?: (event: string, listener: () => void) => unknown;
  removeListener?: (event: string, listener: () => void) => unknown;
}

const ANSI_SGR_RE = /\x1b\[[0-9;]*m/g;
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

const PLAIN_ASCII_RE = /^[\x20-\x7e]*$/;
const SGR_SPLIT_RE = /(\x1b\[[0-9;]*m)/;
const TAB_STOP = 8;
const segmenter = new Intl.Segmenter();

function isWide(cp: number): boolean {
  return (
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
    (cp >= 0x20000 && cp <= 0x3fffd)
  );
}

/** Columns of one grapheme cluster when `Bun.stringWidth` is not there. */
export function fallbackGraphemeWidth(cluster: string): number {
  if (/^[\p{M}\p{Cf}\p{Cc}]*$/u.test(cluster)) return 0;
  if (/\p{Emoji_Presentation}|\ufe0f|\u20e3/u.test(cluster)) return 2;
  return isWide(cluster.codePointAt(0)!) ? 2 : 1;
}

const bunWidth = typeof Bun !== "undefined" ? Bun.stringWidth : undefined;

function graphemeWidth(cluster: string): number {
  const c = cluster.charCodeAt(0);
  if (cluster.length === 1 && c >= 0x20 && c <= 0x7e) return 1;
  return bunWidth ? bunWidth(cluster) : fallbackGraphemeWidth(cluster);
}

function* graphemes(text: string): Generator<string> {
  if (PLAIN_ASCII_RE.test(text)) yield* text;
  else for (const { segment } of segmenter.segment(text)) yield segment;
}

/** Replaces tabs with spaces up to the next tab stop, counting from the start of `text`. */
function expandTabs(text: string): string {
  if (!text.includes("\t")) return text;
  let col = 0;
  return text
    .split(SGR_SPLIT_RE)
    .map((part, i) => {
      if (i % 2 === 1) return part;
      let out = "";
      for (const g of graphemes(part)) {
        const spaces = g === "\t" ? TAB_STOP - (col % TAB_STOP) : 0;
        out += spaces > 0 ? " ".repeat(spaces) : g;
        col += spaces > 0 ? spaces : graphemeWidth(g);
      }
      return out;
    })
    .join("");
}

/** Terminal display column width ignoring ANSI SGR escape codes. */
export function visibleLength(text: string): number {
  const plain = stripAnsi(expandTabs(text));
  if (PLAIN_ASCII_RE.test(plain)) return plain.length;
  let width = 0;
  for (const g of graphemes(plain)) width += graphemeWidth(g);
  return width;
}

/** Truncates text to at most `maxCols` visible columns while preserving ANSI safety. */
export function truncateVisible(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  const expanded = expandTabs(text);
  if (visibleLength(expanded) <= maxCols) return expanded;
  const target = maxCols - 1;
  let out = "";
  let width = 0;
  let sawAnsi = false;
  cut: for (const [i, part] of expanded.split(SGR_SPLIT_RE).entries()) {
    if (i % 2 === 1) {
      out += part;
      sawAnsi = true;
      continue;
    }
    for (const g of graphemes(part)) {
      const w = graphemeWidth(g);
      if (width + w > target) break cut;
      out += g;
      width += w;
    }
  }
  return `${out}…${sawAnsi ? ANSI_RESET : ""}`;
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
  // Only the neighbourhood of the cursor can be shown, so a long buffer is not measured whole.
  let lo = 0;
  let hi = text.length;
  if (text.length > safeMax * 8) {
    lo = Math.max(0, clampedCursor - safeMax * 4);
    hi = Math.min(text.length, clampedCursor + safeMax * 4);
    if ((text.charCodeAt(lo) & 0xfc00) === 0xdc00) lo--;
    if ((text.charCodeAt(hi) & 0xfc00) === 0xdc00) hi++;
  }
  const part = text.slice(lo, hi).replaceAll("\t", " ");
  const pts: { ch: string; w: number }[] = [];
  let cursorPt = 0;
  let totalWidth = 0;
  let offset = lo;
  for (const ch of graphemes(part)) {
    const w = graphemeWidth(ch);
    pts.push({ ch, w });
    totalWidth += w;
    offset += ch.length;
    if (offset <= clampedCursor) cursorPt = pts.length;
  }
  let widthToCursor = 0;
  for (let i = 0; i < cursorPt; i++) widthToCursor += pts[i]!.w;
  if (lo === 0 && hi === text.length && totalWidth <= safeMax) {
    return { visible: part, cursorCol: widthToCursor, clippedLeft: false, clippedRight: false };
  }
  const budget = Math.max(4, safeMax - 2);
  let start = 0;
  while (start < cursorPt && widthToCursor > budget) {
    widthToCursor -= pts[start]!.w;
    start++;
  }
  const left = () => start > 0 || lo > 0;
  let end = start;
  let shownWidth = 0;
  while (end < pts.length && shownWidth + pts[end]!.w <= (left() ? safeMax - 1 : safeMax)) {
    shownWidth += pts[end]!.w;
    end++;
  }
  // Reserve 1 column for each ellipsis so the rendered slice never exceeds `safeMax`.
  const maxBody = () => safeMax - (left() ? 1 : 0) - 1;
  if ((end < pts.length || hi < text.length) && shownWidth > maxBody()) {
    while (end > cursorPt && shownWidth > maxBody()) {
      end--;
      shownWidth -= pts[end]!.w;
    }
    while (start < cursorPt && shownWidth > maxBody()) {
      shownWidth -= pts[start]!.w;
      start++;
    }
  }
  const clippedLeft = left();
  const clippedRight = end < pts.length || hi < text.length;
  const slice = pts.slice(start, end).map((p) => p.ch).join("");
  const visible = `${clippedLeft ? "…" : ""}${slice}${clippedRight ? "…" : ""}`;
  const cursorCol = (clippedLeft ? 1 : 0) + pts.slice(start, Math.min(cursorPt, end)).reduce((a, p) => a + p.w, 0);
  return { visible, cursorCol, clippedLeft, clippedRight };
}

/** Cuts a word that is wider than `width` into pieces that fit, keeping colour codes whole. */
function breakWord(word: string, width: number): { text: string; width: number }[] {
  const out: { text: string; width: number }[] = [];
  let text = "";
  let used = 0;
  for (const [i, part] of word.split(SGR_SPLIT_RE).entries()) {
    if (i % 2 === 1) {
      text += part;
      continue;
    }
    for (const g of graphemes(part)) {
      let piece = g;
      let w = graphemeWidth(g);
      // A two-column character cannot be shown in a one-column limit.
      if (w > width) [piece, w] = ["…", 1];
      if (used + w > width) {
        out.push({ text, width: used });
        text = "";
        used = 0;
      }
      text += piece;
      used += w;
    }
  }
  out.push({ text, width: used });
  return out;
}

/** Word-wraps plain text to fit within `maxCols`; longer words are cut. Preserves explicit newlines. */
export function wrapText(text: string, maxCols: number): string[] {
  const width = Math.max(1, maxCols);
  const out: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    const trimmed = para.trim();
    if (trimmed === "") {
      out.push("");
      continue;
    }
    let line = "";
    let lineW = 0;
    for (const word of trimmed.split(/\s+/)) {
      const ww = visibleLength(word);
      if (line !== "" && lineW + 1 + ww <= width) {
        line += ` ${word}`;
        lineW += 1 + ww;
        continue;
      }
      if (line !== "") out.push(line);
      if (ww <= width) {
        line = word;
        lineW = ww;
        continue;
      }
      const pieces = breakWord(word, width);
      const last = pieces.pop()!;
      for (const piece of pieces) out.push(piece.text);
      line = last.text;
      lineW = last.width;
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
