import { describe, expect, test } from "bun:test";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import type { LlmRequest, StreamEvent } from "../../src/llm/types";
import {
  GREP_TOOL,
  READ_TOOL,
  REQUEST,
  brokenResponse,
  collect,
  fakeFetch,
  fakeSleep,
  fixtureResponse,
  hangingResponse,
  jsonResponse,
  sseResponse,
  type Step,
} from "./helpers";

const KEY = "sk-test-SECRET-123456";

function client(steps: Step[], extra: Partial<Parameters<typeof createOpenAiCompatClient>[0]> = {}) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const c = createOpenAiCompatClient({ baseUrl: "https://api.example.test/v1/", apiKey: KEY, fetch: f.fetch, sleep: s.sleep, ...extra });
  return { client: c, ...f, ...s };
}

const fx = (name: string, chunk?: number): Step => () => fixtureResponse(name, chunk);

describe("openai-compat: streaming", () => {
  test("plain text with cached-token usage", async () => {
    const { client: c } = client([fx("openai-text.sse")]);
    const events = await collect(c);
    expect(events).toEqual([
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: ", wörld" },
      { type: "text_delta", text: "!" },
      {
        type: "done",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Hello, wörld!" }],
          usage: { input: 20, output: 7, cacheRead: 100, cacheWrite: 0 },
          stopReason: "end_turn",
        },
        usage: { input: 20, output: 7, cacheRead: 100, cacheWrite: 0 },
        stopReason: "end_turn",
      },
    ]);
  });

  test("one tool call with arguments split across deltas", async () => {
    const { client: c } = client([fx("openai-tool-one.sse")]);
    const events = await collect(c);
    expect(events.slice(0, -1)).toEqual([
      { type: "text_delta", text: "Let me look." },
      { type: "tool_call_start", id: "call_read1", name: "read" },
      { type: "tool_call_delta", id: "call_read1", argsDelta: '{"pa' },
      { type: "tool_call_delta", id: "call_read1", argsDelta: 'th":"a.t' },
      { type: "tool_call_delta", id: "call_read1", argsDelta: 'xt"}' },
      { type: "tool_call_end", id: "call_read1" },
    ]);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.stopReason).toBe("tool_use");
    expect(done.message.content).toEqual([
      { type: "text", text: "Let me look." },
      { type: "tool_call", id: "call_read1", name: "read", args: { path: "a.txt" } },
    ]);
    expect(done.usage).toEqual({ input: 50, output: 20, cacheRead: 0, cacheWrite: 0 });
  });

  test("two tool calls in one response", async () => {
    const { client: c } = client([fx("openai-tool-two.sse")]);
    const events = await collect(c);
    expect(events.map((e) => e.type)).toEqual([
      "tool_call_start",
      "tool_call_delta",
      "tool_call_delta",
      "tool_call_end",
      "tool_call_start",
      "tool_call_delta",
      "tool_call_delta",
      "tool_call_end",
      "done",
    ]);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content).toEqual([
      { type: "tool_call", id: "call_read1", name: "read", args: { path: "a.txt" } },
      { type: "tool_call", id: "call_grep2", name: "grep", args: { pattern: "foo" } },
    ]);
    expect(done.stopReason).toBe("tool_use");
  });

  test("length maps to max_tokens", async () => {
    const events = await collect(client([fx("openai-length.sse")]).client);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.stopReason).toBe("max_tokens");
    expect(done.message.content).toEqual([{ type: "text", text: "This answer is cut" }]);
  });

  test("invalid argument JSON sets argsError and empty args", async () => {
    const events = await collect(client([fx("openai-bad-args.sse")]).client);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    const call = done.message.content[0];
    expect(call).toMatchObject({ type: "tool_call", id: "call_bad1", name: "read", args: {} });
    expect((call as { argsError?: string }).argsError).toContain("Invalid JSON");
  });

  test("reasoning deltas stream as thinking and land in the history, never in the answer", async () => {
    const events = await collect(client([fx("openai-reasoning.sse")]).client);
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("Hello, wörld!");
    expect(events.some((e) => e.type === "error")).toBe(false);
    expect(events.filter((e) => e.type === "thinking_delta").map((e) => (e as { text: string }).text).join("")).toBe(
      "The user greets me. I should answer politely.",
    );
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content).toEqual([
      { type: "thinking", text: "The user greets me. I should answer politely." },
      { type: "text", text: "Hello, wörld!" },
    ]);
  });

  test("images inside TOOL results are sent as parts; text-only results keep the string form", async () => {
    const { toWireMessages } = await import("../../src/llm/openai-compat");
    const wire = toWireMessages("sys", [
      {
        role: "tool",
        toolCallId: "c1",
        content: [
          { type: "text", text: "screenshot:" },
          { type: "image", data: "QUJD", mediaType: "image/png" },
        ],
      },
      { role: "tool", toolCallId: "c2", content: [{ type: "text", text: "plain" }] },
      {
        role: "tool",
        toolCallId: "c3",
        content: [{ type: "image", data: "REVG", mediaType: "image/jpeg" }],
      },
    ]);
    const tools = wire.filter((m) => m.role === "tool");
    expect(tools[0]).toMatchObject({
      content: [
        { type: "text", text: "screenshot:" },
        { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } },
      ],
    });
    expect(tools[1]).toMatchObject({ content: "plain" });
    expect(tools[2]).toMatchObject({
      content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,REVG" } }],
    });
  });

  test("a delta carrying both reasoning fields is not doubled", async () => {
    const events = await collect(
      client([
        () =>
          sseResponse([
            'data: {"choices":[{"index":0,"delta":{"reasoning_content":"THINK","reasoning":"THINK","content":"hi"},"finish_reason":null}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3}}\n\n',
            "data: [DONE]\n\n",
          ]),
      ]).client,
    );
    const deltas = events.filter((e) => e.type === "thinking_delta");
    expect(deltas.map((d) => (d.type === "thinking_delta" ? d.text : ""))).toEqual(["THINK"]);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content).toContainEqual({ type: "thinking", text: "THINK" });
  });

  test("thinking blocks are never sent back to the server", async () => {
    const { toWireMessages } = await import("../../src/llm/openai-compat");
    const wire = toWireMessages("sys", [
      {
        role: "assistant",
        content: [
          { type: "thinking", text: "SECRET-THOUGHT" },
          { type: "text", text: "answer" },
        ],
      },
    ]);
    expect(JSON.stringify(wire)).not.toContain("SECRET-THOUGHT");
  });

  test("tiny byte chunks (splits inside UTF-8) give the same events", async () => {
    for (const name of ["openai-text.sse", "openai-tool-two.sse", "openai-reasoning.sse"]) {
      const whole = await collect(client([fx(name)]).client);
      const split = await collect(client([fx(name, 3)]).client);
      expect(split).toEqual(whole);
    }
  });

  test("finish_reason mapping: content_filter -> refusal, stop with tool calls -> tool_use", async () => {
    const filtered = sseResponse([
      'data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const e1 = await collect(client([() => filtered]).client);
    expect((e1.at(-1) as Extract<StreamEvent, { type: "done" }>).stopReason).toBe("refusal");

    const odd = sseResponse([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n",
    ]);
    const e2 = await collect(client([() => odd]).client);
    expect((e2.at(-1) as Extract<StreamEvent, { type: "done" }>).stopReason).toBe("tool_use");
  });

  test("tool calls that reuse index 0 with different ids stay separate", async () => {
    const r = sseResponse([
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c2","function":{"name":"grep","arguments":"{}"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    ]);
    const events = await collect(client([() => r]).client);
    const done = events.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content.map((c) => (c.type === "tool_call" ? c.id : ""))).toEqual(["c1", "c2"]);
  });

  test("usage: cache writes reported by the provider are split out of input", async () => {
    const r = sseResponse([
      'data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":200,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":120,"cache_write_tokens":50}}}\n\n',
      "data: [DONE]\n\n",
    ]);
    const done = (await collect(client([() => r]).client)).at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.usage).toEqual({ input: 30, output: 3, cacheRead: 120, cacheWrite: 50 });
  });

  test("a stream that ends without finish_reason is an error, not a silent success", async () => {
    const r = sseResponse(['data: {"choices":[{"index":0,"delta":{"content":"x"},"finish_reason":null}]}\n\n']);
    const events = await collect(client([() => r]).client);
    expect(events.at(-1)).toEqual({ type: "error", error: "Stream ended before the model finished", kind: "network" });
  });

  test("an in-stream provider error becomes one error event", async () => {
    const r = sseResponse(['data: {"error":{"message":"server overloaded","type":"server_error"}}\n\n']);
    const events = await collect(client([() => r]).client);
    expect(events).toEqual([{ type: "error", error: "Provider error: server overloaded", kind: "server" }]);
  });
});

