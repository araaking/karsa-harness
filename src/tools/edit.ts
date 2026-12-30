import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import { atomicWriteFile, decodeUtf8Strict, withPathLock } from "../core/fs-safe";
import { hashContent, type FileStateStore } from "../core/file-state";
import { countRedactedPlaceholders } from "../core/secret-redact";
import type { Tool, ToolDescription, ToolPreview, ToolResult } from "../core/types";
import { matchEdit, replacementFor, toLF, type Tier } from "./edit-match";
import { buildUnifiedDiff } from "./unified-diff";
import { errnoCode, errorMessage } from "../shared/errors";
import {
  capDiffText,
  errorResult,
  fileStateProblem,
  looksBinary,
  recordOwnWrite,
  resolvePath,
  StaleFileError,
  staleGuard,
  summaryPath,
  textResult,
  validate,
} from "./util";

const MAX_FILE_BYTES = 64 * 1024 * 1024;

const pairSchema = Type.Object({
  oldText: Type.String({ description: "Text to replace. Must match exactly once (unless replaceAll)." }),
  newText: Type.String({ description: "Replacement text." }),
});

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to edit (absolute, or relative to the working directory)." }),
  oldText: Type.Optional(Type.String({ description: "Text to replace (single-edit form)." })),
  newText: Type.Optional(Type.String({ description: "Replacement text (single-edit form)." })),
  edits: Type.Optional(
    Type.Array(pairSchema, {
      description: "Several replacements in one call, matched against the original file, all-or-nothing.",
    }),
  ),
  replaceAll: Type.Optional(
    Type.Boolean({ description: "Replace every occurrence (exact, line-ending or typographic matches only) instead of requiring one." }),
  ),
});

const anchoredSchema = Type.Object({
  ...schema.properties,
  startAnchor: Type.Optional(
    Type.String({ description: "Instead of oldText: the `<line>#<hash>` tag `read` shows on the first line to replace." }),
  ),
  endAnchor: Type.Optional(Type.String({ description: "Tag of the last line to replace (default: startAnchor)." })),
});

const ANCHOR_HELP =
  " Or pass startAnchor (and endAnchor for a range), the `<line>#<hash>` tags `read` shows, with newText: exactly those lines are replaced (empty newText removes them).";

export function lineAnchor(lineNum: number, lineText: string): string {
  const hash = createHash("sha1").update(lineText.replace(/^\uFEFF/, "").replace(/\r$/, "")).digest("hex").slice(0, 4);
  return `${lineNum}#${hash}`;
}

interface EditPair {
  oldText: string;
  newText: string;
}

