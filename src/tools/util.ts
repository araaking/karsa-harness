import { readFile, stat } from "node:fs/promises";
import { isAbsolute, normalize, resolve } from "node:path";
import type { TSchema, Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { hashContent, type FileStateStore, type FileStatus } from "../core/file-state";
import { decodeUtf8Strict } from "../core/fs-safe";
import type { ToolResult } from "../core/types";
import { errnoCode } from "../shared/errors";
import { stripTerminalControls } from "../shared/terminal-text";
import { splitLines } from "./truncate";

export function textResult(text: string, details?: unknown): ToolResult {
  return details === undefined
    ? { content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }], details };
}

export function errorResult(text: string, details?: unknown): ToolResult {
  return { ...textResult(text, details), isError: true };
}

/** Relative paths resolve against `cwd`; the result is absolute and normalised. */
export function resolvePath(cwd: string, path: string): string {
  return normalize(isAbsolute(path) ? resolve(path) : resolve(cwd, path));
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

/** Validates untrusted tool input against a TypeBox schema, with a readable message. */
export function validate<S extends TSchema>(
  toolName: string,
  schema: S,
  params: unknown,
): Validated<Static<S>> {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return { ok: false, error: `Invalid parameters for ${toolName}: expected an object.` };
  }
  if (Value.Check(schema, params)) return { ok: true, value: params as Static<S> };
  const problems = [...Value.Errors(schema, params)]
    .slice(0, 5)
    .map((e) => `${e.path ? e.path.replace(/^\//, "") : "(root)"}: ${e.message}`);
  return { ok: false, error: `Invalid parameters for ${toolName}: ${problems.join("; ")}` };
}

/** True when the first 8 KB contain a NUL byte. */
export function looksBinary(buf: Uint8Array): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

/** Cap for diff payloads shown to UIs (ACP diff content); the file itself is never capped. */
export const MAX_DIFF_CHARS = 8000;

export function capDiffText(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_DIFF_CHARS) return { text, truncated: false };
  let end = MAX_DIFF_CHARS;
  // Never split a UTF-16 surrogate pair at the boundary.
  if (end > 0 && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return { text: text.slice(0, end) + "\n[diff truncated]", truncated: true };
}

/** Larger files are not compared line by line in a permission preview. */
export const MAX_DIFF_BYTES = 16 * 1024 * 1024;

/** The old side of a preview diff; when the bytes cannot be compared, `note` says why and `text` is empty. */
export function diffSide(buf: Buffer): { text: string; note?: string } {
  if (buf.length <= MAX_DIFF_BYTES && !looksBinary(buf)) {
    const dec = decodeUtf8Strict(buf);
    if (dec.ok) return { text: (dec.bom ? "\uFEFF" : "") + dec.text };
  }
  return { text: "", note: `(the current file, ${buf.length} bytes, is not text or too large to compare)` };
}

/** A tool-call id made safe for use as a file name. */
export function safeFileName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return cleaned === "" ? "call" : cleaned;
}

/**
 * The message for a file the model has not (or no longer validly) read; null when the state is fine.
 * A partly read file may be edited (the model quotes what it replaces) but not overwritten.
 */
export function fileStateProblem(status: FileStatus, abs: string, verb: "edit" | "overwrite"): string | null {
  if (status === "fresh" || (status === "partial" && verb === "edit")) return null;
  if (status === "partial") {
    return `${abs} was only read in part; read the rest of it (read with offset and limit) before you overwrite it, or change it with edit.`;
  }
  if (status === "unread") {
    return `${abs} exists but you have not read it in this session; read it first (read tool), then ${verb} it.`;
  }
  return `${abs} changed on disk since you last read it; read it again before you ${verb} it.`;
}

/** Thrown by the pre-rename guard when the file changed under an in-flight write. */
export class StaleFileError extends Error {}

/**
 * A `beforeRename` hook for `atomicWriteFile`: re-checks the file against the store right before
 * the rename replaces it, so a change that landed during the write is refused, not overwritten.
 */
export function staleGuard(abs: string, store: FileStateStore, verb: "edit" | "overwrite"): () => Promise<void> {
  return async () => {
    let status: FileStatus;
    try {
      const [s, buf] = await Promise.all([stat(abs), readFile(abs)]);
      status = store.check(abs, { mtimeMs: s.mtimeMs, size: s.size, hash: hashContent(buf) });
    } catch (e) {
      if (errnoCode(e) === "ENOENT") return; // gone meanwhile: the write recreates it
      throw e;
    }
    const problem = fileStateProblem(status, abs, verb);
    if (problem) throw new StaleFileError(problem);
  };
}

/**
 * Records the file as just written by the agent: stat after the write, hash of the bytes written.
 * `partial`: the agent changed part of a file it had not seen whole, so the new text is not either.
 */
export async function recordOwnWrite(store: FileStateStore, abs: string, data: string, partial = false): Promise<void> {
  try {
    const s = await stat(abs);
    const seen = partial ? { first: 1, last: 0, total: splitLines(data).length } : undefined;
    store.recordWrite(abs, { mtimeMs: s.mtimeMs, size: s.size }, hashContent(data), seen);
  } catch {
    store.forget(abs);
  }
}

const PATH_SUMMARY_CHARS = 120;
const PATH_HEAD_CHARS = 40;
const PATH_TAIL_CHARS = 70;

/** A path for a one-line summary; `detail` carries the whole path when the line does not show it. */
export function summaryPath(path: string): { shown: string; detail?: string } {
  const clean = stripTerminalControls(path);
  const shown =
    clean.length > PATH_SUMMARY_CHARS
      ? `${clean.slice(0, PATH_HEAD_CHARS)}…(+${clean.length - PATH_HEAD_CHARS - PATH_TAIL_CHARS} chars)…${clean.slice(-PATH_TAIL_CHARS)}`
      : clean;
  return shown === path ? { shown } : { shown, detail: path };
}
