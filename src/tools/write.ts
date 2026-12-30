import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { Type } from "@sinclair/typebox";
import { atomicWriteFile, decodeUtf8Strict, withPathLock } from "../core/fs-safe";
import { hashContent, type FileStateStore } from "../core/file-state";
import { countRedactedPlaceholders } from "../core/secret-redact";
import type { Tool, ToolDescription, ToolPreview, ToolResult } from "../core/types";
import { buildPatchDiff } from "./unified-diff";
import { errnoCode, errorMessage } from "../shared/errors";
import {
  capDiffText,
  diffSide,
  errorResult,
  fileStateProblem,
  looksBinary,
  MAX_DIFF_BYTES,
  recordOwnWrite,
  resolvePath,
  StaleFileError,
  staleGuard,
  summaryPath,
  textResult,
  validate,
} from "./util";

/** Existing files up to this size are hashed for the freshness check; larger ones fall back to mtime+size. */
const MAX_STATE_BYTES = 64 * 1024 * 1024;

const schema = Type.Object({
  path: Type.String({ minLength: 1, description: "File to write (absolute, or relative to the working directory)." }),
  content: Type.String({ description: "Full file content (UTF-8). Replaces any existing content." }),
});

export function createWriteTool(options: { cwd: string; fileState?: FileStateStore; diffPreviewLines?: number; diffPreviewLineChars?: number }): Tool {
  return {
    name: "write",
    description:
      "Write a file with the given content, creating parent directories. Overwrites an existing file completely.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate("write", schema, params);
      const raw = v.ok ? v.value.path : String((params as { path?: unknown } | null)?.path ?? "");
      const resource = v.ok ? resolvePath(options.cwd, raw) : raw;
      const bytes = v.ok ? Buffer.byteLength(v.value.content, "utf8") : 0;
      const { shown, detail } = summaryPath(resource);
      return { action: "write", resource, summary: `Write ${bytes} bytes to ${shown}`, ...(detail ? { detail } : {}) };
    },
    async preview(params, _signal, redact): Promise<ToolPreview | undefined> {
      const v = validate("write", schema, params);
      if (!v.ok) return undefined;
      const abs = resolvePath(options.cwd, v.value.path);
      // Whatever the old side is (large, binary, unreadable as text), the new content is always shown.
      let old: { text: string; note?: string } = { text: "" };
      let created = false;
      try {
        const s = await stat(abs);
        if (s.isDirectory()) return undefined;
        old =
          s.size > MAX_DIFF_BYTES
            ? { text: "", note: `(the current file, ${s.size} bytes, is too large to compare)` }
            : diffSide(await readFile(abs));
      } catch (e) {
        if (errnoCode(e) !== "ENOENT") return undefined;
        created = true;
      }
      const d = buildPatchDiff([{ label: abs, oldText: old.text, newText: v.value.content, created, note: old.note }], {
        maxLines: options.diffPreviewLines,
        maxLineChars: options.diffPreviewLineChars,
        redact,
      });
      return { diff: d.diff, files: [abs], truncated: d.truncated };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("write", schema, params);
      if (!v.ok) return errorResult(v.error);
      const abs = resolvePath(options.cwd, v.value.path);
      const state = await withPathLock(abs, async (): Promise<{ existed: boolean; previousText?: string } | ToolResult> => {
        let existed = false;
        let previousText: string | undefined;
        try {
          const s = await stat(abs);
          if (s.isDirectory()) return errorResult(`${abs} is a directory; cannot write a file there.`);
          existed = true;
          let existingBuf: Buffer | undefined;
          if (options.fileState && s.size <= MAX_STATE_BYTES) {
            // An existing file must have been read (and be unchanged since) before it is overwritten.
            existingBuf = await readFile(abs).catch(() => undefined);
            if (existingBuf) {
              const status = options.fileState.check(abs, { mtimeMs: s.mtimeMs, size: s.size, hash: hashContent(existingBuf) });
              const problem = fileStateProblem(status, abs, "overwrite");
              if (problem) return errorResult(problem, { reason: "file_state", status });
            }
          } else if (options.fileState) {
            const status = options.fileState.check(abs, { mtimeMs: s.mtimeMs, size: s.size });
            const problem = fileStateProblem(status, abs, "overwrite");
            if (problem) return errorResult(problem, { reason: "file_state", status });
          }
          // Previous content feeds the UI diff only; an unreadable/binary/oversized file just omits it.
          if (s.size <= 256 * 1024) {
            const buf = existingBuf ?? (await readFile(abs).catch(() => undefined));
            if (buf && !looksBinary(buf)) {
              // Not valid UTF-8: omit the diff's old side rather than show U+FFFD garbage.
              const decoded = decodeUtf8Strict(buf);
              if (decoded.ok) previousText = (decoded.bom ? "\uFEFF" : "") + decoded.text;
            }
          }
        } catch (e) {
          if (errnoCode(e) !== "ENOENT") return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
        }
        if (countRedactedPlaceholders(v.value.content) > countRedactedPlaceholders(previousText ?? "")) {
          return errorResult(`Refused to write a new [REDACTED:...] placeholder into ${abs}; provide the real content instead.`);
        }
        try {
          await mkdir(dirname(abs), { recursive: true });
          await atomicWriteFile(
            abs,
            v.value.content,
            options.fileState && existed ? { beforeRename: staleGuard(abs, options.fileState, "overwrite") } : {},
          );
          if (options.fileState) await recordOwnWrite(options.fileState, abs, v.value.content);
        } catch (e) {
          if (e instanceof StaleFileError) return errorResult(e.message, { reason: "file_state", status: "stale" });
          return errorResult(`Cannot write ${abs}: ${errorMessage(e)}`);
        }
        return { existed, ...(previousText !== undefined ? { previousText } : {}) };
      });
      if ("content" in state) return state;
      const { existed, previousText } = state;
      const bytes = Buffer.byteLength(v.value.content, "utf8");
      const newCapped = capDiffText(v.value.content);
      const oldCapped = previousText !== undefined ? capDiffText(previousText) : undefined;
      // Only emit diff when new file OR previousText was read; omitting oldText on an existing
      // large/binary file would mislead ACP UIs into showing it as a newly created file.
      const diff =
        !existed || oldCapped !== undefined
          ? {
              path: abs,
              ...(oldCapped ? { oldText: oldCapped.text } : {}),
              newText: newCapped.text,
              truncated: newCapped.truncated || (oldCapped?.truncated ?? false),
            }
          : undefined;
      return textResult(`${existed ? "Overwrote" : "Created"} ${abs} (${bytes} bytes)`, {
        path: abs,
        bytes,
        created: !existed,
        overwritten: existed,
        ...(diff ? { diff } : {}),
      });
    },
  };
}
