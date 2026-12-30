// Retry with exponential backoff and jitter for the connection phase of a request.
// Only HTTP 429, 5xx and network errors are retried. Retrying is limited to getting the response
// headers: once the body streams, the adapters never call this again, so no retry can happen after
// the first stream event. An aborted signal stops everything at once.

import type { SleepFn } from "./http";
import { ConnectTimeoutError } from "./timeouts";
import type { RetryNotice } from "./types";

export const MAX_RETRIES = 4;
const MAX_CONNECT_TIMEOUT_RETRIES = 1;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;
/** A `retry-after` longer than this is not worth waiting for: the error is returned as is. */
const MAX_RETRY_AFTER_MS = 60_000;

export interface RetryOptions {
  signal: AbortSignal;
  sleep: SleepFn;
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
  /** Told before each wait. */
  onRetry?: (retry: RetryNotice) => void;
}

export function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** `retry-after-ms`, or `retry-after` as seconds or HTTP date, in milliseconds. */
export function parseRetryAfter(headers: Headers, now: number = Date.now()): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null && /^\d+(\.\d+)?$/.test(ms.trim())) return Number(ms);
  const v = headers.get("retry-after");
  if (v === null) return undefined;
  const t = v.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Number(t) * 1000;
  const date = Date.parse(t);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Equal jitter: between half and all of base * 2^attempt, capped. */
export function backoffMs(attempt: number, o: Pick<RetryOptions, "baseDelayMs" | "maxDelayMs" | "random">): number {
  const exp = Math.min(o.maxDelayMs ?? MAX_DELAY_MS, (o.baseDelayMs ?? BASE_DELAY_MS) * 2 ** attempt);
  const r = (o.random ?? Math.random)();
  return exp / 2 + (exp / 2) * r;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

/**
 * Calls `send` until it returns a non-retryable response. When the retries are used up the last
 * response is returned (so the caller can read its error body) or the last network error thrown.
 * Throws the abort reason if `signal` aborts.
 */
export async function fetchWithRetry(send: () => Promise<Response>, o: RetryOptions): Promise<Response> {
  const max = o.maxRetries ?? MAX_RETRIES;
  let connectTimeouts = 0;
  for (let attempt = 0; ; attempt++) {
    if (o.signal.aborted) throw abortError(o.signal);
    let res: Response | undefined;
    let failure: unknown;
    try {
      res = await send();
    } catch (e) {
      if (o.signal.aborted) throw abortError(o.signal);
      failure = e;
    }
    if (failure instanceof ConnectTimeoutError && ++connectTimeouts > MAX_CONNECT_TIMEOUT_RETRIES) throw failure;
    if (res && !isRetryableStatus(res.status)) return res;
    if (attempt >= max) {
      if (res) return res;
      throw failure;
    }
    let delay = backoffMs(attempt, o);
    if (res) {
      const retryAfter = parseRetryAfter(res.headers);
      if (retryAfter !== undefined) {
        if (retryAfter > MAX_RETRY_AFTER_MS) return res;
        delay = retryAfter;
      }
      await res.body?.cancel().catch(() => {});
    }
    o.onRetry?.({ attempt: attempt + 1, max, delayMs: delay, ...(res ? { status: res.status } : {}) });
    await o.sleep(delay, o.signal);
    if (o.signal.aborted) throw abortError(o.signal);
  }
}
