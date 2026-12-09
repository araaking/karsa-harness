import type { Static, TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { ToolResult } from "../core";

export function textResult(text: string, details?: unknown): ToolResult {
  return details === undefined
    ? { content: [{ type: "text", text }] }
    : { content: [{ type: "text", text }], details };
}

export function errorResult(text: string): ToolResult {
  return { ...textResult(text), isError: true };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function errnoCode(e: unknown): string | undefined {
  return typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;
}

export type Validated<T> = { ok: true; value: T } | { ok: false; error: string };

/** Validates untrusted tool input against a TypeBox schema, with a readable message. */
export function validate<S extends TSchema>(toolName: string, schema: S, params: unknown): Validated<Static<S>> {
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
