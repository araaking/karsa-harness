export const MAX_LINES = 2000;
export const MAX_BYTES = 50 * 1024;

/** Room kept for the truncation marker inside the byte budget. */
const MARKER_RESERVE = 256;

export interface TruncateOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface MiddleTruncation {
  text: string;
  truncated: boolean;
  /** Lines of the input that are not (fully) shown. */
  omittedLines: number;
}

export function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** Splits into lines; a trailing newline does not create an extra empty line. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** First `maxBytes` bytes of `text`, never cutting a multi-byte character. */
export function sliceBytesStart(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

/** Last `maxBytes` bytes of `text`, never cutting a multi-byte character. */
export function sliceBytesEnd(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

interface Selection {
  lines: string[];
  /** Whole lines taken (a byte-cut partial line is not counted). */
  full: number;
}

function selectHead(lines: string[], maxLines: number, maxBytes: number): Selection {
  const out: string[] = [];
  let bytes = 0;
  for (const line of lines) {
    if (out.length >= maxLines) break;
    const cost = byteLength(line) + 1;
    if (bytes + cost > maxBytes) {
      if (out.length === 0 && maxLines > 0) out.push(sliceBytesStart(line, maxBytes));
      return { lines: out, full: out.length === 1 && lines[0] !== out[0] ? 0 : out.length };
    }
    out.push(line);
    bytes += cost;
  }
  return { lines: out, full: out.length };
}

function selectTail(lines: string[], maxLines: number, maxBytes: number): Selection {
  const out: string[] = [];
  let bytes = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (out.length >= maxLines) break;
    const line = lines[i]!;
    const cost = byteLength(line) + 1;
    if (bytes + cost > maxBytes) {
      if (out.length === 0 && maxLines > 0) {
        const part = sliceBytesEnd(line, maxBytes);
        return { lines: [part], full: part === line ? 1 : 0 };
      }
      break;
    }
    out.unshift(line);
    bytes += cost;
  }
  return { lines: out, full: out.length };
}

function marker(omitted: number, outputPath: string | undefined): string {
  const n = Math.max(omitted, 1);
  return outputPath
    ? `[${n} lines truncated; full output: ${outputPath}]`
    : `[${n} lines truncated]`;
}

function assemble(
  head: Selection,
  tail: Selection,
  omitted: number,
  outputPath: string | undefined,
): string {
  return [...head.lines, marker(omitted, outputPath), ...tail.lines].join("\n");
}

/**
 * Keeps the head and the tail of `text` and cuts the middle, so that the result has at
 * most `maxLines` lines and `maxBytes` bytes including the marker line.
 * Untouched when the input already fits.
 */
export function truncateMiddle(
  text: string,
  outputPath?: string,
  options: TruncateOptions = {},
): MiddleTruncation {
  const maxLines = options.maxLines ?? MAX_LINES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const lines = splitLines(text);
  if (lines.length <= maxLines && byteLength(text) <= maxBytes) {
    return { text, truncated: false, omittedLines: 0 };
  }
  const budget = Math.max(maxBytes - MARKER_RESERVE, 2);
  const bodyLines = Math.max(maxLines - 1, 2); // one line is the marker
  const head = selectHead(lines, Math.ceil(bodyLines / 2), Math.floor(budget / 2));
  const rest = lines.slice(head.full);
  const tail = selectTail(rest, Math.floor(bodyLines / 2), Math.floor(budget / 2));
  const omitted = lines.length - head.full - tail.full;
  return { text: assemble(head, tail, omitted, outputPath), truncated: true, omittedLines: omitted };
}

/**
 * Like `truncateMiddle`, for output that was too large to keep in memory: only the first
 * and last pieces were retained (`headText` / `tailText`, each cut at line boundaries by
 * the caller) and `totalLines` is the true line count of the whole output.
 */
export function truncateMiddleSampled(
  headText: string,
  tailText: string,
  totalLines: number,
  outputPath?: string,
  options: TruncateOptions = {},
): MiddleTruncation {
  const maxLines = options.maxLines ?? MAX_LINES;
  const maxBytes = options.maxBytes ?? MAX_BYTES;
  const budget = Math.max(maxBytes - MARKER_RESERVE, 2);
  const bodyLines = Math.max(maxLines - 1, 2);
  const head = selectHead(splitLines(headText), Math.ceil(bodyLines / 2), Math.floor(budget / 2));
  const tail = selectTail(splitLines(tailText), Math.floor(bodyLines / 2), Math.floor(budget / 2));
  const omitted = totalLines - head.full - tail.full;
  return { text: assemble(head, tail, omitted, outputPath), truncated: true, omittedLines: omitted };
}
