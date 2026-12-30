// Unified diff generator for permission previews (F1-01) and `apply_patch`.
// Zero dependencies; bounded output so huge edits never flood approval prompts.
//
// Every hunk of every file is shown. When the whole diff does not fit in `maxLines`, the room is shared
// between the hunks, a cut hunk keeps removed AND added lines, and every omission says how many lines
// (and how many added and removed) it hides.

import { AbiReader, AbiWriter, callComputeWasm, encodeUtf8, hasLoneSurrogate } from "../shared/compute-wasm";
import { stripTerminalControls } from "../shared/terminal-text";

export interface UnifiedDiffResult {
  diff: string;
  truncated: boolean;
}

export interface DiffOptions {
  /** Upper bound for the number of output lines, over all files and hunks. */
  maxLines?: number;
  /** A longer line is cut in the middle. Default 2,000. */
  maxLineChars?: number;
  contextLines?: number;
  /** Masks secrets in one line; applied before long lines are cut, so a secret is never cut in half. */
  redact?: ((text: string) => string) | undefined;
}

export interface DiffFile {
  label: string;
  oldText: string;
  newText: string;
  /** The file does not exist yet. */
  created?: boolean;
  /** The file is removed. */
  deleted?: boolean;
  /** One line said under the header (a binary file, a text too big to compare, ...). */
  note?: string | undefined;
}

/** A change script longer than this is not searched for: the changed region is shown as removed + added. */
const MAX_EDIT_DISTANCE = 2000;
/** Also the limit built into the compiled kernel: another one is applied by the code below instead. */
const MAX_LINE_CHARS = 2000;
/** The least a cut hunk needs: a removed line, an added line and the markers between them. */
const MIN_HUNK_LINES = 4;

type Kind = " " | "-" | "+";

interface Op {
  kind: Kind;
  text: string;
}

interface Hunk {
  header: string;
  lines: Op[];
}

interface Section {
  header: string[];
  hunks: Hunk[];
}

/** One hunk of one file, or a file that has none. */
interface Item {
  section: Section;
  hunk?: Hunk;
}

function splitForDiff(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Myers' shortest edit script, or `undefined` when it is longer than `MAX_EDIT_DISTANCE`. */
function myers(a: readonly string[], b: readonly string[]): Op[] | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  // trace[d] is `v` as it was before step d, for the diagonals -d-1 .. d+1.
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace);
    }
  }
  return undefined;
}

function backtrack(a: readonly string[], b: readonly string[], trace: readonly Int32Array[]): Op[] {
  const ops: Op[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const seen = trace[d]!;
    const at = (k: number): number => seen[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = d === 0 ? 0 : prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push({ kind: " ", text: a[x - 1]! });
      x--;
      y--;
    }
    if (d > 0) ops.push(x === prevX ? { kind: "+", text: b[y - 1]! } : { kind: "-", text: a[x - 1]! });
    x = prevX;
    y = prevY;
  }
  return ops.reverse();
}

/** Within each run of changes, removed lines come before added ones. */
function groupChanges(ops: readonly Op[]): Op[] {
  const out: Op[] = [];
  let removed: Op[] = [];
  let added: Op[] = [];
  const flush = (): void => {
    for (const op of removed) out.push(op);
    for (const op of added) out.push(op);
    removed = [];
    added = [];
  };
  for (const op of ops) {
    if (op.kind === "-") removed.push(op);
    else if (op.kind === "+") added.push(op);
    else {
      flush();
      out.push(op);
    }
  }
  flush();
  return out;
}

