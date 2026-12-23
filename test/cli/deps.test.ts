import { describe, expect, test } from "bun:test";
import { createInterrupts, realDeps, type SignalHost } from "../../src/cli/deps";

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

describe("realDeps().interrupts", () => {
  test("registers SIGINT, SIGTERM and SIGHUP and releases all of them", () => {
    const before = SIGNALS.map((s) => process.listenerCount(s));
    const off = realDeps().interrupts!(() => {});
    SIGNALS.forEach((s, i) => expect(process.listenerCount(s)).toBe(before[i]! + 1));
    off();
    SIGNALS.forEach((s, i) => expect(process.listenerCount(s)).toBe(before[i]!));
  });
});

function fakeHost() {
  const listeners = new Map<string, (() => void)[]>();
  const host: SignalHost = {
    on(signal, l) {
      listeners.set(signal, [...(listeners.get(signal) ?? []), l]);
    },
    off(signal, l) {
      listeners.set(signal, (listeners.get(signal) ?? []).filter((x) => x !== l));
    },
  };
  const emit = (signal: string) => [...(listeners.get(signal) ?? [])].forEach((l) => l());
  const count = () => [...listeners.values()].reduce((n, l) => n + l.length, 0);
  return { host, emit, count };
}

describe("createInterrupts", () => {
  test("every signal reaches the handler, and says which one it was", () => {
    const h = fakeHost();
    const seen: (string | undefined)[] = [];
    const off = createInterrupts({ host: h.host, exit: () => {}, killBackground: () => {} })((s) => seen.push(s));
    h.emit("SIGINT");
    h.emit("SIGTERM");
    h.emit("SIGHUP");
    expect(seen).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
    off();
    expect(h.count()).toBe(0);
  });

  test("a handler written for Ctrl+C alone (no argument) keeps working", () => {
    const h = fakeHost();
    let n = 0;
    createInterrupts({ host: h.host, exit: () => {}, killBackground: () => {} })(() => n++);
    h.emit("SIGTERM");
    expect(n).toBe(1);
  });

  test("SIGTERM that the front-end does not act on ends the process after the grace period and kills background groups", async () => {
    const h = fakeHost();
    const log: string[] = [];
    createInterrupts({
      host: h.host,
      exit: (c) => log.push(`exit ${c}`),
      killBackground: () => log.push("kill"),
      forceExitAfterMs: 30,
    })(() => log.push("handler"));
    h.emit("SIGTERM");
    expect(log).toEqual(["handler"]);
    await new Promise((r) => setTimeout(r, 80));
    expect(log).toEqual(["handler", "kill", "exit 143"]);
  });

  test("a second SIGHUP ends the process at once", () => {
    const h = fakeHost();
    const log: string[] = [];
    createInterrupts({ host: h.host, exit: (c) => log.push(`exit ${c}`), killBackground: () => log.push("kill"), forceExitAfterMs: 60_000 })(() =>
      log.push("handler"),
    );
    h.emit("SIGHUP");
    h.emit("SIGHUP");
    expect(log).toEqual(["handler", "kill", "exit 129"]);
  });

  test("unsubscribing cancels the pending forced exit", async () => {
    const h = fakeHost();
    const log: string[] = [];
    const off = createInterrupts({ host: h.host, exit: (c) => log.push(`exit ${c}`), killBackground: () => {}, forceExitAfterMs: 30 })(() => {});
    h.emit("SIGTERM");
    off();
    await new Promise((r) => setTimeout(r, 80));
    expect(log).toEqual([]);
  });

  test("Ctrl+C never forces an exit", async () => {
    const h = fakeHost();
    const log: string[] = [];
    createInterrupts({ host: h.host, exit: (c) => log.push(`exit ${c}`), killBackground: () => {}, forceExitAfterMs: 20 })(() => {});
    h.emit("SIGINT");
    h.emit("SIGINT");
    await new Promise((r) => setTimeout(r, 60));
    expect(log).toEqual([]);
  });
});

describe("realDeps().fetchModelsDev (F1-20)", () => {
  const realFetch = globalThis.fetch;
  const answer = (make: () => Response) => {
    globalThis.fetch = (async () => make()) as unknown as typeof fetch;
    return realDeps().fetchModelsDev!();
  };
  const restore = () => void (globalThis.fetch = realFetch);

  test("returns the catalog, and refuses an error status or an oversized body", async () => {
    try {
      expect(await answer(() => new Response('{"a":1}'))).toBe('{"a":1}');
      await expect(answer(() => new Response("", { status: 503 }))).rejects.toThrow("503");
      await expect(answer(() => new Response("x", { headers: { "content-length": String(20 * 1024 * 1024) } }))).rejects.toThrow("too large");
      const chunk = new Uint8Array(9 * 1024 * 1024);
      const stream = () =>
        new ReadableStream({
          start(c) {
            c.enqueue(chunk);
            c.enqueue(chunk);
            c.close();
          },
        });
      await expect(answer(() => new Response(stream()))).rejects.toThrow("exceeded");
    } finally {
      restore();
    }
  });
});
