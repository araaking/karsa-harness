// Compact unified diff generator for permission previews (F1-01) and `apply_patch`.
// Zero dependencies; bounded output so huge edits never flood approval prompts.

export interface UnifiedDiffResult {
  diff: string;
  truncated: boolean;
}

function splitForDiff(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Computes a compact unified diff between `oldText` and `newText`, capped at `maxLines`.
 * Uses common prefix/suffix trimming plus context lines around the changed span (fast and linear).
 */
export function buildUnifiedDiff(
  fileLabel: string,
  oldText: string,
  newText: string,
  opts: { maxLines?: number; contextLines?: number } = {},
): UnifiedDiffResult {
  const maxLines = Math.max(10, opts.maxLines ?? 200);
  const ctx = opts.contextLines ?? 3;
  const a = splitForDiff(oldText);
  const b = splitForDiff(newText);

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  if (start === endA && start === endB) {
    return { diff: `--- ${fileLabel}\n+++ ${fileLabel}\n(no textual changes)`, truncated: false };
  }

  const hunkStartA = Math.max(0, start - ctx);
  const hunkStartB = Math.max(0, start - ctx);
  const hunkEndA = Math.min(a.length, endA + ctx);
  const hunkEndB = Math.min(b.length, endB + ctx);

  const lines: string[] = [
    `--- a/${fileLabel}`,
    `+++ b/${fileLabel}`,
    `@@ -${hunkStartA + 1},${hunkEndA - hunkStartA} +${hunkStartB + 1},${hunkEndB - hunkStartB} @@`,
  ];

  for (let i = hunkStartA; i < start; i++) lines.push(` ${a[i]}`);
  for (let i = start; i < endA; i++) lines.push(`-${a[i]}`);
  for (let i = start; i < endB; i++) lines.push(`+${b[i]}`);
  for (let i = endA; i < hunkEndA; i++) lines.push(` ${a[i]}`);

  if (lines.length <= maxLines) {
    return { diff: lines.join("\n"), truncated: false };
  }
  const kept = lines.slice(0, maxLines);
  kept.push(`... (${lines.length - maxLines} more diff line(s) truncated)`);
  return { diff: kept.join("\n"), truncated: true };
}
