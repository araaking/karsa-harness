import { describe, expect, test } from "bun:test";
import { createAnthropicClient } from "../../src/llm/anthropic";
import { classifyLlmError, createFallbackLlmClient } from "../../src/llm/fallback";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import type { LlmClient, LlmErrorKind, LlmRequest, StreamEvent } from "../../src/llm/types";
import { REQUEST, collect, fakeFetch, fakeSleep, jsonResponse, sseResponse } from "./helpers";

describe("adapters carry kind / status / retryAfterMs", () => {
  test("anthropic: HTTP 429 with a long retry-after -> rate_limit with retryAfterMs", async () => {
    const f = fakeFetch(() =>
      jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "slow" } }, { "retry-after": "120" }),
    );
    const c = createAnthropicClient({ apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const ev = (await collect(c, REQUEST))[0]!;
    expect(ev).toMatchObject({ type: "error", kind: "rate_limit", status: 429, retryAfterMs: 120_000 });
  });

  test("anthropic: 401 -> auth; in-stream overloaded_error/rate_limit_error/invalid_request_error", async () => {
    const f = fakeFetch(() => jsonResponse(401, { type: "error", error: { type: "authentication_error", message: "bad key" } }));
    const c = createAnthropicClient({ apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    expect((await collect(c, REQUEST))[0]).toMatchObject({ kind: "auth", status: 401 });
    const cases: [string, LlmErrorKind][] = [
      ["overloaded_error", "overloaded"],
      ["rate_limit_error", "rate_limit"],
      ["invalid_request_error", "invalid_request"],
      ["api_error", "server"],
    ];
    for (const [type, kind] of cases) {
      const r = sseResponse([`event: error\ndata: {"type":"error","error":{"type":"${type}","message":"x"}}\n\n`]);
      const cl = createAnthropicClient({ apiKey: "k", fetch: fakeFetch(() => r).fetch, sleep: fakeSleep().sleep });
      expect((await collect(cl, REQUEST))[0]).toMatchObject({ type: "error", kind });
    }
  });

  test("openai-compat: 503 -> overloaded, transport failure -> network, in-stream rate_limit_exceeded", async () => {
    const f = fakeFetch(() => jsonResponse(503, { error: { message: "down" } }));
    const c = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    expect((await collect(c, REQUEST))[0]).toMatchObject({ kind: "overloaded", status: 503 });
    const net = createOpenAiCompatClient({
      baseUrl: "https://x.test/v1",
      apiKey: "k",
      fetch: () => Promise.reject(new Error("ECONNRESET")),
      sleep: fakeSleep().sleep,
    });
    expect((await collect(net, REQUEST))[0]).toMatchObject({ kind: "network" });
    const r = sseResponse(['data: {"error":{"message":"slow down","code":"rate_limit_exceeded"}}\n\n']);
    const cl = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: fakeFetch(() => r).fetch, sleep: fakeSleep().sleep });
    expect((await collect(cl, REQUEST))[0]).toMatchObject({ kind: "rate_limit" });
  });
});

class Scripted implements LlmClient {
  calls = 0;
  constructor(private readonly make: () => StreamEvent[]) {}
  stream(): AsyncIterable<StreamEvent> {
    this.calls++;
    const evs = this.make();
    return (async function* () {
      for (const e of evs) yield e;
    })();
  }
}
const ok: StreamEvent = {
  type: "done",
  message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  stopReason: "end_turn",
};
const kerr = (kind: LlmErrorKind, extra: { retryAfterMs?: number; error?: string } = {}): StreamEvent => ({
  type: "error",
  error: extra.error ?? `${kind} failure`,
  kind,
  ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {}),
});
const req: LlmRequest = { model: "m", system: "", messages: [], tools: [] };
const sig = new AbortController().signal;
async function run(c: LlmClient): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const e of c.stream(req, sig)) out.push(e);
  return out;
}

describe("fallback classifies by kind", () => {
  test("kind decides, even against misleading text; regex only without a kind", () => {
    expect(classifyLlmError({ error: "all good words", kind: "auth" })).toBe("fatal");
    expect(classifyLlmError({ error: "401 Unauthorized", kind: "overloaded" })).toBe("fallback");
    for (const k of ["refusal", "invalid_request", "context_overflow"] as const)
      expect(classifyLlmError({ error: "x", kind: k })).toBe("fatal");
    for (const k of ["rate_limit", "overloaded", "server", "network", "image_rejected"] as const)
      expect(classifyLlmError({ error: "x", kind: k })).toBe("fallback");
    expect(classifyLlmError({ error: "401 Unauthorized" })).toBe("fatal"); // regex fallback
    expect(classifyLlmError({ error: "weird", kind: "other" })).toBe("fallback");
  });

  test("kind auth does not fall back; overloaded does", async () => {
    const backup = new Scripted(() => [ok]);
    const auth = new Scripted(() => [kerr("auth", { error: "nope" })]);
    const r1 = await run(createFallbackLlmClient([{ client: auth }, { client: backup }]));
    expect(r1).toEqual([kerr("auth", { error: "nope" })]);
    expect(backup.calls).toBe(0);
    const busy = new Scripted(() => [kerr("overloaded", { error: "busy" })]);
    const r2 = await run(createFallbackLlmClient([{ client: busy }, { client: backup }]));
    expect(r2.at(-1)?.type).toBe("done");
  });

  test("rate_limit/overloaded cool down at once for retryAfterMs; network for 15 s", async () => {
    let t = 0;
    const primary = new Scripted(() => [kerr("overloaded", { retryAfterMs: 5000 })]);
    const backup = new Scripted(() => [ok]);
    const c = createFallbackLlmClient([{ client: primary }, { client: backup }], { now: () => t });
    await run(c);
    expect(primary.calls).toBe(1);
    await run(c); // cooling after ONE failure
    expect(primary.calls).toBe(1);
    t = 4999;
    await run(c);
    expect(primary.calls).toBe(1);
    t = 5001;
    await run(c);
    expect(primary.calls).toBe(2);

    let t2 = 0;
    const net = new Scripted(() => [kerr("network")]);
    const c2 = createFallbackLlmClient([{ client: net }, { client: new Scripted(() => [ok]) }], { now: () => t2 });
    await run(c2);
    await run(c2);
    expect(net.calls).toBe(1);
    t2 = 15_001;
    await run(c2);
    expect(net.calls).toBe(2);
  });

  test("with everything cooling, an entry is probed at most once per 30 s", async () => {
    let t = 0;
    const a = new Scripted(() => [kerr("rate_limit", { retryAfterMs: 600_000 })]);
    const b = new Scripted(() => [kerr("rate_limit", { retryAfterMs: 600_000 })]);
    const c = createFallbackLlmClient([{ client: a }, { client: b }], { now: () => t });
    await run(c);
    expect([a.calls, b.calls]).toEqual([1, 1]);
    t = 10_000;
    const out = await run(c); // both cooling, probed <30 s ago: nobody is called
    expect([a.calls, b.calls]).toEqual([1, 1]);
    expect(out[0]).toMatchObject({ type: "error" });
    t = 31_000;
    await run(c);
    expect([a.calls, b.calls]).toEqual([2, 2]);
  });

  test("when every entry fails, the last error keeps its kind", async () => {
    const a = new Scripted(() => [kerr("network")]);
    const b = new Scripted(() => [kerr("overloaded", { retryAfterMs: 1 })]);
    const out = await run(createFallbackLlmClient([{ client: a }, { client: b }]));
    expect(out).toEqual([kerr("overloaded", { retryAfterMs: 1 })]);
  });
});
