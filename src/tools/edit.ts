import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import { atomicWriteFile, decodeUtf8Strict, withPathLock } from "../core/fs-safe";
import { hashContent, type FileStateStore } from "../core/file-state";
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
  startAnchor: Type.Optional(Type.String({ description: "Optional anchored start line tag (`<line>#<hash>`) when [edit] anchors is enabled." })),
  endAnchor: Type.Optional(Type.String({ description: "Optional anchored end line tag (`<line>#<hash>`) when [edit] anchors is enabled." })),
});

export function lineAnchor(lineNum: number, lineText: string): string {
  const hash = createHash("sha1").update(lineText.replace(/\r$/, "")).digest("hex").slice(0, 4);
  return `${lineNum}#${hash}`;
}

function countRedactedMarkers(text: string): number {
  return (text.match(/\[REDACTED(?::[A-Z0-9_.-]+)?\]/g) ?? []).length;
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

/** The read-modify-write of one edit; callers hold the path lock so parallel edits to a file both land. */
async function applyEdit(
  abs: string,
  pairs: EditPair[],
  isMulti: boolean,
  replaceAll: boolean,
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
        return errorResult(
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
      return errorResult(msg, { matches: n, ...(isMulti ? { editIndex: i } : {}), reason: "ambiguous", lines: first.lines });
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
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.start < sorted[i - 1]!.end) {
      return errorResult(`Edits overlap in ${abs} (edit at character ${sorted[i]!.start}); nothing was written.`);
    }
  }
  let updated = content;
  for (const r of [...sorted].reverse()) {
    updated = updated.slice(0, r.start) + r.diffNew + updated.slice(r.end);
  }
  if (countRedactedMarkers(updated) > countRedactedMarkers(content)) {
    return errorResult(`Refused to write a new [REDACTED:...] placeholder into ${abs}; provide the real content instead.`);
  }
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
    `Edited ${abs}: applied ${cleanPairs.length} replacements${sorted.length > cleanPairs.length ? ` (${sorted.length} occurrences)` : ""}${tierNote(sorted.map((r) => r.tier))}. Nothing else changed.\n${snippet}`,
    {
      path: abs,
      editsApplied: cleanPairs.length,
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

export function createEditTool(options: { cwd: string; fileState?: FileStateStore; diffPreviewLines?: number; anchors?: boolean }): Tool {
  const failures = new Map<string, number>();
  return {
    name: "edit",
    description:
      "Replace text in a file. oldText must match exactly once; if not found it is retried, strictest first, ignoring line endings, " +
      "curly quotes/dashes, trailing whitespace, then indentation (the first tier that hits decides; several hits are an error). " +
      "replaceAll replaces every exact occurrence. Or pass edits[] for several all-or-nothing replacements matched against the original file. Line endings are preserved.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("edit", schema, params);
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
    async preview(params): Promise<ToolPreview | undefined> {
      const v = validate("edit", schema, params);
      if (!v.ok) return undefined;
      const checked = validatePairs(v.value);
      if (!checked.ok) return undefined;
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
      const content = dec.text;
      const ranges: { start: number; end: number; rep: string }[] = [];
      for (const pair of checked.pairs) {
        if (pair.oldText === "") return undefined;
        const results = matchEdit(content, pair.oldText, { replaceAll: v.value.replaceAll === true });
        if (!results[0]?.ok) return undefined;
        for (const m of results) {
          if (m.ok) ranges.push({ start: m.start, end: m.end, rep: replacementFor(pair.newText, m) });
        }
      }
      const sorted = [...ranges].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) if (sorted[i]!.start < sorted[i - 1]!.end) return undefined;
      let updated = content;
      for (const r of [...sorted].reverse()) updated = updated.slice(0, r.start) + r.rep + updated.slice(r.end);
      const d = buildUnifiedDiff(abs, content, updated, { maxLines: options.diffPreviewLines ?? 200 });
      return { diff: d.diff, files: [abs], truncated: d.truncated };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("edit", schema, params);
      if (!v.ok) return errorResult(v.error);
      const abs = resolvePath(options.cwd, v.value.path);
      if (options.anchors && v.value.startAnchor && v.value.newText !== undefined) {
        const mStart = /^(\d+)#([0-9a-f]{4})$/i.exec(v.value.startAnchor.trim());
        const mEnd = v.value.endAnchor ? /^(\d+)#([0-9a-f]{4})$/i.exec(v.value.endAnchor.trim()) : mStart;
        if (!mStart || !mEnd) return errorResult("Invalid anchor format; expected `<line>#<4-hex>`.");
        const startLine = Number(mStart[1]);
        const endLine = Number(mEnd[1]);
        if (startLine < 1 || endLine < startLine) return errorResult("Invalid anchor line range.");
        return withPathLock(abs, async () => {
          let raw: Buffer;
          let st;
          try {
            st = await stat(abs);
            raw = await readFile(abs);
          } catch (e) {
            return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
          }
          const dec = decodeUtf8Strict(raw);
          if (!dec.ok) return errorResult(`${abs} is not valid UTF-8.`);
          let partlyRead = false;
          if (options.fileState) {
            const status = options.fileState.check(abs, { mtimeMs: st.mtimeMs, size: st.size, hash: hashContent(raw) });
            const problem = fileStateProblem(status, abs, "edit");
            if (problem) return errorResult(problem, { reason: "file_state", status });
            partlyRead = status === "partial";
          }
          const lines = dec.text.split("\n");
          if (endLine > lines.length) return errorResult(`Anchor end line ${endLine} is beyond EOF (${lines.length}).`);
          if (lineAnchor(startLine, lines[startLine - 1]!) !== `${startLine}#${mStart[2]!.toLowerCase()}`) {
            return errorResult(`Stale startAnchor ${v.value.startAnchor}; re-read the file.`);
          }
          if (lineAnchor(endLine, lines[endLine - 1]!) !== `${endLine}#${mEnd[2]!.toLowerCase()}`) {
            return errorResult(`Stale endAnchor ${v.value.endAnchor ?? v.value.startAnchor}; re-read the file.`);
          }
          const oldSlice = lines.slice(startLine - 1, endLine).join("\n");
          return applyEdit(abs, [{ oldText: oldSlice, newText: v.value.newText! }], false, false, options.fileState).then((res) =>
            partlyRead ? res : res,
          );
        });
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

      const result = await withPathLock(abs, () =>
        applyEdit(abs, pairs, v.value.edits !== undefined, v.value.replaceAll === true, options.fileState),
      );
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