function hunksOf(a: readonly string[], b: readonly string[], context: number): Hunk[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  if (start === endA && start === endB) return [];

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle =
    myers(midA, midB) ?? [...midA.map((text): Op => ({ kind: "-", text })), ...midB.map((text): Op => ({ kind: "+", text }))];
  // Only the context around the changed span is carried; `skipped` lines of both sides come before it.
  const skipped = Math.max(0, start - context);
  const around = (lines: readonly string[]): Op[] => lines.map((text): Op => ({ kind: " ", text }));
  const ops = groupChanges([...around(a.slice(skipped, start)), ...middle, ...around(a.slice(endA, endA + context))]);

  const hunks: Hunk[] = [];
  let aBefore = skipped;
  let bBefore = skipped;
  let counted = 0; // ops already counted into aBefore / bBefore
  const countUpTo = (end: number): void => {
    for (; counted < end; counted++) {
      if (ops[counted]!.kind !== "+") aBefore++;
      if (ops[counted]!.kind !== "-") bBefore++;
    }
  };
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind === " ") continue;
    const from = Math.max(counted, i - context);
    let last = i;
    for (let j = i + 1; j < ops.length && j - last <= 2 * context + 1; j++) if (ops[j]!.kind !== " ") last = j;
    const to = Math.min(ops.length, last + context + 1);
    const lines = ops.slice(from, to);
    countUpTo(from);
    const aLen = lines.filter((l) => l.kind !== "+").length;
    const bLen = lines.filter((l) => l.kind !== "-").length;
    hunks.push({
      header: `@@ -${aLen > 0 ? aBefore + 1 : aBefore},${aLen} +${bLen > 0 ? bBefore + 1 : bBefore},${bLen} @@`,
      lines,
    });
    countUpTo(to);
    i = to - 1;
  }
  return hunks;
}

/** A line too long to show is cut in the middle, and says how much it hides. */
function capLine(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor((max * 3) / 4);
  const tail = Math.floor((max * 3) / 20);
  const hidden = text.length - head - tail;
  return `${text.slice(0, head)} … (${hidden} characters not shown) … ${text.slice(text.length - tail)}`;
}

function sectionOf(file: DiffFile, opts: DiffOptions): Section {
  const label = stripTerminalControls(file.label);
  const header = [file.created ? "--- /dev/null" : `--- a/${label}`, file.deleted ? "+++ /dev/null" : `+++ b/${label}`];
  if (file.note !== undefined) header.push(file.note);
  const hunks = hunksOf(splitForDiff(file.oldText), splitForDiff(file.newText), opts.contextLines ?? 3);
  if (hunks.length === 0 && file.note === undefined) {
    if (file.created || file.deleted) header.push("(empty file)");
    else header.push(file.oldText !== file.newText ? "(only line endings or the final newline differ)" : "(no textual changes)");
  }
  // Lines are masked here: after the comparison (which needs the real text) and before any cut.
  const max = opts.maxLineChars ?? MAX_LINE_CHARS;
  const shown = (text: string): string => capLine(opts.redact ? opts.redact(text) : text, max);
  return {
    header,
    hunks: hunks.map((h) => ({ header: h.header, lines: h.lines.map((l) => ({ kind: l.kind, text: shown(l.text) })) })),
  };
}

const rendered = (line: Op): string => `${line.kind}${line.text}`;

function counts(lines: readonly Op[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of lines) {
    if (l.kind === "+") added++;
    else if (l.kind === "-") removed++;
  }
  return { added, removed };
}

function omission(lines: readonly Op[]): string {
  const { added, removed } = counts(lines);
  const detail = added + removed > 0 ? ` (+${added} -${removed})` : "";
  return `… ${lines.length} more line${lines.length === 1 ? "" : "s"}${detail}`;
}

/** `count` of the indices: the first half from the start, the rest from the end. */
function headAndTail(indices: readonly number[], count: number): number[] {
  if (count >= indices.length) return [...indices];
  if (count <= 0) return [];
  const tail = Math.floor(count / 2);
  return [...indices.slice(0, count - tail), ...indices.slice(indices.length - tail)];
}

/** One hunk's body in at most `quota` lines. Added lines are never all left out. */
function cutHunk(lines: readonly Op[], quota: number): string[] {
  if (lines.length <= quota) return lines.map(rendered);
  const of = (kind: Kind): number[] => lines.flatMap((l, i) => (l.kind === kind ? [i] : []));
  const added = of("+");
  const removed = of("-");
  const same = of(" ");
  for (let keep = Math.max(1, quota - 1); ; keep--) {
    const takeAdded = Math.min(added.length, Math.max(Math.ceil(keep / 2), keep - removed.length));
    const takeRemoved = Math.min(removed.length, keep - takeAdded);
    const kept = new Set([
      ...headAndTail(added, takeAdded),
      ...headAndTail(removed, takeRemoved),
      ...same.slice(0, keep - takeAdded - takeRemoved),
    ]);
    const out: string[] = [];
    let hidden: Op[] = [];
    const flush = (): void => {
      if (hidden.length > 0) out.push(omission(hidden));
      hidden = [];
    };
    lines.forEach((line, i) => {
      if (!kept.has(i)) return void hidden.push(line);
      flush();
      out.push(rendered(line));
    });
    flush();
    if (out.length <= quota || keep <= 1) return out;
  }
}