describe("openai-compat: request", () => {
  const request: LlmRequest = {
    model: "gpt-5",
    system: "SYS",
    maxTokens: 777,
    tools: [READ_TOOL, GREP_TOOL],
    messages: [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "ok" },
          { type: "tool_call", id: "call_a", name: "read", args: { path: "a" } },
          { type: "tool_call", id: "call_b", name: "grep", args: { pattern: "x" } },
        ],
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        stopReason: "tool_use",
      },
      { role: "tool", toolCallId: "call_a", content: [{ type: "text", text: "file a" }] },
      { role: "tool", toolCallId: "call_b", content: [{ type: "text", text: "boom" }], isError: true },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ],
  };

  test("an empty api key sends no authorization header", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")], { apiKey: "" });
    await collect(c, request);
    expect(calls).toHaveLength(1);
    expect(Object.keys(calls[0]!.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(calls[0]!.headers["content-type"]).toBe("application/json");
  });

  test("body and headers follow the Chat Completions format", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")], { headers: { "x-extra": "1" } });
    await collect(c, request);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.example.test/v1/chat/completions");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers["x-extra"]).toBe("1");
    expect(calls[0]!.body).toEqual({
      model: "gpt-5",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 777,
      messages: [
        { role: "system", content: "SYS" },
        { role: "user", content: "list files" },
        {
          role: "assistant",
          content: "ok",
          tool_calls: [
            { id: "call_a", type: "function", function: { name: "read", arguments: '{"path":"a"}' } },
            { id: "call_b", type: "function", function: { name: "grep", arguments: '{"pattern":"x"}' } },
          ],
        },
        { role: "tool", tool_call_id: "call_a", content: "file a" },
        { role: "tool", tool_call_id: "call_b", content: "boom" },
        { role: "user", content: "thanks" },
      ],
      tools: [
        { type: "function", function: { name: "read", description: "Read a file", parameters: READ_TOOL.parameters } },
        { type: "function", function: { name: "grep", description: "Search files", parameters: GREP_TOOL.parameters } },
      ],
    });
  });

  test("maxTokens undefined: no limit parameter is sent at all", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")]);
    const { maxTokens: _omit, ...noMax } = REQUEST;
    await collect(c, noMax);
    expect("max_tokens" in calls[0]!.body).toBe(false);
    expect("max_completion_tokens" in calls[0]!.body).toBe(false);
  });

  test("opaque blocks (another provider's thinking) are never sent", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")]);
    await collect(c, {
      ...REQUEST,
      messages: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        {
          role: "assistant",
          content: [
            { type: "opaque", provider: "anthropic", data: { type: "thinking", thinking: "SECRET-THOUGHT", signature: "s" } },
            { type: "text", text: "hi" },
          ],
        },
      ],
    });
    expect(JSON.stringify(calls[0]!.body)).not.toContain("SECRET-THOUGHT");
    expect(calls[0]!.body.messages[2]).toEqual({ role: "assistant", content: "hi" });
  });

  test("provider extras on a tool call (extra_content) are kept and sent back unchanged", async () => {
    const { client: c, calls } = client([fx("openai-extra-content.sse"), fx("openai-text.sse")]);
    const first = await collect(c);
    const done = first.at(-1) as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content).toEqual([
      {
        type: "tool_call",
        id: "call_x1",
        name: "read",
        args: { path: "a.txt" },
        providerData: { extra_content: { google: { thought_signature: "SIG123" } } },
      },
    ]);
    await collect(c, {
      ...REQUEST,
      messages: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        done.message,
        { role: "tool", toolCallId: "call_x1", content: [{ type: "text", text: "ok" }] },
      ],
    });
    expect(calls[1]!.body.messages[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_x1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' },
          extra_content: { google: { thought_signature: "SIG123" } },
        },
      ],
    });
  });

  test("maxTokensParam selects the limit field; no tools means no tools field; tool-only assistant has null content", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")], { maxTokensParam: "max_completion_tokens" });
    await collect(c, {
      ...REQUEST,
      messages: [
        { role: "user", content: [{ type: "text", text: "go" }] },
        { role: "assistant", content: [{ type: "tool_call", id: "c", name: "read", args: {} }] },
      ],
    });
    const body = calls[0]!.body;
    expect(body.max_completion_tokens).toBe(1000);
    expect("max_tokens" in body).toBe(false);
    expect("tools" in body).toBe(false);
    expect(body.messages[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
    });
  });
});

