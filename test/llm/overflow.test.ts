// Structured error kind (BUG-27) and "provider sent no usage" (BUG-12) at the adapter level.
import { describe, expect, test } from "bun:test";
import { createAnthropicClient } from "../../src/llm/anthropic";
import { createFallbackLlmClient } from "../../src/llm/fallback";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import { errorKindOf } from "../../src/llm/overflow";
import type { LlmClient, StreamEvent } from "../../src/llm/types";
import { REQUEST, collect, fakeFetch, fakeSleep, jsonResponse, sseResponse } from "./helpers";

describe("errorKindOf", () => {
  test("recognises real provider overflow wording on 400/413 only", () => {
    const texts = [
      "HTTP 400 Bad Request (invalid_request_error): prompt is too long: 250000 tokens > 200000 maximum",
      "HTTP 400 Bad Request (context_length_exceeded): This model's maximum context length is 128000 tokens. However, your messages resulted in 130000 tokens.",
      "HTTP 400: Input is too long for requested model.",
      "HTTP 400: the request exceeds the model's maximum number of tokens",
    ];
    for (const t of texts) expect(errorKindOf(t, 400)).toBe("context_overflow");
    expect(errorKindOf(texts[0]!, 413)).toBe("context_overflow");
    expect(errorKindOf(texts[0]!)).toBe("context_overflow"); // in-stream error: no status
    expect(errorKindOf(texts[0]!, 500)).toBe("server"); // not overflow; classified by status
    expect(errorKindOf("HTTP 429: Rate limit reached for tokens per min", 429)).toBe("rate_limit");
    expect(errorKindOf("HTTP 401: invalid api key", 401)).toBe("auth");
    expect(errorKindOf("HTTP 400: invalid tool schema", 400)).toBe("invalid_request");
  });
});

describe("adapters tag context overflow", () => {
  test("anthropic: HTTP 400 prompt is too long", async () => {
    const f = fakeFetch(() =>
      jsonResponse(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" } }),
    );
    const c = createAnthropicClient({ apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const events = await collect(c, REQUEST);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "error", kind: "context_overflow" });
  });

  test("openai-compat: HTTP 400 context_length_exceeded", async () => {
    const f = fakeFetch(() =>
      jsonResponse(400, { error: { code: "context_length_exceeded", message: "This model's maximum context length is 8192 tokens." } }),
    );
    const c = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const events = await collect(c, REQUEST);
    expect(events[0]).toMatchObject({ type: "error", kind: "context_overflow" });
  });

  test("an ordinary 400 is an invalid_request, not an overflow", async () => {
    const f = fakeFetch(() => jsonResponse(400, { error: { message: "bad tool schema" } }));
    const c = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const events = await collect(c, REQUEST);
    expect(events[0]).toEqual({ type: "error", error: expect.stringContaining("bad tool schema"), kind: "invalid_request", status: 400 });
    expect((events[0] as { kind?: string }).kind).not.toBe("context_overflow");
  });

  test("fallback: overflow stays terminal (no switch to the next entry) and keeps its kind", async () => {
    let backupCalls = 0;
    const primary: LlmClient = {
      stream: () =>
        (async function* (): AsyncGenerator<StreamEvent> {
          yield { type: "error", error: "HTTP 400: prompt is too long", kind: "context_overflow" };
        })(),
    };
    const backup: LlmClient = {
      stream: () => {
        backupCalls++;
        return (async function* (): AsyncGenerator<StreamEvent> {})();
      },
    };
    const c = createFallbackLlmClient([{ client: primary }, { client: backup }]);
    const events = await collect(c, REQUEST);
    expect(events).toEqual([{ type: "error", error: "HTTP 400: prompt is too long", kind: "context_overflow" }]);
    expect(backupCalls).toBe(0);
  });
});

describe("usageMissing", () => {
  const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const noUsage = [
    chunk({ choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }),
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ];

  test("openai-compat: a stream without a usage chunk is flagged", async () => {
    const f = fakeFetch(() => sseResponse(noUsage));
    const c = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const events = await collect(c, REQUEST);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.type).toBe("done");
    expect(done.usageMissing).toBe(true);
    expect(done.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test("openai-compat: a reported usage is not flagged", async () => {
    const f = fakeFetch(() =>
      sseResponse([...noUsage.slice(0, 2), chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }), "data: [DONE]\n\n"]),
    );
    const c = createOpenAiCompatClient({ baseUrl: "https://x.test/v1", apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const done = (await collect(c, REQUEST)).at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.usageMissing).toBeUndefined();
    expect(done.usage.input).toBe(10);
  });
});

describe("image rejections are tagged image_rejected (BUG-32)", () => {
  test("provider wordings for a refused image", async () => {
    const { errorKindOf } = await import("../../src/llm/overflow");
    const cases: [string, number | undefined][] = [
      ["messages.0.content.1.image.source.base64: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes", 400],
      ["Could not process image", 400],
      ["Invalid image.", 400],
      ["image_url is only supported by certain models.", 400],
      ["This model does not support image input", 400],
      ["No endpoints found that support image input", 404],
      ["Unsupported image format: image/heic", 415],
      ["stream error: failed to decode image", undefined],
    ];
    for (const [text, status] of cases) expect([text, errorKindOf(text, status)]).toEqual([text, "image_rejected"]);
  });

  test("overflow still wins, and unrelated or server-side errors get no kind", async () => {
    const { errorKindOf } = await import("../../src/llm/overflow");
    expect(errorKindOf("prompt is too long: 300000 tokens > 200000 maximum", 400)).toBe("context_overflow");
    expect(errorKindOf("invalid x-api-key", 401)).toBe("auth");
    expect(errorKindOf("Could not process image", 500)).toBe("server");
    expect(errorKindOf("rate limit exceeded", 429)).toBe("rate_limit");
    expect(errorKindOf("messages.1.content: tool_use ids must be unique", 400)).toBe("invalid_request");
  });
});