function validatePairs(v: { oldText?: string; newText?: string; edits?: EditPair[] }): { ok: true; pairs: EditPair[] } | { ok: false; error: string } {
  const single = v.oldText !== undefined || v.newText !== undefined;
  const multi = v.edits !== undefined;
  if (single && multi) return { ok: false, error: "Invalid parameters for edit: give either oldText+newText or edits[], not both." };
  if (!single && !multi) return { ok: false, error: "Invalid parameters for edit: give oldText+newText or edits[]." };
  if (multi) {
    if (v.edits!.length === 0) return { ok: false, error: "Invalid parameters for edit: edits[] must not be empty." };
    if (v.edits!.length > 50) return { ok: false, error: "Invalid parameters for edit: edits[] has too many entries (max 50)." };
    return { ok: true, pairs: v.edits! };
  }
  if (v.oldText === undefined || v.newText === undefined) {
    return { ok: false, error: "Invalid parameters for edit: oldText and newText must both be given." };
  }
  return { ok: true, pairs: [{ oldText: v.oldText, newText: v.newText }] };
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

const TIER_LABEL: Record<Tier, string> = {
  exact: "exact",
  lf: "line-ending-insensitive",
  typographic: "typographic",
  "trailing-ws": "trailing-whitespace-insensitive",
  indent: "indent-insensitive",
};

function lineList(lines: number[]): string {
  const shown = lines.slice(0, 8).join(", ");
  return lines.length > 8 ? `${shown}, ...` : shown;
}

/** A few lines around the first edit of the updated file, so the model can check the result without a `read`. */
function contextSnippet(updated: string, startLine: number, addedLines: number): string {
  const lines = updated.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const total = lines.length;
  const first = Math.max(1, startLine - 3);
  const last = Math.min(total, startLine + Math.max(addedLines, 1) - 1 + 3, first + 11);
  const body: string[] = [];
  for (let n = first; n <= last; n++) body.push(`${n}: ${lines[n - 1]!.slice(0, 200)}`);
  return `Context after the edit (lines ${first}-${last} of ${total}):\n${body.join("\n")}`;
}

interface Range {
  start: number;
  end: number;
  tier: Tier;
  startLine: number;
  diffOld: string;
  diffNew: string;
  pair: number;
}

/** How the file ends its lines: the majority, and what a text replacing a given region takes. */
function lineEndings(content: string) {
  const crlfCount = (content.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (content.match(/(?<!\r)\n/g) ?? []).length;
  const crlf = crlfCount > lfOnlyCount;
  /**
   * Whether text replacing content[start, end) is written with CRLF: the region's own endings win, a
   * single-line region takes the ending of the line it sits on, and only an undecided case (a tie, or
   * a last line without an ending) falls back to the file majority. So an LF-only region inside a
   * CRLF-majority file keeps LF instead of gaining CRLF.
   */
  const crlfAt = (start: number, end: number): boolean => {
    const region = content.slice(start, end);
    const c = (region.match(/\r\n/g) ?? []).length;
    const l = (region.match(/(?<!\r)\n/g) ?? []).length;
    if (c + l > 0) return c === l ? crlf : c > l;
    const nl = content.indexOf("\n", end);
    if (nl !== -1) return nl > 0 && content[nl - 1] === "\r";
    return crlf;
  };
  const fromLFAt = (s: string, start: number, end: number) => (crlfAt(start, end) ? s.replace(/\n/g, "\r\n") : s);
  return { crlf, fromLFAt };
}

type Planned = { ok: true; updated: string; sorted: Range[] } | { ok: false; result: ToolResult };

const refused = (text: string, details?: unknown): Planned => ({ ok: false, result: errorResult(text, details) });

/** Applies non-overlapping ranges of the original content; refuses a newly written redaction marker. */
function spliceRanges(abs: string, content: string, ranges: Range[]): Planned {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.start < sorted[i - 1]!.end) {
      return refused(`Edits overlap in ${abs} (edit at character ${sorted[i]!.start}); nothing was written.`);
    }
  }
  let updated = content;
  for (const r of [...sorted].reverse()) {
    updated = updated.slice(0, r.start) + r.diffNew + updated.slice(r.end);
  }
  if (countRedactedPlaceholders(updated) > countRedactedPlaceholders(content)) {
    return refused(`Refused to write a new [REDACTED:...] placeholder into ${abs}; provide the real content instead.`);
  }
  return { ok: true, updated, sorted };
}