function render(sections: readonly Section[], maxLines: number): UnifiedDiffResult {
  const whole: string[] = [];
  for (const s of sections) {
    for (const line of s.header) whole.push(line);
    for (const h of s.hunks) {
      whole.push(h.header);
      for (const line of h.lines) whole.push(rendered(line));
    }
  }
  if (whole.length <= maxLines) return { diff: whole.join("\n"), truncated: false };

  // What fits at all, in order (with a line kept for the footer and one for what does not fit). A file
  // without hunks (a binary or empty one) is one item with its header only.
  const all = sections.flatMap((section): Item[] =>
    section.hunks.length > 0 ? section.hunks.map((hunk) => ({ section, hunk })) : [{ section }],
  );
  const shown: Item[] = [];
  const least = (hunk: Hunk | undefined): number => (hunk ? 1 + Math.min(hunk.lines.length, MIN_HUNK_LINES) : 0);
  const opened = new Set<Section>();
  let room = maxLines - 2;
  for (const item of all) {
    const cost = (opened.has(item.section) ? 0 : item.section.header.length) + least(item.hunk);
    if (cost > room) break;
    room -= cost;
    opened.add(item.section);
    shown.push(item);
  }

  // Share the body lines: small hunks are shown whole, what they do not need goes to the large ones.
  const bySize = shown.flatMap((s) => (s.hunk ? [s.hunk] : [])).sort((x, y) => x.lines.length - y.lines.length);
  let body = room + bySize.reduce((n, hunk) => n + least(hunk) - 1, 0);
  const quota = new Map<Hunk, number>();
  bySize.forEach((hunk, i) => {
    const q = Math.min(hunk.lines.length, Math.floor(body / (bySize.length - i)));
    quota.set(hunk, q);
    body -= q;
  });

  const out: string[] = [];
  let open: Section | undefined;
  for (const { section, hunk } of shown) {
    if (section !== open) out.push(...section.header);
    open = section;
    if (hunk) out.push(hunk.header, ...cutHunk(hunk.lines, quota.get(hunk)!));
  }
  const hidden = all.slice(shown.length);
  if (hidden.length > 0) {
    const hunks = hidden.flatMap((item) => (item.hunk ? [item.hunk] : []));
    const lines = hunks.flatMap((h) => h.lines);
    const files = new Set(hidden.map((item) => item.section).filter((section) => !opened.has(section))).size;
    out.push(
      `${omission(lines)} in ${hunks.length} more hunk${hunks.length === 1 ? "" : "s"}, not shown` +
        (files > 0 ? ` (${files} more file${files === 1 ? "" : "s"})` : ""),
    );
  }
  const total = counts(all.flatMap((item) => item.hunk?.lines ?? []));
  out.push(`… diff cut to fit: ${total.added} added and ${total.removed} removed lines in total`);
  return { diff: out.join("\n"), truncated: true };
}

function buildPatchDiffTs(files: readonly DiffFile[], opts: DiffOptions = {}): UnifiedDiffResult {
  return render(
    files.map((f) => sectionOf(f, opts)),
    Math.max(10, opts.maxLines ?? 200),
  );
}

function decodeDiffResult(bytes: Uint8Array): UnifiedDiffResult {
  const r = new AbiReader(bytes);
  const truncated = r.u8() !== 0;
  const diff = r.restStr();
  return { diff, truncated };
}

