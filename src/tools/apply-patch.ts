// Atomic multi-file `apply_patch` tool (F2-13): resolves every edit against an in-memory overlay,
// exposes every target via `resources()` for permission policy, computes one combined preview diff,
// and rolls back previously written files if a later write fails.

import { chmod, mkdir, readFile, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "@sinclair/typebox";
import { atomicWriteFile, decodeUtf8Strict, withPathLock } from "../core/fs-safe";
import { hashContent, type FileStateStore } from "../core/file-state";
import type { Tool, ToolDescription, ToolPreview, ToolResult } from "../core/types";
import { errnoCode, errorMessage } from "../shared/errors";
import { matchEdit, replacementFor } from "./edit-match";
import { buildPatchDiff, type DiffFile } from "./unified-diff";
import {
  diffSide,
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

const fileOpSchema = Type.Object({
  path: Type.String({ minLength: 1, description: "Target file path." }),
  op: Type.Optional(Type.Union([Type.Literal("update"), Type.Literal("create"), Type.Literal("delete")])),
  content: Type.Optional(Type.String({ description: "Full content when op is 'create'." })),
  edits: Type.Optional(
    Type.Array(
      Type.Object({
        oldText: Type.String({ minLength: 1 }),
        newText: Type.String(),
      }),
    ),
  ),
});

const schema = Type.Object({
  files: Type.Array(fileOpSchema, { minItems: 1, maxItems: 20, description: "All file changes to apply atomically." }),
});

interface PreparedOp {
  abs: string;
  op: "update" | "create" | "delete";
  existed: boolean;
  /** Permission bits of a file that is deleted, so a rollback brings it back as it was. */
  mode?: number;
  originalBytes?: Buffer;
  originalText?: string;
  nextText?: string;
  partlyRead: boolean;
}

type OpName = "update" | "create" | "delete";

/** `content` without `edits` creates (or overwrites) the file. */
function opOf(item: { op?: OpName; content?: string; edits?: unknown }): OpName {
  return item.op ?? (item.content !== undefined && !item.edits ? "create" : "update");
}

async function prepareOverlay(
  cwd: string,
  files: readonly { path: string; op?: "update" | "create" | "delete"; content?: string; edits?: { oldText: string; newText: string }[] }[],
  fileState: FileStateStore | undefined,
): Promise<{ ok: true; ops: PreparedOp[] } | { ok: false; error: string }> {
  const seen = new Set<string>();
  const ops: PreparedOp[] = [];
  for (const item of files) {
    const abs = resolvePath(cwd, item.path);
    if (seen.has(abs)) return { ok: false, error: `Duplicate target in patch: ${abs}. Combine edits for the same file.` };
    seen.add(abs);
    const op = opOf(item);

    if (op === "create") {
      if (item.content === undefined) return { ok: false, error: `Create op for ${abs} requires content.` };
      let existed = false;
      let originalBytes: Buffer | undefined;
      let originalText: string | undefined;
      try {
        const s = await stat(abs);
        if (s.isDirectory()) return { ok: false, error: `${abs} is a directory.` };
        existed = true;
        originalBytes = await readFile(abs);
        if (fileState) {
          const status = fileState.check(abs, { mtimeMs: s.mtimeMs, size: s.size, hash: hashContent(originalBytes) });
          const problem = fileStateProblem(status, abs, "overwrite");
          if (problem) return { ok: false, error: problem };
        }
        const dec = decodeUtf8Strict(originalBytes);
        if (dec.ok) originalText = (dec.bom ? "\uFEFF" : "") + dec.text;
      } catch (e) {
        if (errnoCode(e) !== "ENOENT") return { ok: false, error: `Cannot inspect ${abs}: ${errorMessage(e)}` };
      }
      if (originalText !== undefined && /\[REDACTED(?::[A-Z0-9_.-]+)?\]/g.test(item.content)) {
        const oldN = (originalText.match(/\[REDACTED(?::[A-Z0-9_.-]+)?\]/g) ?? []).length;
        const newN = (item.content.match(/\[REDACTED(?::[A-Z0-9_.-]+)?\]/g) ?? []).length;
        if (newN > oldN) return { ok: false, error: `Refused to write new [REDACTED:...] placeholder into ${abs}.` };
      }
      ops.push({ abs, op, existed, ...(originalBytes ? { originalBytes } : {}), ...(originalText !== undefined ? { originalText } : {}), nextText: item.content, partlyRead: false });
      continue;
    }

    let raw: Buffer;
    let s;
    try {
      s = await stat(abs);
      if (s.isDirectory()) return { ok: false, error: `${abs} is a directory.` };
      if (s.size > MAX_FILE_BYTES) return { ok: false, error: `${abs} is too large (${s.size} bytes).` };
      raw = await readFile(abs);
    } catch (e) {
      if (errnoCode(e) === "ENOENT") return { ok: false, error: `File not found: ${abs}` };
      return { ok: false, error: `Cannot read ${abs}: ${errorMessage(e)}` };
    }
    let partlyRead = false;
    if (fileState) {
      const status = fileState.check(abs, { mtimeMs: s.mtimeMs, size: s.size, hash: hashContent(raw) });
      const problem = fileStateProblem(status, abs, op === "delete" ? "overwrite" : "edit");
      if (problem) return { ok: false, error: problem };
      partlyRead = status === "partial";
    }
    if (op === "delete") {
      ops.push({ abs, op, existed: true, mode: s.mode & 0o7777, originalBytes: raw, partlyRead });
      continue;
    }
    if (looksBinary(raw)) return { ok: false, error: `${abs} looks like a binary file.` };
    const decoded = decodeUtf8Strict(raw);
    if (!decoded.ok) return { ok: false, error: `${abs} is not valid UTF-8.` };
    if (!item.edits || item.edits.length === 0) return { ok: false, error: `Update op for ${abs} requires edits[].` };

    const content = decoded.text;
    const ranges: { start: number; end: number; rep: string }[] = [];
    for (const [idx, pair] of item.edits.entries()) {
      if (pair.oldText === "") return { ok: false, error: `${abs} edit ${idx + 1}: oldText must not be empty.` };
      const results = matchEdit(content, pair.oldText, { replaceAll: false });
      const first = results[0]!;
      if (!first.ok) {
        return {
          ok: false,
          error: `${abs} edit ${idx + 1}: ${first.reason === "not_found" ? "oldText not found" : "oldText is ambiguous"}. Nothing was written.`,
        };
      }
      ranges.push({ start: first.start, end: first.end, rep: replacementFor(pair.newText, first) });
    }
    const sorted = [...ranges].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i]!.start < sorted[i - 1]!.end) {
        return { ok: false, error: `Overlapping edits in ${abs}. Nothing was written.` };
      }
    }
    let updated = content;
    for (const r of [...sorted].reverse()) {
      updated = updated.slice(0, r.start) + r.rep + updated.slice(r.end);
    }
    const finalText = (decoded.bom ? "\uFEFF" : "") + updated;
    const oldN = (content.match(/\[REDACTED(?::[A-Z0-9_.-]+)?\]/g) ?? []).length;
    const newN = (updated.match(/\[REDACTED(?::[A-Z0-9_.-]+)?\]/g) ?? []).length;
    if (newN > oldN) return { ok: false, error: `Refused to write new [REDACTED:...] placeholder into ${abs}.` };
    ops.push({
      abs,
      op,
      existed: true,
      originalBytes: raw,
      originalText: (decoded.bom ? "\uFEFF" : "") + content,
      nextText: finalText,
      partlyRead,
    });
  }
  return { ok: true, ops };
}

