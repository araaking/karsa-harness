// Opt-in HTTP request trace logger (F1-14): writes 0600 JSONL entries under `<home>/traces/`
// with auth headers stripped, secret values scrubbed, and 7-day retention cleanup.

import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import { appendFile, chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tracesDir } from "../../config";
import type { FetchFn } from "../../llm";
import { contextTokens, redactSecrets, type Usage } from "../../core";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const SENSITIVE_HEADERS = new Set(["authorization", "x-api-key", "proxy-authorization", "cookie", "x-subscription-token", "api-key", "x-auth-token", "x-goog-api-key"]);
const SENSITIVE_HEADER_RE = /api[-_]?key|auth|cookie|secret|token/i;
const SENSITIVE_QUERY_RE = /^(?:api[-_]?key|key|token|access[-_]?token|auth|secret|password|passwd|sig|signature)$/i;

function stripHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    out[k] = SENSITIVE_HEADERS.has(lower) || SENSITIVE_HEADER_RE.test(lower) ? "[REDACTED]" : v;
  }
  return out;
}

function stripUrlSecrets(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    let changed = false;
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) {
        u.searchParams.set(key, "[REDACTED]");
        changed = true;
      }
    }
    return changed ? u.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

export function pruneOldTraces(home: string, nowMs = Date.now()): void {
  const dir = tracesDir(home);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const p = join(dir, name);
    try {
      const st = lstatSync(p);
      if (st.isFile() && nowMs - st.mtimeMs > RETENTION_MS) unlinkSync(p);
    } catch {
      // ignore
    }
  }
}

export function createTracingFetch(opts: {
  home: string;
  sessionId: string;
  baseFetch?: FetchFn;
  redact?: (text: string) => string;
  now?: () => number;
}): FetchFn {
  const dir = tracesDir(opts.home);
  const safeId = opts.sessionId.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+$/, "_") || "session";
  const file = join(dir, `${safeId}.jsonl`);
  const baseFetch = opts.baseFetch ?? ((url, init) => globalThis.fetch(url, init));
  const now = opts.now ?? Date.now;
  const redact = opts.redact ?? redactSecrets;
  let ready = false;
  let seq = 0;

  const writeRecord = async (record: Record<string, unknown>): Promise<void> => {
    try {
      if (!ready) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => {});
        pruneOldTraces(opts.home, now());
        ready = true;
      }
      const line = redact(JSON.stringify(record));
      await appendFile(file, `${line}\n`, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") await chmod(file, 0o600).catch(() => {});
    } catch {
      // tracing is strictly best-effort
    }
  };

  return async (url, init) => {
    const id = ++seq;
    const started = now();
    await writeRecord({
      type: "request",
      seq: id,
      time: started,
      method: init.method,
      url: stripUrlSecrets(url),
      headers: stripHeaders(init.headers),
      bodyBytes: init.body ? Buffer.byteLength(init.body, "utf8") : 0,
    });
    const res = await baseFetch(url, init);
    await writeRecord({
      type: "response",
      seq: id,
      time: now(),
      durationMs: now() - started,
      status: res.status,
    });
    return res;
  };
}

/** Tracks sudden prompt-cache misses on the same model (F1-14). */
export function createCacheMissWatcher(onNotice: (msg: string) => void) {
  let prevModel: string | undefined;
  let prevCacheRead = 0;
  let prevPromptTokens = 0;
  return {
    observe(model: string, usage: Usage): void {
      const prompt = contextTokens(usage);
      if (prevModel === model && prevCacheRead > 0 && usage.cacheRead === 0 && Math.min(prevPromptTokens, prompt) > 1024) {
        onNotice(`Prompt cache miss on ${model}: cacheRead dropped from ${prevCacheRead} to 0 (prompt ~${prompt} tokens).`);
      }
      prevModel = model;
      prevCacheRead = usage.cacheRead;
      prevPromptTokens = prompt;
    },
    reset(): void {
      prevCacheRead = 0;
      prevPromptTokens = 0;
    },
  };
}