/** The new content of an oldText/newText edit, without writing: `execute` and `preview` both use it. */
function planEdit(abs: string, content: string, bom: boolean, pairs: EditPair[], isMulti: boolean, replaceAll: boolean): Planned {
  const { fromLFAt } = lineEndings(content);
  const stripBom = (p: EditPair): EditPair =>
    bom
      ? {
          oldText: p.oldText.startsWith("\uFEFF") ? p.oldText.slice(1) : p.oldText,
          newText: p.newText.startsWith("\uFEFF") ? p.newText.slice(1) : p.newText,
        }
      : p;

  // Every pair is matched against the ORIGINAL content; offsets are original offsets, so the lines
  // that are not edited keep their bytes (mixed line endings included).
  const cleanPairs = pairs.map(stripBom);
  const ranges: Range[] = [];
  for (const [i, pair] of cleanPairs.entries()) {
    const prefix = isMulti ? `Edit ${i + 1}: ` : "";
    const suffix = isMulti ? " Nothing was written." : "";
    const results = matchEdit(content, pair.oldText, { replaceAll });
    const first = results[0]!;
    if (!first.ok) {
      if (first.reason === "not_found") {
        return refused(
          `${prefix}oldText was not found in ${abs} (0 matches; tried exact, line-ending, typographic, trailing-whitespace and indent-insensitive matching). Check wording and whitespace.${suffix}`,
          {
            matches: 0,
            ...(isMulti ? { editIndex: i } : {}),
            reason: "not_found",
            ...(first.hint !== undefined ? { hint: first.hint, hintLines: first.hintLines } : {}),
          },
        );
      }
      const n = first.lines.length;
      const where = `lines ${lineList(first.lines)}`;
      const msg =
        first.tier === "exact"
          ? `${prefix}oldText matches ${n} places in ${abs} (${where}); it must match exactly once. Add surrounding context to make it unique, or pass replaceAll.${suffix}`
          : first.tier === "lf" || first.tier === "typographic"
            ? `${prefix}oldText matches ${n} places in ${abs} (${where}; ignoring ${first.tier === "lf" ? "line-ending" : "typographic"} differences); it must match exactly once. Add surrounding context to make it unique, or pass replaceAll.${suffix}`
            : `${prefix}oldText was not found exactly in ${abs}, and the ${TIER_LABEL[first.tier]} search found ${n} candidates (${where}); it must match exactly once. Add surrounding context to make it unique.${suffix}`;
      return refused(msg, { matches: n, ...(isMulti ? { editIndex: i } : {}), reason: "ambiguous", lines: first.lines });
    }
    for (const m of results) {
      if (!m.ok) continue;
      ranges.push({
        start: m.start,
        end: m.end,
        tier: m.tier,
        startLine: m.startLine,
        diffOld: content.slice(m.start, m.end),
        diffNew: fromLFAt(replacementFor(pair.newText, m), m.start, m.end),
        pair: i,
      });
    }
  }
  return spliceRanges(abs, content, ranges);
}

interface Anchored {
  startLine: number;
  endLine: number;
  startTag: string;
  endTag: string;
  newText: string;
}

/** The anchored form of the arguments: `undefined` when no anchor was given. */
function anchorsOf(v: {
  oldText?: string;
  newText?: string;
  edits?: EditPair[];
  replaceAll?: boolean;
  startAnchor?: string;
  endAnchor?: string;
}): Anchored | { error: string } | undefined {
  if (v.startAnchor === undefined && v.endAnchor === undefined) return undefined;
  if (v.startAnchor === undefined) return { error: "Invalid parameters for edit: endAnchor needs startAnchor." };
  if (v.oldText !== undefined || v.edits !== undefined || v.replaceAll === true) {
    return { error: "Invalid parameters for edit: give either anchors or oldText/edits/replaceAll, not both." };
  }
  if (v.newText === undefined) return { error: "Invalid parameters for edit: anchors need newText." };
  const startTag = v.startAnchor.trim().toLowerCase();
  const endTag = (v.endAnchor ?? v.startAnchor).trim().toLowerCase();
  const start = /^(\d+)#[0-9a-f]{4}$/.exec(startTag);
  const end = /^(\d+)#[0-9a-f]{4}$/.exec(endTag);
  if (!start || !end) return { error: "Invalid anchor format; expected `<line>#<4-hex>`." };
  const startLine = Number(start[1]);
  const endLine = Number(end[1]);
  if (startLine < 1 || endLine < startLine) return { error: "Invalid anchor line range." };
  return { startLine, endLine, startTag, endTag, newText: v.newText };
}

/**
 * The new content of an anchored edit: exactly the tagged lines are replaced, by their position, so
 * an equal line or block elsewhere in the file does not matter.
 */
