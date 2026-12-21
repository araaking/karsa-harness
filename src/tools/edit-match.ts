// Pure matching engine of the edit tool. A fixed chain of deterministic tiers, strictest first;
// the first tier that finds the text decides: exactly one hit is a match, several hits are an
// error (never a fall-through to a looser tier), none moves on to the next tier. There is no
// similarity scoring in the chain: a similarity score only ever feeds the "closest lines" hint
// of an error message, never an edit.
//
//   exact        the text as given
//   lf           line endings normalised (CRLF == LF)
//   typographic  curly quotes, en/em dashes and NBSP-like spaces folded 1:1 to their ASCII twins
//   trailing-ws  whole lines, trailing whitespace ignored
//   indent       whole lines, leading and trailing whitespace ignored (replacement is re-indented)
//
// Offsets in a result always refer to the ORIGINAL content, line endings and all.

export type Tier = "exact" | "lf" | "typographic" | "trailing-ws" | "indent";

export interface IndentInfo {
  /** Leading whitespace of the first non-blank line of oldText. */
  oldIndent: string;
  /** Leading whitespace of the file line it matched. */
  actIndent: string;
  /** Blank lines trimmed from the start / end of oldText before matching. */
  lead: number;
  trail: number;
}

export type MatchResult =
  | { ok: true; start: number; end: number; tier: Tier; startLine: number; indent?: IndentInfo }
  | { ok: false; reason: "not_found"; hint?: string; hintLines?: number[] }
  | { ok: false; reason: "ambiguous"; lines: number[]; tier: Tier };

export interface MatchOptions {
  /** Replace every hit; honoured for the exact, lf and typographic tiers only. */
  replaceAll?: boolean;
}

const REPLACE_ALL_TIERS: ReadonlySet<Tier> = new Set<Tier>(["exact", "lf", "typographic"]);

export const toLF = (s: string): string => s.replace(/\r\n/g, "\n");

/** Maps an offset in the LF form of `s` back to `s`: one `\r` for every CRLF before it. */
function lfToOriginal(s: string): (offset: number) => number {
  // LF offsets of the newlines that were CRLF, in order.
  const crlf: number[] = [];
  for (let i = s.indexOf("\r\n"); i !== -1; i = s.indexOf("\r\n", i + 2)) crlf.push(i - crlf.length);
  return (offset) => {
    let lo = 0;
    let hi = crlf.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (crlf[mid]! < offset) lo = mid + 1;
      else hi = mid;
    }
    return offset + lo;
  };
}

