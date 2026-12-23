import { describe, expect, test } from "bun:test";
import { parseConfig, stringifyConfig } from "../../src/config";
import {
  classifyLlmError,
  createFallbackLlmClient,
  type LlmClient,
  type LlmRequest,
  type StreamEvent,
} from "../../src/llm";

class Scripted implements LlmClient {
  readonly requests: LlmRequest[] = [];
  constructor(private readonly make: (req: LlmRequest, call: number) => StreamEvent[]) {}
  stream(request: LlmRequest): AsyncIterable<StreamEvent> {
    this.requests.push(request);
    const evs = this.make(request, this.requests.length - 1);
    return (async function* () {
      for (const e of evs) yield e;
    })();
  }
  get calls(): number {
    return this.requests.length;
  }
}

const done = (text: string): StreamEvent => ({
  type: "done",
  message: { role: "assistant", content: [{ type: "text", text }] },
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  stopReason: "end_turn",
});
const err = (error: string): StreamEvent => ({ type: "error", error });
const req = (model = "main"): LlmRequest => ({ model, system: "", messages: [], tools: [] });
const signal = new AbortController().signal;

async function collect(client: LlmClient, r: LlmRequest = req()): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const ev of client.stream(r, signal)) out.push(ev);
  return out;
}

describe("createFallbackLlmClient", () => {
  test("pre-content failure falls through to the next entry with its pinned model", async () => {
    const primary = new Scripted(() => [err("429 rate limited")]);
    const backup = new Scripted(() => [done("from backup")]);
    const client = createFallbackLlmClient([{ client: primary }, { client: backup, model: "backup-model" }]);
    const evs = await collect(client);
    expect(evs.at(-1)?.type).toBe("done");
    expect(backup.requests[0]!.model).toBe("backup-model");
    expect(primary.requests[0]!.model).toBe("main"); // untouched: live switches apply
  });

  test("auth failure is fatal: no fallback attempt, error surfaces", async () => {
    const primary = new Scripted(() => [err("401 Unauthorized: invalid api key")]);
    const backup = new Scripted(() => [done("never")]);
    const client = createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }]);
    const evs = await collect(client);
    expect(evs).toEqual([err("401 Unauthorized: invalid api key")]);
    expect(backup.calls).toBe(0);
  });

  test("error after content streamed is yielded, never restarted on the next entry", async () => {
    const primary = new Scripted(() => [{ type: "text_delta", text: "partial " }, err("stream broke")]);
    const backup = new Scripted(() => [done("never")]);
    const client = createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }]);
    const evs = await collect(client);
    expect(evs.map((e) => e.type)).toEqual(["text_delta", "error"]);
    expect(backup.calls).toBe(0);
  });

  test("cooldown skips a repeatedly failing primary until it expires", async () => {
    let t = 0;
    const primary = new Scripted(() => [err("503 overloaded")]);
    const backup = new Scripted(() => [done("ok")]);
    const client = createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }], {
      cooldownMs: 1000,
      failureThreshold: 2,
      now: () => t,
    });
    await collect(client); // failure 1 -> backup
    await collect(client); // failure 2 -> cooldown starts, backup
    expect(primary.calls).toBe(2);
    await collect(client); // cooling: primary skipped entirely
    expect(primary.calls).toBe(2);
    t += 1001; // cooldown expired
    await collect(client);
    expect(primary.calls).toBe(3);
  });

  test("all entries failing ends with the last error", async () => {
    const a = new Scripted(() => [err("network unreachable")]);
    const b = new Scripted(() => [err("503 still down")]);
    const client = createFallbackLlmClient([{ client: a }, { client: b, model: "b" }]);
    expect(await collect(client)).toEqual([err("503 still down")]);
  });

  test("error classification", () => {
    expect(classifyLlmError("401 Unauthorized")).toBe("fatal");
    expect(classifyLlmError("invalid_api_key provided")).toBe("fatal");
    expect(classifyLlmError("context window exceeded: 300000 tokens")).toBe("fatal");
    expect(classifyLlmError("model not found: gpt-x")).toBe("fatal");
    expect(classifyLlmError("429 Too Many Requests")).toBe("fallback");
    expect(classifyLlmError("429 rate limit: 400 rpm exceeded")).toBe("fallback");
    expect(classifyLlmError("400 Bad Request: invalid parameter")).toBe("fatal");
    expect(classifyLlmError("529 overloaded_error")).toBe("fallback");
    expect(classifyLlmError("fetch failed: ECONNRESET")).toBe("fallback");
  });

  test("empty stream counts toward cooldown and stamps fallback model on done", async () => {
    let t = 0;
    const emptyPrimary = new Scripted(() => []);
    const backup = new Scripted(() => [
      {
        type: "done",
        message: { role: "assistant", content: [{ type: "text", text: "from backup" }] },
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        stopReason: "end_turn",
      },
    ]);
    const client = createFallbackLlmClient([{ client: emptyPrimary }, { client: backup, model: "backup-model" }], {
      cooldownMs: 1000,
      failureThreshold: 2,
      now: () => t,
    });
    const evs1 = await collect(client);
    const done1 = evs1.find((e) => e.type === "done") as { model?: string } | undefined;
    expect(done1?.model).toBe("backup-model");
    await collect(client); // 2nd empty stream triggers cooldown
    expect(emptyPrimary.calls).toBe(2);
    await collect(client); // cooling -> skipped
    expect(emptyPrimary.calls).toBe(2);
  });
});

