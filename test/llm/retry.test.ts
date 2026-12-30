import { describe, expect, test } from "bun:test";
import { backoffMs, fetchWithRetry, isRetryableStatus, MAX_RETRIES, parseRetryAfter } from "../../src/llm/retry";
import { fakeSleep } from "./helpers";

const ok = () => new Response("ok", { status: 200 });
const status = (s: number, headers: Record<string, string> = {}) => new Response("x", { status: s, headers });

describe("retry", () => {
  test("retryable statuses", () => {
    for (const s of [429, 500, 502, 503, 529]) expect(isRetryableStatus(s)).toBe(true);
    for (const s of [200, 400, 401, 403, 404, 422]) expect(isRetryableStatus(s)).toBe(false);
    expect(MAX_RETRIES).toBe(4);
  });

  test("backoff doubles per attempt and stays within the jitter band", () => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const exp = 500 * 2 ** attempt;
      expect(backoffMs(attempt, { random: () => 0 })).toBe(exp / 2);
      expect(backoffMs(attempt, { random: () => 1 })).toBe(exp);
    }
    expect(backoffMs(20, { random: () => 1 })).toBe(30_000); // capped
  });

  test("retry-after as seconds, milliseconds and HTTP date", () => {
    expect(parseRetryAfter(new Headers({ "retry-after": "3" }))).toBe(3000);
    expect(parseRetryAfter(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(parseRetryAfter(new Headers({ "retry-after": "Thu, 01 Jan 2026 00:00:05 GMT" }), now)).toBe(5000);
    expect(parseRetryAfter(new Headers({ "retry-after": "soon" }))).toBeUndefined();
    expect(parseRetryAfter(new Headers())).toBeUndefined();
  });

  test("429 then success sleeps once and returns the success", async () => {
    const { sleep, delays } = fakeSleep();
    const steps = [() => status(429), ok];
    let i = 0;
    const res = await fetchWithRetry(async () => steps[i++]!(), { signal: new AbortController().signal, sleep });
    expect(res.status).toBe(200);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeGreaterThanOrEqual(250);
    expect(delays[0]).toBeLessThanOrEqual(500);
  });

  test("tells of each wait before it starts: which attempt, how long, and the status when there was one", async () => {
    const { sleep, delays } = fakeSleep();
    const steps = [
      () => status(429, { "retry-after": "2" }),
      () => {
        throw new Error("connection refused");
      },
      ok,
    ];
    let i = 0;
    const told: unknown[] = [];
    const onRetry = (r: { delayMs: number }) => told.push({ ...r, waited: delays.length });
    await fetchWithRetry(async () => steps[i++]!(), { signal: new AbortController().signal, sleep, onRetry });
    expect(told).toEqual([
      { attempt: 1, max: MAX_RETRIES, delayMs: 2000, status: 429, waited: 0 },
      { attempt: 2, max: MAX_RETRIES, delayMs: delays[1], waited: 1 },
    ]);
    // Nothing to wait for: no word.
    told.length = 0;
    await fetchWithRetry(async () => status(400), { signal: new AbortController().signal, sleep, onRetry });
    expect(told).toEqual([]);
  });

  test("honours retry-after", async () => {
    const { sleep, delays } = fakeSleep();
    const steps = [() => status(429, { "retry-after": "2" }), ok];
    let i = 0;
    await fetchWithRetry(async () => steps[i++]!(), { signal: new AbortController().signal, sleep });
    expect(delays).toEqual([2000]);
  });

  test("a retry-after beyond the cap is not waited for", async () => {
    const { sleep, delays } = fakeSleep();
    let calls = 0;
    const res = await fetchWithRetry(
      async () => {
        calls++;
        return status(429, { "retry-after": "3600" });
      },
      { signal: new AbortController().signal, sleep },
    );
    expect(res.status).toBe(429);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });

  test("gives up after 4 retries (5 attempts) and returns the last response", async () => {
    const { sleep, delays } = fakeSleep();
    let calls = 0;
    const res = await fetchWithRetry(
      async () => {
        calls++;
        return status(503);
      },
      { signal: new AbortController().signal, sleep },
    );
    expect(calls).toBe(5);
    expect(delays).toHaveLength(4);
    expect(res.status).toBe(503);
  });

  test("network errors are retried, then rethrown when exhausted", async () => {
    const { sleep } = fakeSleep();
    let calls = 0;
    await expect(
      fetchWithRetry(
        async () => {
          calls++;
          throw new Error("ECONNRESET");
        },
        { signal: new AbortController().signal, sleep },
      ),
    ).rejects.toThrow("ECONNRESET");
    expect(calls).toBe(5);
  });

  test("4xx other than 429 is returned at once", async () => {
    const { sleep, delays } = fakeSleep();
    let calls = 0;
    const res = await fetchWithRetry(
      async () => {
        calls++;
        return status(401);
      },
      { signal: new AbortController().signal, sleep },
    );
    expect(res.status).toBe(401);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });

  test("abort during the backoff sleep stops without another attempt", async () => {
    const controller = new AbortController();
    let calls = 0;
    await expect(
      fetchWithRetry(
        async () => {
          calls++;
          return status(503);
        },
        {
          signal: controller.signal,
          sleep: async () => {
            controller.abort();
          },
        },
      ),
    ).rejects.toBeDefined();
    expect(calls).toBe(1);
  });
});