const FOLD: Record<string, string> = {
  "\u2018": "'", "\u2019": "'", "\u201A": "'", "\u201B": "'",
  "\u201C": '"', "\u201D": '"', "\u201E": '"', "\u201F": '"',
  "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-", "\u2015": "-", "\u2212": "-",
  "\u00A0": " ", "\u2000": " ", "\u2001": " ", "\u2002": " ", "\u2003": " ", "\u2004": " ", "\u2005": " ",
  "\u2006": " ", "\u2007": " ", "\u2008": " ", "\u2009": " ", "\u200A": " ", "\u202F": " ", "\u205F": " ", "\u3000": " ",
};
const FOLD_RE = /[\u2010-\u2015\u2018-\u201F\u2212\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Typographic folding; every character maps to exactly one character, so offsets are preserved. */
export function foldTypographic(s: string): string {
  return s.replace(FOLD_RE, (c) => FOLD[c] ?? c);
}

function findAll(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (needle === "") return out;
  let from = 0;
  for (;;) {
    const i = hay.indexOf(needle, from);
    if (i === -1) return out;
    out.push(i);
    from = i + 1; // overlapping hits count, so ambiguity is never hidden
  }
}

function lineAt(content: string, offset: number): number {
  let n = 1;
  for (let i = content.indexOf("\n"); i !== -1 && i < offset; i = content.indexOf("\n", i + 1)) n++;
  return n;
}

function decide(
  tier: Tier,
  content: string,
  positions: number[],
  length: number,
  toOrig: ((i: number) => number) | undefined,
  replaceAll: boolean,
): MatchResult[] {
  const map = toOrig ?? ((i: number) => i);
  let hits = positions;
  if (replaceAll && REPLACE_ALL_TIERS.has(tier)) {
    hits = [];
    let lastEnd = -1;
    for (const p of positions) {
      if (p >= lastEnd) {
        hits.push(p);
        lastEnd = p + length;
      }
    }
  } else if (positions.length > 1) {
    return [{ ok: false, reason: "ambiguous", tier, lines: positions.map((p) => lineAt(content, map(p))) }];
  }
  return hits.map((p) => ({
    ok: true as const,
    start: map(p),
    end: map(p + length),
    tier,
    startLine: lineAt(content, map(p)),
  }));
}

/** Whole-line matching with a per-line comparison key; returns the hits in LF-content offsets. */
function lineHits(
  lfContent: string,
  lfOld: string,
  key: (line: string) => string,
): { starts: number[]; ends: number[]; indent: IndentInfo[] } | undefined {
  const rawOld = lfOld.split("\n");
  let lo = 0;
  let hi = rawOld.length;
  while (lo < hi && rawOld[lo]!.trim() === "") lo++;
  while (hi > lo && rawOld[hi - 1]!.trim() === "") hi--;
  const oldLines = rawOld.slice(lo, hi);
  if (oldLines.length === 0) return undefined;
  const lines = lfContent.split("\n");
  const offsets: number[] = [];
  let pos = 0;
  for (const l of lines) {
    offsets.push(pos);
    pos += l.length + 1;
  }
  const keys = oldLines.map(key);
  const oldIndent = oldLines[0]!.match(/^[ \t]*/)?.[0] ?? "";
  const out = { starts: [] as number[], ends: [] as number[], indent: [] as IndentInfo[] };
  for (let i = 0; i + oldLines.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (key(lines[i + j]!) !== keys[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const last = i + oldLines.length - 1;
    out.starts.push(offsets[i]!);
    out.ends.push(offsets[last]! + lines[last]!.length);
    out.indent.push({
      oldIndent,
      actIndent: lines[i]!.match(/^[ \t]*/)?.[0] ?? "",
      lead: lo,
      trail: rawOld.length - hi,
    });
  }
  return out;
}

function nearestLines(lfContent: string, oldText: string): { hint?: string; hintLines?: number[] } {
  const target = toLF(oldText)
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (!target) return {};
  const grams = (s: string): Set<string> => {
    const g = new Set<string>();
    const t = s.slice(0, 200).toLowerCase();
    if (t.length < 2) g.add(t);
    for (let i = 0; i + 2 <= t.length; i++) g.add(t.slice(i, i + 2));
    return g;
  };
  const tg = grams(target);
  const lines = lfContent.split("\n");
  const scored: { n: number; score: number }[] = [];
  for (let i = 0; i < lines.length && i < 50000; i++) {
    const t = lines[i]!.trim();
    if (t === "") continue;
    const g = grams(t);
    let common = 0;
    for (const x of g) if (tg.has(x)) common++;
    const score = (2 * common) / (g.size + tg.size);
    if (score >= 0.5) scored.push({ n: i + 1, score });
  }
  if (scored.length === 0) return {};
  scored.sort((a, b) => b.score - a.score || a.n - b.n);
  const top = scored.slice(0, 3).sort((a, b) => a.n - b.n);
  return {
    hintLines: top.map((s) => s.n),
    hint: top.map((s) => `${s.n}: ${lines[s.n - 1]!.slice(0, 160)}`).join("\n"),
  };
}

/**
 * Locates `oldText` in `content`. One entry per hit when `replaceAll` is set and the deciding tier
 * allows it; otherwise exactly one entry: the match, or the reason there is none. Never applies a
 * guess: ambiguity and absence are errors.
 */
export function matchEdit(content: string, oldText: string, opts: MatchOptions = {}): MatchResult[] {
  const replaceAll = opts.replaceAll === true;
  if (oldText === "") return [{ ok: false, reason: "not_found" }];

  const exact = findAll(content, oldText);
  if (exact.length > 0) return decide("exact", content, exact, oldText.length, undefined, replaceAll);

  const lf = toLF(content);
  const lfOld = toLF(oldText);
  const origOf = lfToOriginal(content);

  if (lf !== content || lfOld !== oldText) {
    const hits = findAll(lf, lfOld);
    if (hits.length > 0) return decide("lf", content, hits, lfOld.length, origOf, replaceAll);
  }

  const foldedContent = foldTypographic(lf);
  const foldedOld = foldTypographic(lfOld);
  if (foldedContent !== lf || foldedOld !== lfOld) {
    const hits = findAll(foldedContent, foldedOld);
    if (hits.length > 0) return decide("typographic", content, hits, foldedOld.length, origOf, replaceAll);
  }

  for (const [tier, key] of [
    ["trailing-ws", (l: string) => l.trimEnd()],
    ["indent", (l: string) => l.trim()],
  ] as const) {
    const found = lineHits(lf, lfOld, key);
    if (!found || found.starts.length === 0) continue;
    const lines = found.starts.map((s) => lineAt(content, origOf(s)));
    if (found.starts.length > 1) return [{ ok: false, reason: "ambiguous", tier, lines }];
    return [
      {
        ok: true,
        start: origOf(found.starts[0]!),
        end: origOf(found.ends[0]!),
        tier,
        startLine: lines[0]!,
        indent: found.indent[0]!,
      },
    ];
  }

  return [{ ok: false, reason: "not_found", ...nearestLines(lf, oldText) }];
}

function reindentLines(newLines: string[], oldIndent: string, actIndent: string): string {
  if (actIndent === oldIndent) return newLines.join("\n");
  if (actIndent.startsWith(oldIndent)) {
    const extra = actIndent.slice(oldIndent.length);
    return newLines.map((l) => (l.trim() === "" ? l : extra + l)).join("\n");
  }
  if (oldIndent.startsWith(actIndent)) {
    const drop = oldIndent.length - actIndent.length;
    const dropPrefix = oldIndent.slice(0, drop);
    return newLines
      .map((l) => {
        if (l.trim() === "") return l;
        if (l.startsWith(dropPrefix)) return l.slice(drop);
        return l.replace(/^[ \t]+/, (ws) => ws.slice(Math.min(drop, ws.length)));
      })
      .join("\n");
  }
  // Tab vs spaces (or mixed indent styles): swap the leading block indent to the file's style.
  return newLines
    .map((l) => {
      if (l.trim() === "") return l;
      if (oldIndent !== "" && l.startsWith(oldIndent)) return actIndent + l.slice(oldIndent.length);
      return l;
    })
    .join("\n");
}

/**
 * The LF-form text that replaces a match. Whole-line tiers drop the same blank edge lines from
 * `newText` that were dropped from `oldText` (so `"  a();\n"` -> `"  b();\n"` adds no blank line),
 * and the indent tier re-indents the block to the matched lines' indentation.
 */
export function replacementFor(newText: string, match: Extract<MatchResult, { ok: true }>): string {
  const newLF = toLF(newText);
  const info = match.indent;
  if (!info) return newLF;
  const newLines = newLF.split("\n");
  let lead = info.lead;
  while (lead > 0 && newLines.length > 0 && newLines[0]!.trim() === "") {
    newLines.shift();
    lead--;
  }
  let trail = info.trail;
  while (trail > 0 && newLines.length > 0 && newLines[newLines.length - 1]!.trim() === "") {
    newLines.pop();
    trail--;
  }
  return reindentLines(newLines, info.oldIndent, info.actIndent);
}