function planAnchored(abs: string, content: string, a: Anchored): Planned {
  const lines = content.split("\n");
  const total = content === "" ? 0 : content.endsWith("\n") ? lines.length - 1 : lines.length;
  if (a.endLine > total) return refused(`Anchor end line ${a.endLine} is beyond EOF (${total}).`);
  if (lineAnchor(a.startLine, lines[a.startLine - 1]!) !== a.startTag) {
    return refused(`Stale startAnchor ${a.startTag}; re-read the file.`);
  }
  if (lineAnchor(a.endLine, lines[a.endLine - 1]!) !== a.endTag) {
    return refused(`Stale endAnchor ${a.endTag}; re-read the file.`);
  }
  const lengthOf = (from: number, to: number): number => lines.slice(from, to).reduce((n, l) => n + l.length + 1, 0);
  let start = lengthOf(0, a.startLine - 1);
  const lastStart = start + lengthOf(a.startLine - 1, a.endLine - 1);
  const last = lines[a.endLine - 1]!;
  let end = lastStart + last.length - (last.endsWith("\r") ? 1 : 0);
  let diffNew = "";
  if (a.newText === "") {
    // The lines go with their endings; a last line without one takes the ending before it.
    end = lastStart + last.length + 1;
    if (end > content.length) {
      end = content.length;
      if (start > 0) start -= content[start - 2] === "\r" ? 2 : 1;
    }
  } else {
    diffNew = lineEndings(content).fromLFAt(toLF(a.newText).replace(/\n$/, ""), start, end);
  }
  const diffOld = content.slice(start, end);
  if (diffOld === diffNew) return refused("newText equals the anchored lines; nothing to change.");
  return spliceRanges(abs, content, [{ start, end, tier: "exact", startLine: a.startLine, diffOld, diffNew, pair: 0 }]);
}