describe("[llm.fallback] config", () => {
  const OPTS = { defaultMemoryProvider: "default-mem" };
  const text = `
[llm]
provider = "openai-compat"
model = "main"
base_url = "https://api.example.com/v1"
api_key_env = "MAIN_KEY"

[[llm.fallback]]
provider = "anthropic"
model = "claude-x"
api_key_env = "ALT_KEY"

[[llm.fallback]]
provider = "openai-compat"
model = "local-x"
base_url = "http://localhost:11434/v1"
api_key_env = ""
`;
  test("parses entries and round-trips through stringify", () => {
    const c = parseConfig(text, OPTS);
    expect(c.llm.fallbacks).toEqual([
      { provider: "anthropic", model: "claude-x", apiKeyEnv: "ALT_KEY" },
      { provider: "openai-compat", model: "local-x", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "" },
    ]);
    expect(parseConfig(stringifyConfig(c), OPTS).llm.fallbacks).toEqual(c.llm.fallbacks);
  });

  test("openai-compat fallback without base_url is rejected", () => {
    const bad = text.replace('model = "local-x"\nbase_url = "http://localhost:11434/v1"', 'model = "local-x"');
    expect(() => parseConfig(bad, OPTS)).toThrow("llm.fallback.1.base_url");
  });

  test("cross-provider fallback without api_key_env is rejected", () => {
    const bad = text.replace('api_key_env = "ALT_KEY"\n', "");
    expect(() => parseConfig(bad, OPTS)).toThrow("llm.fallback.0.api_key_env");
  });
});

describe("fallback and cancel", () => {
  const request = { model: "m", system: "", messages: [], tools: [] };
  const done: StreamEvent = { type: "done", message: { role: "assistant", content: [] }, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" };
  const all = async (c: LlmClient, signal = new AbortController().signal) => {
    const out: StreamEvent[] = [];
    for await (const ev of c.stream(request, signal)) out.push(ev);
    return out;
  };

  test("a cancel is not a provider failure", async () => {
    let calls = 0;
    let controller = new AbortController();
    const primary: LlmClient = {
      async *stream() {
        calls++;
        if (calls <= 3) {
          controller.abort();
          yield { type: "error", error: "aborted", kind: "network" };
        } else yield done;
      },
    };
    const chain = createFallbackLlmClient([{ client: primary }, { client: { async *stream() {} } }]);
    for (let i = 0; i < 3; i++) {
      controller = new AbortController();
      expect(await all(chain, controller.signal)).toEqual([]);
    }
    expect((await all(chain))[0]?.type).toBe("done");
    expect(calls).toBe(4);
  });

  test("with everything cooling, the stored error says its kind and how long is left", async () => {
    let t = 0;
    const limited: LlmClient = {
      async *stream() {
        yield { type: "error", error: "slow down", kind: "rate_limit", retryAfterMs: 60_000 };
      },
    };
    const chain = createFallbackLlmClient([{ client: limited }], { now: () => t });
    await all(chain);
    t = 3_000;
    const [ev] = await all(chain);
    expect(ev).toMatchObject({ type: "error", kind: "rate_limit", retryAfterMs: 57_000 });
    expect((ev as { error: string }).error).toContain("slow down");
    expect((ev as { error: string }).error).toContain("57 s");
  });
});

/** A client whose stream yields `before` and then throws (an SDK or socket error that is no event). */
class Throwing implements LlmClient {
  calls = 0;
  constructor(
    private readonly failure: Error,
    private readonly before: StreamEvent[] = [],
    private readonly beforeThrow?: () => void,
  ) {}
  stream(): AsyncIterable<StreamEvent> {
    this.calls++;
    const { before, failure, beforeThrow } = this;
    return (async function* () {
      for (const e of before) yield e;
      beforeThrow?.();
      throw failure;
    })();
  }
}

describe("a client that throws instead of yielding an error (F1-20)", () => {
  test("before any content: the next entry answers", async () => {
    const primary = new Throwing(new Error("socket hang up"));
    const backup = new Scripted(() => [done("from backup")]);
    const evs = await collect(createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }]));
    expect(evs.map((e) => e.type)).toEqual(["done"]);
    expect([primary.calls, backup.calls]).toEqual([1, 1]);
  });

  test("before any content with no other entry: its message is the error", async () => {
    const evs = await collect(createFallbackLlmClient([{ client: new Throwing(new Error("socket hang up")) }]));
    expect(evs).toEqual([err("socket hang up")]);
  });

  test("a fatal one surfaces and no other entry is tried", async () => {
    const backup = new Scripted(() => [done("never")]);
    const client = createFallbackLlmClient([{ client: new Throwing(new Error("401 Unauthorized")) }, { client: backup, model: "b" }]);
    expect(await collect(client)).toEqual([err("401 Unauthorized")]);
    expect(backup.calls).toBe(0);
  });

  test("after content: the error is reported and nothing is restarted", async () => {
    const primary = new Throwing(new Error("connection reset"), [{ type: "text_delta", text: "partial " }]);
    const backup = new Scripted(() => [done("never")]);
    const evs = await collect(createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }]));
    expect(evs).toEqual([{ type: "text_delta", text: "partial " }, err("connection reset")]);
    expect(backup.calls).toBe(0);
  });

  test("because of a cancel: nothing is yielded and it counts as no failure", async () => {
    const ctl = new AbortController();
    const primary = new Throwing(new Error("aborted"), [], () => ctl.abort());
    const backup = new Scripted(() => [done("never")]);
    const client = createFallbackLlmClient([{ client: primary }, { client: backup, model: "b" }], { failureThreshold: 1 });
    const evs: StreamEvent[] = [];
    for await (const ev of client.stream(req(), ctl.signal)) evs.push(ev);
    expect(evs).toEqual([]);
    expect(backup.calls).toBe(0);
    // Not cooling down: the next request starts with the primary again.
    await collect(client);
    expect(primary.calls).toBe(2);
  });
});
