// Shrinks noisy command output before the model sees it. The full bytes stay in the output file.

import { stripTerminalControlsMultiline } from "../shared/terminal-text";

/** Runs shorter than this stay as they are. */
const MIN_RUN = 4;
/** The end of a failed command is where the error is: never folded. */
const PROTECTED_TAIL_LINES = 40;
/** Folding that saves less than this share of the text is not worth the loss. */
const MIN_SAVING = 0.2;

/** Below this size lines that differ only in their numbers all stay: the numbers may be the answer. */
const NUMBERED_MIN_CHARS = 4_000;

const DIFF_RE = /^(?:diff --git |@@ -\d|--- [^\n]*\n\+\+\+ )/m;

export interface Condensed {
  text: string;
  /** Text was left out (lines folded or progress rewrites dropped), so the full output is worth naming. */
  folded: boolean;
}

function looksLikeJson(text: string): boolean {
  const t = text.trim();
  return (t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"));
}

/**
 * Folds runs of equal lines. With `numbered`, also runs of worded lines (never bare columns of figures)
 * that differ only in their numbers; those keep the last line too.
 */
function foldRuns(lines: string[], limit: number, numbered: boolean): string[] {
  const out: string[] = [];
  const key = (line: string) => (numbered && /[A-Za-z]{2}/.test(line) ? line.replace(/\d+/g, "0") : line);
  let i = 0;
  while (i < lines.length) {
    let end = i + 1;
    if (i < limit) {
      const k = key(lines[i]!);
      while (end < limit && key(lines[end]!) === k) end++;
    }
    const run = lines.slice(i, end);
    const first = run[0]!;
    if (run.length < MIN_RUN) out.push(...run);
    else if (run.every((l) => l === first)) out.push(first, `[… ${run.length - 1} more equal lines]`);
    else out.push(first, `[… ${run.length - 2} similar lines]`, run[run.length - 1]!);
    i = end;
  }
  return out;
}

export function condenseOutput(raw: string, options: { failed: boolean }): Condensed {
  let rewritten = false;
  const lines = raw.split("\n").map((line) => {
    // A carriage return rewrites the line: only the last thing written stays visible.
    const states = line.split("\r").map(stripTerminalControlsMultiline).filter((s) => s !== "");
    if (states.length > 1) rewritten = true;
    return states[states.length - 1] ?? "";
  });
  const trailing = lines.length > 1 && lines[lines.length - 1] === "" ? [lines.pop()!] : [];
  const clean = [...lines, ...trailing].join("\n");
  if (looksLikeJson(clean) || DIFF_RE.test(clean)) return { text: clean, folded: rewritten };
  const limit = options.failed ? Math.max(0, lines.length - PROTECTED_TAIL_LINES) : lines.length;
  const folded = [...foldRuns(lines, limit, clean.length > NUMBERED_MIN_CHARS), ...trailing].join("\n");
  if (folded.length > clean.length * (1 - MIN_SAVING)) return { text: clean, folded: rewritten };
  return { text: folded, folded: true };
}