/** The read-modify-write of one edit; callers hold the path lock so parallel edits to a file both land. */
async function applyEdit(
  abs: string,
  plan: (content: string, bom: boolean) => Planned,
  isMulti: boolean,
  pairCount: number,
  fileState: FileStateStore | undefined,
): Promise<ToolResult> {
  let raw: Buffer;
  let fileStat: { mtimeMs: number; size: number };
  try {
    const s = await stat(abs);
    if (s.isDirectory()) return errorResult(`${abs} is a directory, not a file.`);
    if (s.size > MAX_FILE_BYTES) return errorResult(`${abs} is too large to edit (${s.size} bytes; limit ${MAX_FILE_BYTES}).`);
    raw = await readFile(abs);
    fileStat = s;
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return errorResult(`File not found: ${abs}`);
    return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
  }
  if (looksBinary(raw)) return errorResult(`${abs} looks like a binary file; edit only handles text.`);

  // Strict decode: a Latin-1 / Shift-JIS file would otherwise be rewritten with U+FFFD in place of its bytes.
  const decoded = decodeUtf8Strict(raw);
  if (!decoded.ok) {
    return errorResult(`${abs} is not valid UTF-8; edit refuses to rewrite it (use bash for binary-safe changes).`);
  }
  let partlyRead = false;
  if (fileState) {
    const status = fileState.check(abs, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, hash: hashContent(raw) });
    const problem = fileStateProblem(status, abs, "edit");
    if (problem) return errorResult(problem, { reason: "file_state", status });
    partlyRead = status === "partial";
  }
  const content = decoded.text;
  const bom = decoded.bom;

  const { crlf } = lineEndings(content);
  const planned = plan(content, bom);
  if (!planned.ok) return planned.result;
  const { updated, sorted } = planned;
  const finalText = (bom ? "\uFEFF" : "") + updated;
  try {
    await atomicWriteFile(abs, finalText, fileState ? { beforeRename: staleGuard(abs, fileState, "edit") } : {});
  } catch (e) {
    if (e instanceof StaleFileError) return errorResult(e.message, { reason: "file_state", status: "stale" });
    return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
  }
  if (fileState) await recordOwnWrite(fileState, abs, finalText, partlyRead);

  const fuzzyTier = (t: Tier) => (t === "indent" ? { fuzzy: "indent" as const } : {});
  const tierNote = (tiers: Tier[]): string => {
    const odd = [...new Set(tiers.filter((t) => t !== "exact" && t !== "lf"))];
    return odd.length === 0 ? "" : ` (${odd.map((t) => TIER_LABEL[t]).join(", ")} match)`;
  };
  const diffs = sorted.map((r) => {
    const o = capDiffText(r.diffOld);
    const nw = capDiffText(r.diffNew);
    return { path: abs, oldText: o.text, newText: nw.text, truncated: o.truncated || nw.truncated };
  });
  const applied = sorted.map((r) => ({
    startLine: r.startLine,
    removedLines: lineCount(toLF(r.diffOld)),
    addedLines: lineCount(toLF(r.diffNew)),
    tier: r.tier,
    ...fuzzyTier(r.tier),
  }));
  const firstRange = sorted[0]!;
  const snippet = contextSnippet(updated, firstRange.startLine, applied[0]!.addedLines);
  const anyIndent = sorted.some((r) => r.tier === "indent");

  if (!isMulti) {
    const removedLines = applied.reduce((n, a) => n + a.removedLines, 0);
    const addedLines = applied.reduce((n, a) => n + a.addedLines, 0);
    const removedChars = sorted.reduce((n, r) => n + r.diffOld.length, 0);
    const addedChars = sorted.reduce((n, r) => n + r.diffNew.length, 0);
    const note = tierNote(sorted.map((r) => r.tier));
    const head =
      sorted.length === 1
        ? `Edited ${abs}: replaced ${removedLines} line(s) with ${addedLines} line(s) at line ${firstRange.startLine}${note}.`
        : `Edited ${abs}: replaced ${sorted.length} occurrences (lines ${lineList(sorted.map((r) => r.startLine))})${note}.`;
    return textResult(`${head}\n${snippet}`, {
      path: abs,
      startLine: firstRange.startLine,
      removedLines,
      addedLines,
      removedChars,
      addedChars,
      lineEnding: crlf ? "crlf" : "lf",
      tier: firstRange.tier,
      ...(sorted.length > 1 ? { replacements: sorted.length } : {}),
      ...(anyIndent ? { fuzzy: "indent" as const } : {}),
      diff: diffs[0],
      ...(sorted.length > 1 ? { diffs } : {}),
    });
  }
  return textResult(
    `Edited ${abs}: applied ${pairCount} replacements${sorted.length > pairCount ? ` (${sorted.length} occurrences)` : ""}${tierNote(sorted.map((r) => r.tier))}. Nothing else changed.\n${snippet}`,
    {
      path: abs,
      editsApplied: pairCount,
      applied,
      lineEnding: crlf ? "crlf" : "lf",
      ...(anyIndent ? { fuzzy: "indent" as const } : {}),
      diffs,
      diff: diffs[0],
    },
  );
}

/** Enriches a match failure with what helps the model recover; the count is consecutive failures on that path. */
function withFailureHelp(r: ToolResult, failures: number): ToolResult {
  const d = r.details as { reason?: string; hint?: string; hintLines?: number[] } | undefined;
  if (!r.isError || !d || (d.reason !== "not_found" && d.reason !== "ambiguous")) return r;
  const first = r.content[0];
  if (!first || first.type !== "text") return r;
  let text = first.text;
  if (failures >= 2 && d.hint) text += `\nClosest lines in the file:\n${d.hint}`;
  else if (d.hintLines && d.hintLines.length > 0) text += `\nClosest lines: ${d.hintLines.join(", ")}.`;
  if (failures >= 4) text += `\nThis is failure ${failures} on this file in a row: read it again, or rewrite it with write.`;
  return { ...r, content: [{ type: "text", text }, ...r.content.slice(1)] };
}

