// Small helpers shared by the adapters: injectable fetch/sleep, error text, tool-argument parsing.
// Nothing here reads the environment; keys only ever arrive as arguments.

import { errorMessage } from "../shared/errors";
import { parseLenientJson } from "../shared/json-repair";
import type { Content } from "./types";

export interface FetchInit {
  method: string;
  headers: Record<string, string>;
  /** Absent on GET requests. */
  body?: string;
  signal: AbortSignal;
  /** `error`: a redirect fails the request instead of taking its headers elsewhere. */
  redirect?: "error";
}

/** Subset of the global `fetch` the adapters need; tests inject a fake. */
export type FetchFn = (url: string, init: FetchInit) => Promise<Response>;

/** Resolves after `ms`; resolves early (without throwing) when `signal` aborts. */
export type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;

export const defaultFetch: FetchFn = (url, init) => globalThis.fetch(url, init);

export const defaultSleep: SleepFn = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/** Sent in a request, never stored, where a failed tool result has no text of its own. */
export const NO_ERROR_OUTPUT = "(no error output)";

/** Replaces every occurrence of each secret in `text`, so a key can never reach an error message. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) if (s.length > 0) out = out.split(s).join("[redacted]");
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** One readable line for a non-2xx response: status, provider error type and provider message. */
export async function describeHttpError(res: Response, secrets: readonly string[]): Promise<string> {
  return (await describeHttpErrorInfo(res, secrets)).text;
}

/** Like `describeHttpError`, also returning the provider's own error type/code. */
export async function describeHttpErrorInfo(
  res: Response,
  secrets: readonly string[],
): Promise<{ text: string; type?: string }> {
  let raw = "";
  try {
    raw = (await res.text()).trim();
  } catch {
    // body unreadable: status alone is enough
  }
  let message: string | undefined;
  let kind: string | undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const p = parsed as Record<string, unknown>;
      const err = p.error;
      if (err && typeof err === "object") {
        const e = err as Record<string, unknown>;
        message = str(e.message);
        kind = str(e.type) ?? str(e.code);
      } else {
        message = str(err) ?? str(p.message);
      }
    }
  } catch {
    // not JSON
  }
  if (message === undefined && raw.length > 0) message = raw.length > 300 ? `${raw.slice(0, 300)}...` : raw;
  const head = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}${kind ? ` (${kind})` : ""}`;
  return { text: redact(message ? `${head}: ${message}` : head, secrets), ...(kind !== undefined ? { type: kind } : {}) };
}

/** Parses accumulated tool-call argument JSON. Empty text means "no arguments". */
export function parseToolArgs(raw: string): { args: unknown; argsError?: string; repairs?: string[] } {
  if (raw.trim() === "") return { args: {} };
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return { args: {}, argsError: "Tool arguments must be a JSON object" };
    }
    return { args: value };
  } catch (e) {
    const repaired = parseLenientJson(raw);
    if (repaired) {
      if (repaired.value === null || typeof repaired.value !== "object" || Array.isArray(repaired.value)) {
        return { args: {}, argsError: "Tool arguments must be a JSON object" };
      }
      return { args: repaired.value, repairs: repaired.repairs };
    }
    return { args: {}, argsError: `Invalid JSON in tool arguments: ${errorMessage(e)}` };
  }
}

export function textOf(content: Content[]): string {
  return content
    .filter((c): c is Extract<Content, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}
