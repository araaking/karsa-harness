// Masks the session's secrets in what an external engine says, calls and returns, before it is shown,
// logged or asked about. Complete text goes through the redactor as it is; streamed text also holds back
// an end that may be the start of a secret, so that one split across two chunks is never shown.

import type { Content, SecretRedactor, ToolResult } from "../../core";
import { isRecord } from "../../shared/is-record";

export type Redact = (text: string) => string;

/** Every string of a JSON-like value (the keys stay). */
export function redactValue(redact: Redact, value: unknown): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(redact, v));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(redact, v)]));
}

export function redactContent(redact: Redact, content: readonly Content[]): Content[] {
  return content.map((c): Content => {
    if (c.type === "text" || c.type === "thinking") return { ...c, text: redact(c.text) };
    if (c.type === "tool_call") return { ...c, args: redactValue(redact, c.args) };
    return c;
  });
}

/** The output and what front ends show of it (diffs). */
export function redactResult(redact: Redact, result: ToolResult): ToolResult {
  return {
    ...result,
    content: redactContent(redact, result.content),
    ...(result.details !== undefined ? { details: redactValue(redact, result.details) } : {}),
  };
}

/** Releases streamed text once it can no longer turn out to be part of a secret. */
export function createStreamRedactor(redactor: SecretRedactor) {
  let held = "";
  return {
    /** What may be shown now. */
    push(chunk: string): string {
      const text = redactor.redact(held + chunk);
      const at = text.length - redactor.heldBack(text);
      held = text.slice(at);
      return text.slice(0, at);
    },
    /** The rest: the block is over. */
    flush(): string {
      const rest = held;
      held = "";
      return rest;
    },
  };
}
