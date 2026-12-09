import { describe, expect, test } from "bun:test";
import { createAnthropicClient } from "../../src/llm/anthropic";
import type { FetchFn } from "../../src/llm/http";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import type { Timers } from "../../src/llm/timeouts";
import type { LlmClient, StreamEvent } from "../../src/llm/types";
import { REQUEST, fakeSleep, hangingResponse } from "./helpers";

/** Manual clock: nothing fires until `advance` is called. */
class FakeTimers implements Timers {
  private now = 0;
  private nextId = 1;
  private readonly jobs = new Map<number, { at: number; fn: () => void }>();
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.jobs.set(id, { at: this.now + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.jobs.delete(handle);
  }
  pending(): number {
    return this.jobs.size;
  }
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.jobs.entries()].filter(([, j]) => j.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.jobs.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      due[1].fn();
    }
    this.now = target;
  }
}

/** A fetch that never answers, and rejects like the real one when its signal aborts. */
function silentFetch(): { fetch: FetchFn; calls: number[] } {
  const calls: number[] = [];
  const fetch: FetchFn = (_url, init) =>
    new Promise((_resolve, reject) => {
      calls.push(calls.length + 1);
      init.signal.addEventListener("abort", () => reject(new DOMException("The operation was aborted", "AbortError")), { once: true });
    });
  return { fetch, calls };
}

const OPENAI_FIRST = 'data: {"choices":[{"index":0,"delta":{"content":"par"},"finish_reason":null}]}\n\n';
const ANTHROPIC_FIRST =
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"par"}}\n\n';

interface Adapter {
  name: string;
  first: string;
  make(fetch: FetchFn, timers: Timers, sleep: ReturnType<typeof fakeSleep>["sleep"], t: { connectTimeoutMs?: number; idleTimeoutMs?: number }): LlmClient;
}

const adapters: Adapter[] = [
  {
    name: "openai-compat",
    first: OPENAI_FIRST,
    make: (fetch, timers, sleep, t) => createOpenAiCompatClient({ baseUrl: "https://api.example.test/v1", apiKey: "key-123456", fetch, sleep, timers, ...t }),
  },
  {
    name: "anthropic",
    first: ANTHROPIC_FIRST,
    make: (fetch, timers, sleep, t) => createAnthropicClient({ apiKey: "key-123456", fetch, sleep, timers, ...t }),
  },
];

/** Drives `run` while moving the fake clock forward until it finishes. */
async function drive<T>(run: Promise<T>, timers: FakeTimers, stepMs: number, maxSteps = 50): Promise<T> {
  let done = false;
  const wrapped = run.finally(() => {
    done = true;
  });
  for (let i = 0; i < maxSteps && !done; i++) {
    await Bun.sleep(2);
    timers.advance(stepMs);
  }
  return wrapped;
}

async function collectAll(c: LlmClient, signal: AbortSignal = new AbortController().signal): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of c.stream(REQUEST, signal)) out.push(e);
  return out;
}

for (const a of adapters) {
  describe(`${a.name}: time limits`, () => {
    test("headers never arrive: every attempt times out, is retried, then one plain error", async () => {
      const timers = new FakeTimers();
      const { fetch, calls } = silentFetch();
      const { sleep, delays } = fakeSleep();
      const c = a.make(fetch, timers, sleep, { connectTimeoutMs: 1000 });
      const events = await drive(collectAll(c), timers, 1000);
      expect(calls).toHaveLength(5);
      expect(delays).toHaveLength(4);
      expect(events).toHaveLength(1);
      const e = events[0] as Extract<StreamEvent, { type: "error" }>;
      expect(e.type).toBe("error");
      expect(e.error).toContain("No response from the server within 1 s");
      expect(timers.pending()).toBe(0);
    });

    test("headers arrive in time: the connect timer is cleared", async () => {
      const timers = new FakeTimers();
      const { sleep } = fakeSleep();
      const fetch: FetchFn = async () => hangingResponse(a.first);
      const c = a.make(fetch, timers, sleep, { connectTimeoutMs: 1000, idleTimeoutMs: 0 });
      const controller = new AbortController();
      for await (const _ of c.stream(REQUEST, controller.signal)) controller.abort();
      expect(timers.pending()).toBe(0);
    });

    test("the body stalls mid-stream: one error event naming the idle time, no retry", async () => {
      const timers = new FakeTimers();
      const { sleep, delays } = fakeSleep();
      const calls: number[] = [];
      const fetch: FetchFn = async () => {
        calls.push(1);
        return hangingResponse(a.first);
      };
      const c = a.make(fetch, timers, sleep, { idleTimeoutMs: 2000 });
      const events = await drive(collectAll(c), timers, 2000);
      expect(events[0]).toEqual({ type: "text_delta", text: "par" });
      expect(events).toHaveLength(2);
      const e = events[1] as Extract<StreamEvent, { type: "error" }>;
      expect(e.type).toBe("error");
      expect(e.error).toContain("No data arrived from the server for 2 s");
      expect(calls).toHaveLength(1);
      expect(delays).toEqual([]);
      expect(timers.pending()).toBe(0);
    });

    test("0 disables both limits", async () => {
      const timers = new FakeTimers();
      const { sleep } = fakeSleep();
      const { fetch } = silentFetch();
      const c = a.make(fetch, timers, sleep, { connectTimeoutMs: 0, idleTimeoutMs: 0 });
      const controller = new AbortController();
      const run = collectAll(c, controller.signal);
      await Bun.sleep(10);
      timers.advance(10 * 3600_000);
      expect(timers.pending()).toBe(0);
      expect(await Promise.race([run.then(() => "ended"), Bun.sleep(50).then(() => "still waiting")])).toBe("still waiting");
      controller.abort();
      expect(await run).toEqual([]);

      // And a stalled body with the idle limit off.
      const c2 = a.make(async () => hangingResponse(a.first), timers, sleep, { connectTimeoutMs: 0, idleTimeoutMs: 0 });
      const controller2 = new AbortController();
      const seen: StreamEvent[] = [];
      const run2 = (async () => {
        for await (const e of c2.stream(REQUEST, controller2.signal)) {
          seen.push(e);
          timers.advance(10 * 3600_000);
          await Bun.sleep(10);
          if (seen.length === 1) controller2.abort();
        }
      })();
      await run2;
      expect(seen).toEqual([{ type: "text_delta", text: "par" }]);
    });

    test("a user abort during a stall is silent, not a timeout error", async () => {
      const timers = new FakeTimers();
      const { sleep } = fakeSleep();
      const c = a.make(async () => hangingResponse(a.first), timers, sleep, { idleTimeoutMs: 2000 });
      const controller = new AbortController();
      const events: StreamEvent[] = [];
      for await (const e of c.stream(REQUEST, controller.signal)) {
        events.push(e);
        controller.abort();
      }
      expect(events).toEqual([{ type: "text_delta", text: "par" }]);
      expect(timers.pending()).toBe(0);
    });

    test("a user abort while waiting for headers is silent too", async () => {
      const timers = new FakeTimers();
      const { sleep } = fakeSleep();
      const { fetch, calls } = silentFetch();
      const c = a.make(fetch, timers, sleep, { connectTimeoutMs: 1000 });
      const controller = new AbortController();
      const run = collectAll(c, controller.signal);
      await Bun.sleep(10);
      controller.abort();
      expect(await run).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(timers.pending()).toBe(0);
    });
  });
}