function decodeSections(bytes: Uint8Array): Section[] {
  const r = new AbiReader(bytes);
  const secCount = r.u32();
  const sections: Section[] = [];
  for (let s = 0; s < secCount; s++) {
    const hdrCount = r.u32();
    const header: string[] = [];
    for (let h = 0; h < hdrCount; h++) header.push(r.lenStr());
    const hunkCount = r.u32();
    const hunks: Hunk[] = [];
    for (let k = 0; k < hunkCount; k++) {
      const hunkHeader = r.lenStr();
      const opCount = r.u32();
      const lines: Op[] = [];
      for (let o = 0; o < opCount; o++) {
        const kb = r.u8();
        const kind: Kind = kb === 45 ? "-" : kb === 43 ? "+" : " ";
        const text = r.lenStr();
        lines.push({ kind, text });
      }
      hunks.push({ header: hunkHeader, lines });
    }
    sections.push({ header, hunks });
  }
  return sections;
}

/** One diff over several files, with one line budget for all of them. */
export function buildPatchDiff(files: readonly DiffFile[], opts: DiffOptions = {}): UnifiedDiffResult {
  if ((opts.maxLineChars ?? MAX_LINE_CHARS) !== MAX_LINE_CHARS) return buildPatchDiffTs(files, opts);
  for (const f of files) {
    if (
      hasLoneSurrogate(f.label) ||
      hasLoneSurrogate(f.oldText) ||
      hasLoneSurrogate(f.newText) ||
      (f.note !== undefined && hasLoneSurrogate(f.note))
    ) {
      return buildPatchDiffTs(files, opts);
    }
  }
  const maxLines = Math.max(10, opts.maxLines ?? 200);
  const contextLines = Math.max(0, Math.floor(opts.contextLines ?? 3));
  const w = new AbiWriter(256 + files.length * 128);
  w.u32(maxLines);
  w.u32(contextLines);
  w.u32(files.length);
  let totalInputBytes = 0;
  for (const f of files) {
    const flags = (f.created ? 1 : 0) | (f.deleted ? 2 : 0) | (f.note !== undefined ? 4 : 0);
    w.u8(flags);
    const labelBytes = encodeUtf8(stripTerminalControls(f.label));
    const oldBytes = encodeUtf8(f.oldText);
    const newBytes = encodeUtf8(f.newText);
    totalInputBytes += labelBytes.length + oldBytes.length + newBytes.length;
    w.lenBytes(labelBytes);
    w.lenBytes(oldBytes);
    w.lenBytes(newBytes);
    if (f.note !== undefined) w.lenStr(f.note);
  }
  const payload = w.finish();
  const estOutCap = Math.max(4096, Math.min(256 * 1024, totalInputBytes + files.length * 256));

  if (opts.redact === undefined) {
    const res = callComputeWasm("karsa_diff_patch", payload, estOutCap, decodeDiffResult);
    return res ?? buildPatchDiffTs(files, opts);
  }

  const sections = callComputeWasm("karsa_diff_hunks", payload, Math.max(4096, totalInputBytes * 2 + 512), decodeSections);
  if (!sections) return buildPatchDiffTs(files, opts);

  const rw = new AbiWriter(Math.max(512, totalInputBytes + 256));
  rw.u32(maxLines);
  rw.u8(1); // apply capLine after redact
  rw.u32(sections.length);
  for (const sec of sections) {
    rw.u32(sec.header.length);
    for (const hl of sec.header) rw.lenStr(hl);
    rw.u32(sec.hunks.length);
    for (const hk of sec.hunks) {
      rw.lenStr(hk.header);
      rw.u32(hk.lines.length);
      for (const op of hk.lines) {
        const redacted = opts.redact(op.text);
        if (hasLoneSurrogate(redacted)) return buildPatchDiffTs(files, opts);
        rw.u8(op.kind.charCodeAt(0));
        rw.lenStr(redacted);
      }
    }
  }
  const res = callComputeWasm("karsa_diff_render", rw.finish(), estOutCap, decodeDiffResult);
  return res ?? buildPatchDiffTs(files, opts);
}

/** A unified diff between `oldText` and `newText`, capped at `maxLines` over all hunks. */
export function buildUnifiedDiff(fileLabel: string, oldText: string, newText: string, opts: DiffOptions = {}): UnifiedDiffResult {
  return buildPatchDiff([{ label: fileLabel, oldText, newText }], opts);
}