describe("openai-compat: trailer", () => {
  test("the trailer is appended to the last message of the outgoing request only", async () => {
    const { client: c, calls } = client([fx("openai-text.sse")]);
    await collect(c, { ...REQUEST, trailer: "[karsa status: turn 2/50]" });
    const msgs = calls[0]!.body.messages;
    expect(msgs.at(-1).content).toBe("hi\n\n[karsa status: turn 2/50]");
    expect(REQUEST.messages[0]!.content).toEqual([{ type: "text", text: "hi" }]);
  });
});

describe("openai-compat: errors, retry, abort", () => {
  test("HTTP 401 gives one error event without the key, and is not retried", async () => {
    const body = { error: { message: `Incorrect API key provided: ${KEY}`, type: "invalid_request_error" } };
    const { client: c, calls, delays } = client([() => jsonResponse(401, body)]);
    const events = await collect(c);
    expect(events).toHaveLength(1);
    const e = events[0] as Extract<StreamEvent, { type: "error" }>;
    expect(e.type).toBe("error");
    expect(e.error).toContain("401");
    expect(e.error).toContain("Incorrect API key");
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("429 then success: retried with a (fake) sleep, then a normal stream", async () => {
    const { client: c, calls, delays } = client([() => jsonResponse(429, { error: { message: "slow down" } }, { "retry-after": "1" }), fx("openai-text.sse")]);
    const events = await collect(c);
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([1000]);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("a network error is retried too", async () => {
    const { client: c, calls } = client([new Error("fetch failed"), fx("openai-text.sse")]);
    const events = await collect(c);
    expect(calls).toHaveLength(2);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("retries exhausted: 5 attempts, one error event with status and provider message", async () => {
    const { client: c, calls, delays } = client([() => jsonResponse(503, { error: { message: "unavailable" } })]);
    const events = await collect(c);
    expect(calls).toHaveLength(5);
    expect(delays).toHaveLength(4);
    expect(events).toEqual([{ type: "error", error: "HTTP 503: unavailable", kind: "overloaded", status: 503 }]);
  });

  test("network failure on every attempt: error event, key not leaked", async () => {
    const { client: c } = client([new Error(`connect failed for ${KEY}`)]);
    const events = await collect(c);
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe("error");
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  test("a connection error in the middle of the stream is NOT retried", async () => {
    const first = 'data: {"choices":[{"index":0,"delta":{"content":"par"},"finish_reason":null}]}\n\n';
    const { client: c, calls, delays } = client([() => brokenResponse(first)]);
    const events = await collect(c);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(events[0]).toEqual({ type: "text_delta", text: "par" });
    expect(events.at(-1)?.type).toBe("error");
  });

  test("abort mid-stream ends the stream promptly with no error and no done", async () => {
    const first = 'data: {"choices":[{"index":0,"delta":{"content":"par"},"finish_reason":null}]}\n\n';
    const { client: c } = client([() => hangingResponse(first)]);
    const controller = new AbortController();
    const events: StreamEvent[] = [];
    const run = (async () => {
      for await (const e of c.stream(REQUEST, controller.signal)) {
        events.push(e);
        controller.abort();
      }
    })();
    expect(await Promise.race([run.then(() => "ended"), Bun.sleep(1000).then(() => "hung")])).toBe("ended");
    expect(events).toEqual([{ type: "text_delta", text: "par" }]);
  });

  test("a signal aborted before the call makes no request; abort during backoff makes no further request", async () => {
    const pre = new AbortController();
    pre.abort();
    const a = client([fx("openai-text.sse")]);
    expect(await collect(a.client, REQUEST, pre.signal)).toEqual([]);
    expect(a.calls).toHaveLength(0);

    const during = new AbortController();
    const f = fakeFetch(() => jsonResponse(503, {}));
    const c = createOpenAiCompatClient({
      baseUrl: "https://x.test/v1",
      apiKey: KEY,
      fetch: f.fetch,
      sleep: async () => during.abort(),
    });
    expect(await collect(c, REQUEST, during.signal)).toEqual([]);
    expect(f.calls).toHaveLength(1);
  });
});

describe("openai-compat: blank text on the wire", () => {
  test("blank tool results get text in the request body, ahead of the trailer", async () => {
    const messages: LlmRequest["messages"] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: ["a", "b", "c"].map((id) => ({ type: "tool_call" as const, id, name: "t", args: {} })) },
      { role: "tool", toolCallId: "a", content: [{ type: "text", text: "\n" }], isError: true },
      { role: "tool", toolCallId: "b", content: [] },
      { role: "tool", toolCallId: "c", content: [{ type: "text", text: "" }], isError: true },
    ];
    const before = structuredClone(messages);
    const { client: c, calls } = client([fx("openai-text.sse")]);
    await collect(c, { ...REQUEST, messages, trailer: "[status]" });
    const tools = (calls[0]!.body.messages as { role: string; content: unknown }[]).filter((m) => m.role === "tool");
    expect(tools.map((m) => m.content)).toEqual(["(no error output)", "(no output)", "(no error output)\n\n[status]"]);
    expect(messages).toEqual(before);
  });

  test("blank assistant and user messages get text; reasoning is kept", async () => {
    const { toWireMessages } = await import("../../src/llm/openai-compat");
    const wire = toWireMessages(
      "",
      [
        { role: "user", content: [{ type: "text", text: "" }] },
        // A response cut off (max_tokens) or refused before any text stays in the history.
        { role: "assistant", content: [] },
        { role: "assistant", content: [{ type: "thinking", text: "hmm", field: "reasoning_content" }, { type: "text", text: "\n" }] },
      ],
      true,
    );
    expect(wire).toEqual([
      { role: "user", content: "(empty message)" },
      { role: "assistant", content: "(no output)" },
      { role: "assistant", content: "(no output)", reasoning_content: "hmm" },
    ]);
  });
});

describe("reasoning_effort (F1-13)", () => {
  test("is sent only when set; a 400 naming it is retried once without it, with one notice", async () => {
    const notices: string[] = [];
    const ok = () => sseResponse(['data: {"choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    const { client: c, calls } = client(
      [ok, () => jsonResponse(400, { error: { message: "Unrecognized request argument: reasoning_effort" } }), ok, ok],
      { onNotice: (m) => notices.push(m) },
    );
    await collect(c, REQUEST);
    expect(calls[0]!.body).not.toHaveProperty("reasoning_effort");
    const events = await collect(c, { ...REQUEST, effort: "max" });
    expect(calls[1]!.body.reasoning_effort).toBe("high");
    expect(calls[2]!.body).not.toHaveProperty("reasoning_effort");
    expect(events.some((e) => e.type === "done")).toBe(true);
    await collect(c, { ...REQUEST, effort: "low" });
    expect(calls[3]!.body).not.toHaveProperty("reasoning_effort");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("reasoning_effort");
  });
});

describe("a stream with broken JSON (F1-20)", () => {
  test("ends with an error event instead of a silent success", async () => {
    const { client: c } = client([() => sseResponse(["data: {not json}\n\n"])]);
    const events = await collect(c, REQUEST);
    expect(events.at(-1)).toEqual({ type: "error", error: "Malformed JSON in stream" });
  });
});
