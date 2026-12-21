import { readFile, stat } from "node:fs/promises";
import { isAbsolute, normalize, resolve } from "node:path";
import type { TSchema, Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { hashContent, type FileStateStore } from "../core/file-state";
import type { ToolResult } from "../core/types";
import { errnoCode } from "../shared/errors";
import { stripTerminalControls } from "../shared/terminal-text";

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

/** A tool-call id made safe for use as a file name. */
export function safeFileName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return cleaned === "" ? "call" : cleaned;
}

/** The message for a file the model has not (or no longer validly) read; null when the state is fine. */
export function fileStateProblem(status: "fresh" | "unread" | "stale", abs: string, verb: "edit" | "overwrite"): string | null {
  if (status === "fresh") return null;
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
    let status: "fresh" | "unread" | "stale";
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

/** Records the file as just written by the agent: stat after the write, hash of the bytes written. */
export async function recordOwnWrite(store: FileStateStore, abs: string, data: string | Uint8Array): Promise<void> {
  try {
    const s = await stat(abs);
    store.recordWrite(abs, { mtimeMs: s.mtimeMs, size: s.size }, hashContent(data));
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
