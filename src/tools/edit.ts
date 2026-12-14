import { readFile, stat, writeFile } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { capDiffText, errnoCode, errorMessage, errorResult, looksBinary, resolvePath, textResult, validate } from "./util";

const MAX_FILE_BYTES = 64 * 1024 * 1024;

const pairSchema = Type.Object({
  oldText: Type.String({ description: "Exact text to replace. Must occur exactly once." }),
  newText: Type.String({ description: "Replacement text." }),
});

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to edit (absolute, or relative to the working directory)." }),
  oldText: Type.Optional(Type.String({ description: "Exact text to replace (single-edit form)." })),
  newText: Type.Optional(Type.String({ description: "Replacement text (single-edit form)." })),
  edits: Type.Optional(
    Type.Array(pairSchema, {
      description: "Several replacements in one call, matched against the original file, all-or-nothing.",
    }),
  ),
});

interface EditPair {
  oldText: string;
  newText: string;
}

/** Counts occurrences, overlapping ones included, so ambiguity is never hidden. */
function countMatches(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count++;
    from = i + 1;
  }
}

function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

function toLFWithMap(s: string): { lf: string; toOrig: number[] } {
  let lf = "";
  const toOrig: number[] = [];
  for (let i = 0; i < s.length; i++) {
    toOrig.push(i);
    if (s[i] === "\r" && s[i + 1] === "\n") {
      lf += "\n";
      i++;
    } else {
      lf += s[i]!;
    }
  }
  toOrig.push(s.length);
  return { lf, toOrig };
}

interface RangeHit {
  start: number;
  end: number;
  replacement: string;
  fuzzy: boolean;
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
 * Indent-insensitive fallback: find the oldText as a line sequence whose lines match ignoring
 * leading whitespace. Only a UNIQUE match is used (never a guess), and the replacement is
 * re-indented to match the matched block's indentation (handling extra indent, over-indent, and
 * tab/space differences without inserting extra blank lines).
 */
function fuzzyRange(contentLF: string, oldLF: string, newLF: string): { hit?: RangeHit; matches: number } {
  const rawOld = oldLF.split("\n");
  let lo = 0;
  let hi = rawOld.length;
  while (lo < hi && rawOld[lo]!.trim() === "") lo++;
  while (hi > lo && rawOld[hi - 1]!.trim() === "") hi--;
  const oldLines = rawOld.slice(lo, hi);
  if (oldLines.length === 0) return { matches: 0 };
  const lines = contentLF.split("\n");
  const starts: number[] = [];
  let pos = 0;
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
  }
  const trimmed = oldLines.map((l) => l.trimStart());
  const hits: number[] = [];
  for (let i = 0; i + oldLines.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < oldLines.length; j++) {
      if (lines[i + j]!.trimStart() !== trimmed[j]) {
        ok = false;
        break;
      }
    }
    if (ok) hits.push(i);
  }
  if (hits.length !== 1) return { matches: hits.length };
  const i = hits[0]!;
  const oldIndent = oldLines[0]!.match(/^[ \t]*/)?.[0] ?? "";
  const actIndent = lines[i]!.match(/^[ \t]*/)?.[0] ?? "";

  // Strip the same count of leading/trailing blank lines that were trimmed from oldLines,
  // so `oldText: "  a();\n", newText: "  b();\n"` does not insert an extra blank line.
  const newLines = newLF.split("\n");
  let trimLead = lo;
  while (trimLead > 0 && newLines.length > 0 && newLines[0]!.trim() === "") {
    newLines.shift();
    trimLead--;
  }
  let trimTrail = rawOld.length - hi;
  while (trimTrail > 0 && newLines.length > 0 && newLines[newLines.length - 1]!.trim() === "") {
    newLines.pop();
    trimTrail--;
  }

  const replacement = reindentLines(newLines, oldIndent, actIndent);
  return {
    matches: 1,
    hit: {
      start: starts[i]!,
      end: starts[i + oldLines.length - 1]! + lines[i + oldLines.length - 1]!.length,
      replacement,
      fuzzy: true,
    },
  };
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

