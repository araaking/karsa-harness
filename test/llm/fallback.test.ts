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