/** Puts back what a failed patch had already changed, newest first. */
async function rollBack(applied: readonly PreparedOp[], fileState: FileStateStore | undefined): Promise<void> {
  for (const prev of [...applied].reverse()) {
    try {
      if (prev.existed && prev.originalBytes) {
        await atomicWriteFile(prev.abs, prev.originalBytes);
        if (prev.mode !== undefined) await chmod(prev.abs, prev.mode);
      } else if (!prev.existed) {
        await unlink(prev.abs).catch(() => {});
      }
      fileState?.forget(prev.abs); // read it again before the next change
    } catch {
      // report the original failure
    }
  }
}

export function createApplyPatchTool(options: { cwd: string; fileState?: FileStateStore; diffPreviewLines?: number }): Tool {
  return {
    name: "apply_patch",
    description:
      "Apply an atomic multi-file patch (create, update, or delete files). All hunks are resolved in memory first; if any file fails, nothing is changed (or written files are rolled back).",
    parameters: schema,
    resources(params): ToolDescription[] {
      const v = validate("apply_patch", schema, params);
      if (!v.ok) return [];
      return v.value.files.map((f) => {
        const abs = resolvePath(options.cwd, f.path);
        const op = opOf(f);
        return {
          action: op === "create" ? "write" : "edit",
          resource: abs,
          summary: `${op} ${summaryPath(abs).shown}`,
          detail: `${op} ${abs}`,
          ...(op === "delete" ? { destructive: true } : {}),
        };
      });
    },
    describe(params): ToolDescription {
      const v = validate("apply_patch", schema, params);
      const first = v.ok ? resolvePath(options.cwd, v.value.files[0]!.path) : "";
      const count = v.ok ? v.value.files.length : 0;
      const { shown } = summaryPath(first);
      return {
        action: "edit",
        resource: first,
        summary: count > 1 ? `Patch ${count} files (starting with ${shown})` : `Patch ${shown}`,
      };
    },
    async preview(params, _signal, redact): Promise<ToolPreview | undefined> {
      const v = validate("apply_patch", schema, params);
      if (!v.ok) return undefined;
      const prep = await prepareOverlay(options.cwd, v.value.files, options.fileState);
      if (!prep.ok) return undefined;
      const files: DiffFile[] = prep.ops.map((op) => {
        // A deleted or replaced file may be anything: its bytes decide what can be compared.
        const old = op.originalText !== undefined ? { text: op.originalText } : op.originalBytes ? diffSide(op.originalBytes) : { text: "" };
        return {
          label: op.abs,
          oldText: old.text,
          newText: op.nextText ?? "",
          created: !op.existed,
          deleted: op.op === "delete",
          note: "note" in old ? old.note : undefined,
        };
      });
      const d = buildPatchDiff(files, { maxLines: options.diffPreviewLines, redact });
      return { diff: d.diff, files: prep.ops.map((o) => o.abs), truncated: d.truncated };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("apply_patch", schema, params);
      if (!v.ok) return errorResult(v.error);

      // Acquire path locks in deterministic sorted order to prevent deadlocks.
      const ordered = [...new Set(v.value.files.map((f) => resolvePath(options.cwd, f.path)))].sort();
      const runWithLocks = async (idx: number): Promise<ToolResult> => {
        if (idx < ordered.length) {
          return withPathLock(ordered[idx]!, () => runWithLocks(idx + 1));
        }
        const prep = await prepareOverlay(options.cwd, v.value.files, options.fileState);
        if (!prep.ok) return errorResult(prep.error);

        const applied: PreparedOp[] = [];
        try {
          for (const op of prep.ops) {
            if (op.op === "delete") {
              await unlink(op.abs);
            } else {
              await mkdir(dirname(op.abs), { recursive: true });
              await atomicWriteFile(
                op.abs,
                op.nextText ?? "",
                // A change that landed since the patch was prepared is refused, not overwritten.
                options.fileState && op.existed
                  ? { beforeRename: staleGuard(op.abs, options.fileState, op.op === "create" ? "overwrite" : "edit") }
                  : {},
              );
              if (options.fileState) await recordOwnWrite(options.fileState, op.abs, op.nextText ?? "", op.partlyRead);
            }
            applied.push(op);
          }
        } catch (err) {
          await rollBack(applied, options.fileState);
          if (err instanceof StaleFileError) return errorResult(`${err.message} The patch was rolled back.`);
          return errorResult(`Patch failed and was rolled back: ${errorMessage(err)}`);
        }
        const lines = prep.ops.map((o) => `- ${o.op}: ${o.abs}`);
        return textResult(`Applied patch to ${prep.ops.length} file(s):\n${lines.join("\n")}`, {
          files: prep.ops.map((o) => ({ path: o.abs, op: o.op })),
        });
      };
      return runWithLocks(0);
    },
  };
}