export function createEditTool(options: { cwd: string }): Tool {
  return {
    name: "edit",
    description:
      "Replace text in a file. oldText must match exactly once (include context; an indent-only miss is retried fuzzily). " +
      "Or pass edits[] for several all-or-nothing replacements matched against the original file. Line endings are preserved.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("edit", schema, params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      const n = v.ok && v.value.edits ? v.value.edits.length : 1;
      return { action: "edit", resource, summary: `Edit ${resource}${n > 1 ? ` (${n} replacements)` : ""}` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("edit", schema, params);
      if (!v.ok) return errorResult(v.error);
      const checked = validatePairs(v.value);
      if (!checked.ok) return errorResult(checked.error);
      const pairs = checked.pairs;
      for (const [i, p] of pairs.entries()) {
        if (p.oldText === "") return errorResult(`Edit ${i + 1}: oldText must not be empty.`);
        if (p.oldText.replace(/\r\n/g, "\n") === p.newText.replace(/\r\n/g, "\n")) {
          return errorResult(`Edit ${i + 1}: oldText and newText are identical; nothing to change.`);
        }
      }
      const abs = resolvePath(options.cwd, v.value.path);

      let raw: Buffer;
      try {
        const s = await stat(abs);
        if (s.isDirectory()) return errorResult(`${abs} is a directory, not a file.`);
        if (s.size > MAX_FILE_BYTES) return errorResult(`${abs} is too large to edit (${s.size} bytes; limit ${MAX_FILE_BYTES}).`);
        raw = await readFile(abs);
      } catch (e) {
        if (errnoCode(e) === "ENOENT") return errorResult(`File not found: ${abs}`);
        return errorResult(`Cannot read ${abs}: ${errorMessage(e)}`);
      }
      if (looksBinary(raw)) return errorResult(`${abs} looks like a binary file; edit only handles text.`);

      let content = raw.toString("utf8");
      const bom = content.startsWith("\uFEFF");
      if (bom) content = content.slice(1);

      const crlfCount = (content.match(/\r\n/g) ?? []).length;
      const lfOnlyCount = (content.match(/(?<!\r)\n/g) ?? []).length;
      const crlf = crlfCount > lfOnlyCount;
      const adapt = (s: string) => {
        const lf = s.replace(/\r\n/g, "\n");
        return crlf ? lf.replace(/\n/g, "\r\n") : lf;
      };
      const toLF = (s: string) => s.replace(/\r\n/g, "\n");
      const fromLF = (s: string) => (crlf ? s.replace(/\n/g, "\r\n") : s);
      const stripBom = (p: EditPair): EditPair =>
        bom
          ? {
              oldText: p.oldText.startsWith("\uFEFF") ? p.oldText.slice(1) : p.oldText,
              newText: p.newText.startsWith("\uFEFF") ? p.newText.slice(1) : p.newText,
            }
          : p;

      const isMulti = v.value.edits !== undefined;
      let updated: string;
      let reportContent = content;
      let fuzzyUsed = false;

      if (!isMulti) {
        const { oldText, newText } = stripBom(pairs[0]!);
        let legacyStart = 0;
        let diffOld = oldText;
        let diffNew = newText;
        const matched = countMatches(content, oldText);
        if (matched === 1) {
          legacyStart = content.indexOf(oldText);
          diffNew = adapt(newText);
          updated = content.slice(0, legacyStart) + diffNew + content.slice(legacyStart + oldText.length);
          reportContent = content;
        } else if (matched > 1) {
          return errorResult(
            `oldText matches ${matched} places in ${abs}; it must match exactly once. Add surrounding context to make it unique.`,
            { matches: matched },
          );
        } else {
          const { lf: lfContent, toOrig } = toLFWithMap(content);
          const lfOld = toLF(oldText);
          const lfNew = toLF(newText);
          const n = countMatches(lfContent, lfOld);
          if (n === 1) {
            legacyStart = lfContent.indexOf(lfOld);
            const origStart = toOrig[legacyStart]!;
            const origEnd = toOrig[legacyStart + lfOld.length]!;
            diffOld = content.slice(origStart, origEnd);
            diffNew = fromLF(lfNew);
            updated = content.slice(0, origStart) + diffNew + content.slice(origEnd);
            reportContent = lfContent;
          } else if (n > 1) {
            return errorResult(
              `oldText matches ${n} places in ${abs} (ignoring line-ending differences); it must match exactly once. Add surrounding context to make it unique.`,
              { matches: n },
            );
          } else {
            const fz = fuzzyRange(lfContent, lfOld, lfNew);
            if (!fz.hit) {
              return errorResult(
                `oldText was not found in ${abs} (0 matches; indent-insensitive search found ${fz.matches}). Check whitespace and exact wording.`,
                { matches: 0 },
              );
            }
            fuzzyUsed = true;
            legacyStart = fz.hit.start;
            const origStart = toOrig[fz.hit.start]!;
            const origEnd = toOrig[fz.hit.end]!;
            diffOld = content.slice(origStart, origEnd);
            diffNew = fromLF(fz.hit.replacement);
            updated = content.slice(0, origStart) + diffNew + content.slice(origEnd);
            reportContent = lfContent;
          }
        }
        const startOffset = legacyStart;
        try {
          await writeFile(abs, (bom ? "\uFEFF" : "") + updated, "utf8");
        } catch (e) {
          return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
        }
        const startLine = reportContent.slice(0, startOffset).split("\n").length;
        const removedLines = lineCount(toLF(diffOld));
        const addedLines = lineCount(toLF(diffNew));
        const o = capDiffText(diffOld);
        const nw = capDiffText(diffNew);
        return textResult(
          `Edited ${abs}: replaced ${removedLines} line(s) with ${addedLines} line(s) at line ${startLine}${fuzzyUsed ? " (indent-insensitive match)" : ""}.`,
          {
            path: abs,
            startLine,
            removedLines,
            addedLines,
            removedChars: diffOld.length,
            addedChars: diffNew.length,
            lineEnding: crlf ? "crlf" : "lf",
            ...(fuzzyUsed ? { fuzzy: "indent" as const } : {}),
            diff: { path: abs, oldText: o.text, newText: nw.text, truncated: o.truncated || nw.truncated },
          },
        );
      }

      // Multi-edit: every pair matched against the ORIGINAL (LF-normalised) content, then applied
      // back via original offsets so untouched lines preserve mixed line endings verbatim.
      const cleanPairs = pairs.map(stripBom);
      const { lf: lfContent, toOrig } = toLFWithMap(content);
      const ranges: (RangeHit & { pair: EditPair; diffOld: string; diffNew: string })[] = [];
      for (const [i, pair] of cleanPairs.entries()) {
        const lfOld = toLF(pair.oldText);
        const lfNew = toLF(pair.newText);
        const n = countMatches(lfContent, lfOld);
        if (n === 1) {
          const start = lfContent.indexOf(lfOld);
          const end = start + lfOld.length;
          ranges.push({
            start,
            end,
            replacement: lfNew,
            fuzzy: false,
            pair,
            diffOld: content.slice(toOrig[start]!, toOrig[end]!),
            diffNew: fromLF(lfNew),
          });
        } else if (n > 1) {
          return errorResult(
            `Edit ${i + 1}: oldText matches ${n} places in ${abs}; each edit must match exactly once. Nothing was written.`,
            { matches: n, editIndex: i },
          );
        } else {
          const fz = fuzzyRange(lfContent, lfOld, lfNew);
          if (!fz.hit) {
            return errorResult(
              `Edit ${i + 1}: oldText was not found in ${abs} (0 matches; indent-insensitive search found ${fz.matches}). Nothing was written.`,
              { matches: 0, editIndex: i },
            );
          }
          ranges.push({
            ...fz.hit,
            pair,
            diffOld: content.slice(toOrig[fz.hit.start]!, toOrig[fz.hit.end]!),
            diffNew: fromLF(fz.hit.replacement),
          });
        }
      }
      const sorted = [...ranges].sort((a, b) => a.start - b.start);
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i]!.start < sorted[i - 1]!.end) {
          return errorResult(`Edits overlap in ${abs} (edit at character ${sorted[i]!.start}); nothing was written.`);
        }
      }
      updated = content;
      for (const r of [...ranges].sort((a, b) => b.start - a.start)) {
        const origStart = toOrig[r.start]!;
        const origEnd = toOrig[r.end]!;
        updated = updated.slice(0, origStart) + r.diffNew + updated.slice(origEnd);
      }
      try {
        await writeFile(abs, (bom ? "\uFEFF" : "") + updated, "utf8");
      } catch (e) {
        return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
      }
      fuzzyUsed = ranges.some((r) => r.fuzzy);
      const applied = ranges
        .map((r) => ({
          startLine: lfContent.slice(0, r.start).split("\n").length,
          removedLines: lineCount(toLF(r.diffOld)),
          addedLines: lineCount(toLF(r.diffNew)),
          ...(r.fuzzy ? { fuzzy: "indent" as const } : {}),
        }))
        .sort((a, b) => a.startLine - b.startLine);
      const diffs = ranges.map((r) => {
        const o = capDiffText(r.diffOld);
        const nw = capDiffText(r.diffNew);
        return { path: abs, oldText: o.text, newText: nw.text, truncated: o.truncated || nw.truncated };
      });
      return textResult(
        `Edited ${abs}: applied ${cleanPairs.length} replacements${fuzzyUsed ? " (some indent-insensitive)" : ""}. Nothing else changed.`,
        {
          path: abs,
          editsApplied: cleanPairs.length,
          applied,
          lineEnding: crlf ? "crlf" : "lf",
          ...(fuzzyUsed ? { fuzzy: "indent" as const } : {}),
          diffs,
          diff: diffs[0],
        },
      );
    },
  };
}