export function createEditTool(options: { cwd: string; fileState?: FileStateStore; diffPreviewLines?: number; diffPreviewLineChars?: number; anchors?: boolean }): Tool {
  const failures = new Map<string, number>();
  const parameters = options.anchors ? anchoredSchema : schema;
  // Without anchors the schema has no anchor fields, and whatever is sent for them is ignored.
  const parse = (params: unknown) => validate("edit", parameters as typeof anchoredSchema, params);
  const anchored = (v: Parameters<typeof anchorsOf>[0]) => (options.anchors ? anchorsOf(v) : undefined);
  return {
    name: "edit",
    description:
      "Replace text in a file. oldText must match exactly once; if not found it is retried, strictest first, ignoring line endings, " +
      "curly quotes/dashes, trailing whitespace, then indentation (the first tier that hits decides; several hits are an error). " +
      "replaceAll replaces every exact occurrence. Or pass edits[] for several all-or-nothing replacements matched against the original file. Line endings are preserved." +
      (options.anchors ? ANCHOR_HELP : ""),
    parameters,
    describe(params): ToolDescription {
      const v = parse(params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      const n = v.ok && v.value.edits ? v.value.edits.length : 1;
      const { shown, detail } = summaryPath(resource);
      return {
        action: "edit",
        resource,
        summary: `Edit ${shown}${n > 1 ? ` (${n} replacements)` : ""}`,
        ...(detail ? { detail } : {}),
      };
    },
    async preview(params, _signal, redact): Promise<ToolPreview | undefined> {
      const v = parse(params);
      if (!v.ok) return undefined;
      const abs = resolvePath(options.cwd, v.value.path);
      let raw: Buffer;
      try {
        const s = await stat(abs);
        if (s.isDirectory() || s.size > MAX_FILE_BYTES) return undefined;
        raw = await readFile(abs);
      } catch {
        return undefined;
      }
      if (looksBinary(raw)) return undefined;
      const dec = decodeUtf8Strict(raw);
      if (!dec.ok) return undefined;
      // The same computation as `execute`, so what is approved is what gets written; an edit that
      // will be refused has no preview.
      const anchor = anchored(v.value);
      let planned: Planned;
      if (anchor) {
        if ("error" in anchor) return undefined;
        planned = planAnchored(abs, dec.text, anchor);
      } else {
        const checked = validatePairs(v.value);
        if (!checked.ok || checked.pairs.some((p) => p.oldText === "")) return undefined;
        planned = planEdit(abs, dec.text, dec.bom, checked.pairs, v.value.edits !== undefined, v.value.replaceAll === true);
      }
      if (!planned.ok) return undefined;
      const mark = dec.bom ? "\uFEFF" : "";
      const d = buildUnifiedDiff(abs, mark + dec.text, mark + planned.updated, { maxLines: options.diffPreviewLines, maxLineChars: options.diffPreviewLineChars, redact });
      return { diff: d.diff, files: [abs], truncated: d.truncated };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = parse(params);
      if (!v.ok) return errorResult(v.error);
      const abs = resolvePath(options.cwd, v.value.path);
      const anchor = anchored(v.value);
      if (anchor) {
        if ("error" in anchor) return errorResult(anchor.error);
        return withPathLock(abs, () => applyEdit(abs, (content) => planAnchored(abs, content, anchor), false, 1, options.fileState));
      }
      const checked = validatePairs(v.value);
      if (!checked.ok) return errorResult(checked.error);
      const pairs = checked.pairs;
      for (const [i, p] of pairs.entries()) {
        if (p.oldText === "") return errorResult(`Edit ${i + 1}: oldText must not be empty.`);
        if (p.oldText.replace(/\r\n/g, "\n") === p.newText.replace(/\r\n/g, "\n")) {
          return errorResult(`Edit ${i + 1}: oldText and newText are identical; nothing to change.`);
        }
      }

      const isMulti = v.value.edits !== undefined;
      const plan = (content: string, bom: boolean) => planEdit(abs, content, bom, pairs, isMulti, v.value.replaceAll === true);
      const result = await withPathLock(abs, () => applyEdit(abs, plan, isMulti, pairs.length, options.fileState));
      const reason = (result.details as { reason?: string } | undefined)?.reason;
      if (!result.isError) {
        failures.delete(abs);
        return result;
      }
      if (reason !== "not_found" && reason !== "ambiguous") return result;
      const n = (failures.get(abs) ?? 0) + 1;
      failures.set(abs, n);
      return withFailureHelp(result, n);
    },
  };
}
