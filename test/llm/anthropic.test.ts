import { describe, expect, test } from "bun:test";
import { createAnthropicClient, toWireMessages } from "../../src/llm/anthropic";
import type { LlmRequest, Message, StreamEvent } from "../../src/llm/types";
import { replaySession } from "../../src/core";
import { makeAgent, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";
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

const KEY = "sk-ant-test-SECRET-123456";

function client(steps: Step[], extra: Partial<Parameters<typeof createAnthropicClient>[0]> = {}) {
  const f = fakeFetch(...steps);
  const s = fakeSleep();
  const c = createAnthropicClient({ apiKey: KEY, fetch: f.fetch, sleep: s.sleep, ...extra });
  return { client: c, ...f, ...s };
}

const fx = (name: string, chunk?: number): Step => () => fixtureResponse(name, chunk);
const lastDone = (events: StreamEvent[]) => events.at(-1) as Extract<StreamEvent, { type: "done" }>;

describe("anthropic: streaming", () => {
  test("plain text; message_start usage plus cumulative message_delta usage; ping ignored", async () => {
    const events = await collect(client([fx("anthropic-text.sse")]).client);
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
    const events = await collect(client([fx("anthropic-tool-one.sse")]).client);
    expect(events.slice(0, -1)).toEqual([
      { type: "text_delta", text: "Let me look." },
      { type: "tool_call_start", id: "call_read1", name: "read" },
      { type: "tool_call_delta", id: "call_read1", argsDelta: '{"pa' },
      { type: "tool_call_delta", id: "call_read1", argsDelta: 'th":"a.t' },
      { type: "tool_call_delta", id: "call_read1", argsDelta: 'xt"}' },
      { type: "tool_call_end", id: "call_read1" },
    ]);
    const done = lastDone(events);
    expect(done.stopReason).toBe("tool_use");
    expect(done.message.content).toEqual([
      { type: "text", text: "Let me look." },
      { type: "tool_call", id: "call_read1", name: "read", args: { path: "a.txt" } },
    ]);
    expect(done.usage).toEqual({ input: 50, output: 20, cacheRead: 0, cacheWrite: 0 });
  });

  test("two tool calls in one response", async () => {
    const events = await collect(client([fx("anthropic-tool-two.sse")]).client);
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
    expect(lastDone(events).message.content).toEqual([
      { type: "tool_call", id: "call_read1", name: "read", args: { path: "a.txt" } },
      { type: "tool_call", id: "call_grep2", name: "grep", args: { pattern: "foo" } },
    ]);
  });

  test("max_tokens stop reason", async () => {
    const done = lastDone(await collect(client([fx("anthropic-max-tokens.sse")]).client));
    expect(done.stopReason).toBe("max_tokens");
    expect(done.message.content).toEqual([{ type: "text", text: "This answer is cut" }]);
  });

  test("refusal stop reason, with cache-write usage", async () => {
    const done = lastDone(await collect(client([fx("anthropic-refusal.sse")]).client));
    expect(done.stopReason).toBe("refusal");
    expect(done.message.content).toEqual([]);
    expect(done.message.stopDetails).toEqual({ category: "cyber", explanation: "Request declined by the cyber safeguard." });
    expect(done.usage).toEqual({ input: 10, output: 0, cacheRead: 0, cacheWrite: 30 });
  });

  test("invalid argument JSON sets argsError and empty args", async () => {
    const done = lastDone(await collect(client([fx("anthropic-bad-args.sse")]).client));
    const call = done.message.content[0];
    expect(call).toMatchObject({ type: "tool_call", id: "call_bad1", name: "read", args: {} });
    expect((call as { argsError?: string }).argsError).toContain("Invalid JSON");
  });

  test("thinking blocks stream as thinking deltas and are kept signed in the history", async () => {
    const events = await collect(client([fx("anthropic-thinking.sse")]).client);
    expect(events.map((e) => e.type)).toEqual([
      "thinking_delta",
      "thinking_delta",
      "thinking_end",
      "text_delta",
      "text_delta",
      "text_delta",
      "done",
    ]);
    // Thinking never leaks into the answer text.
    expect(events.filter((e) => e.type === "text_delta").map((e) => (e as { text: string }).text).join("")).toBe("Hello, wörld!");
    expect(lastDone(events).message.content).toEqual([
      {
        type: "thinking",
        text: "The user greets me. I should answer politely.",
        signature: "EqQBCgIYAhIMfakeSignatureForFixture",
      },
      { type: "text", text: "Hello, wörld!" },
    ]);
  });

  test("stop_sequence and pause_turn map to end_turn", async () => {
    for (const reason of ["stop_sequence", "pause_turn"]) {
      const r = sseResponse([
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"' + reason + '"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ]);
      expect(lastDone(await collect(client([() => r]).client)).stopReason).toBe("end_turn");
    }
  });

  test("tiny byte chunks (splits inside UTF-8) give the same events", async () => {
    for (const name of ["anthropic-text.sse", "anthropic-tool-two.sse", "anthropic-thinking.sse"]) {
      const whole = await collect(client([fx(name)]).client);
      const split = await collect(client([fx(name, 3)]).client);
      expect(split).toEqual(whole);
    }
  });

  test("an in-stream error event becomes one error event", async () => {
    const r = sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
      'event: error\ndata: {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}\n\n',
    ]);
    const events = await collect(client([() => r]).client);
    expect(events).toEqual([{ type: "error", error: "Provider error (overloaded_error): Overloaded", kind: "overloaded" }]);
  });

  test("a stream cut before message_stop is an error", async () => {
    const r = sseResponse([
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    ]);
    const events = await collect(client([() => r]).client);
    expect(events).toEqual([{ type: "error", error: "Stream ended before the model finished", kind: "network" }]);
  });
});

describe("anthropic: request", () => {
  const request: LlmRequest = {
    model: "claude-sonnet-5-5",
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
      },
      { role: "tool", toolCallId: "call_a", content: [{ type: "text", text: "file a" }] },
      { role: "tool", toolCallId: "call_b", content: [{ type: "text", text: "boom" }], isError: true },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ],
  };

  test("body and headers follow the Messages format, with cache breakpoints on system and last tool", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")]);
    await collect(c, request);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.headers["anthropic-version"]).toBe("2026-10-21");
    expect(calls[0]!.body).toEqual({
      model: "claude-sonnet-5-5",
      max_tokens: 777,
      stream: true,
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }],
      tools: [
        { name: "read", description: "Read a file", input_schema: READ_TOOL.parameters, eager_input_streaming: true },
        { name: "grep", description: "Search files", input_schema: GREP_TOOL.parameters, eager_input_streaming: true },
      ],
      messages: [
        { role: "user", content: [{ type: "text", text: "list files" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "ok" },
            { type: "tool_use", id: "call_a", name: "read", input: { path: "a" } },
            { type: "tool_use", id: "call_b", name: "grep", input: { pattern: "x" } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_a", content: "file a" },
            { type: "tool_result", tool_use_id: "call_b", content: "boom", is_error: true },
            { type: "text", text: "thanks" },
          ],
        },
      ],
    });
    for (const forbidden of ["thinking", "temperature", "top_p", "top_k", "output_config"]) {
      expect(forbidden in calls[0]!.body).toBe(false);
    }
  });

  test("options: version, autoCache and eagerInputStreaming off, effort on", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")], { version: "2099-01-01", autoCache: false, eagerInputStreaming: false, effort: "high" });
    await collect(c, request);
    const body = calls[0]!.body;
    expect(calls[0]!.headers["anthropic-version"]).toBe("2099-01-01");
    expect("cache_control" in body).toBe(false);
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools.some((t: Record<string, unknown>) => "eager_input_streaming" in t || "cache_control" in t)).toBe(false);
    expect(body.output_config).toEqual({ effort: "high" });
    expect("thinking" in body).toBe(false);
  });

  test("a request's effort overrides the configured one, and \"off\" sends none (F1-13)", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")], { effort: "high" });
    await collect(c, { ...request, effort: "low" });
    await collect(c, { ...request, effort: "off" });
    expect(calls[0]!.body.output_config).toEqual({ effort: "low" });
    expect("output_config" in calls[1]!.body).toBe(false);
  });

  test("without a system prompt and without auto caching the last tool carries the breakpoint", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")], { autoCache: false });
    await collect(c, { ...request, system: "" });
    expect(calls[0]!.body.tools[1].cache_control).toEqual({ type: "ephemeral" });
    expect(calls[0]!.body.tools[0].cache_control).toBeUndefined();
  });

  test("trailer: explicit breakpoint on the last real block, trailer block after it, no top-level cache_control", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")]);
    await collect(c, { ...REQUEST, trailer: "[karsa status: turn 2/50]" });
    const body = calls[0]!.body;
    expect("cache_control" in body).toBe(false);
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" }); // the system breakpoint stays
    const content = body.messages.at(-1).content;
    expect(content).toEqual([
      { type: "text", text: "hi", cache_control: { type: "ephemeral" } },
      { type: "text", text: "\n[karsa status: turn 2/50]" },
    ]);
  });

  test("trailer after a tool_result: the tool_result carries the breakpoint", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")]);
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "tool_call", id: "t1", name: "read", args: {} }] },
      { role: "tool", toolCallId: "t1", content: [{ type: "text", text: "data" }] },
    ];
    await collect(c, { ...REQUEST, messages, trailer: "T" });
    const content = calls[0]!.body.messages.at(-1).content;
    expect(content[0]).toEqual({ type: "tool_result", tool_use_id: "t1", content: "data", cache_control: { type: "ephemeral" } });
    expect(content.at(-1)).toEqual({ type: "text", text: "\nT" });
  });

  test("trailer with autoCache off: trailer block only, no message breakpoint", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")], { autoCache: false });
    await collect(c, { ...REQUEST, trailer: "T" });
    expect(JSON.stringify(calls[0]!.body.messages)).not.toContain("cache_control");
    expect(calls[0]!.body.messages.at(-1).content.at(-1)).toEqual({ type: "text", text: "\nT" });
  });

  test("maxTokens: sent when given, 64000 when undefined", async () => {
    const a = client([fx("anthropic-text.sse")]);
    await collect(a.client, { ...REQUEST, maxTokens: 123 });
    expect(a.calls[0]!.body.max_tokens).toBe(123);
    const b = client([fx("anthropic-text.sse")]);
    const { maxTokens: _omit, ...noMax } = REQUEST;
    await collect(b.client, noMax);
    expect(b.calls[0]!.body.max_tokens).toBe(64000);
  });

  test("two-step tool loop: thinking and redacted_thinking blocks are replayed unchanged, in place, before the tool_use", async () => {
    const { client: c, calls } = client([fx("anthropic-thinking-tool.sse"), fx("anthropic-text.sse")]);
    const first = await collect(c, { ...REQUEST, system: "SYS", tools: [READ_TOOL] });
    const assistant = lastDone(first).message;
    expect(assistant.content.map((b) => b.type)).toEqual(["thinking", "opaque", "text", "tool_call"]);

    const second: LlmRequest = {
      ...REQUEST,
      system: "SYS",
      tools: [READ_TOOL],
      messages: [
        { role: "user", content: [{ type: "text", text: "read a.txt" }] },
        assistant,
        { role: "tool", toolCallId: "call_read1", content: [{ type: "text", text: "contents of a" }] },
      ],
    };
    await collect(c, second);
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body).toEqual({
      model: "test-model",
      max_tokens: 1000,
      stream: true,
      cache_control: { type: "ephemeral" },
      system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read", description: "Read a file", input_schema: READ_TOOL.parameters, eager_input_streaming: true }],
      messages: [
        { role: "user", content: [{ type: "text", text: "read a.txt" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Need the file.", signature: "SIG-part-1|part-2" },
            { type: "redacted_thinking", data: "REDACTED-OPAQUE-DATA" },
            { type: "text", text: "Reading it." },
            { type: "tool_use", id: "call_read1", name: "read", input: { path: "a.txt" } },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "call_read1", content: "contents of a" }] },
      ],
    });
  });

  test("opaque blocks of another provider are not sent", () => {
    const wire = toWireMessages([
      { role: "user", content: [{ type: "text", text: "a" }] },
      {
        role: "assistant",
        content: [
          { type: "opaque", provider: "other", data: { type: "thinking", thinking: "x", signature: "y" } },
          { type: "text", text: "hi" },
        ],
      },
    ]);
    expect(wire[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "hi" }] });
  });

  test("custom baseUrl; no tools and no system omit those fields", async () => {
    const { client: c, calls } = client([fx("anthropic-text.sse")], { baseUrl: "https://gw.test/" });
    await collect(c, { ...REQUEST, system: "" });
    expect(calls[0]!.url).toBe("https://gw.test/v1/messages");
    expect("tools" in calls[0]!.body).toBe(false);
    expect("system" in calls[0]!.body).toBe(false);
  });

  test("images inside TOOL results become image blocks (image-only results keep content)", () => {
    const msgs: Message[] = [
      {
        role: "tool",
        toolCallId: "shot",
        content: [
          { type: "text", text: "here is the screenshot" },
          { type: "image", data: "QUJD", mediaType: "image/png" },
        ],
      },
      { role: "tool", toolCallId: "onlyimg", content: [{ type: "image", data: "REVG", mediaType: "image/jpeg" }] },
    ];
    const wire = toWireMessages(msgs);
    expect(wire).toEqual([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "shot",
            content: [
              { type: "text", text: "here is the screenshot" },
              { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
            ],
          },
          {
            type: "tool_result",
            tool_use_id: "onlyimg",
            content: [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "REVG" } }],
          },
        ],
      },
    ]);
  });

  test("toWireMessages merges consecutive same-role messages and puts tool results first", () => {
    const msgs: Message[] = [
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "user", content: [{ type: "text", text: "b" }] },
      { role: "assistant", content: [{ type: "text", text: "x" }] },
      { role: "assistant", content: [{ type: "tool_call", id: "t1", name: "read", args: {} }] },
      { role: "user", content: [{ type: "text", text: "note" }] },
      { role: "tool", toolCallId: "t1", content: [] },
    ];
    expect(toWireMessages(msgs)).toEqual([
      { role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "x" },
          { type: "tool_use", id: "t1", name: "read", input: {} },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1" }, { type: "text", text: "note" }] },
    ]);
  });
});

describe("anthropic: errors, retry, abort", () => {
  test("HTTP 401 gives one error event without the key, and is not retried", async () => {
    const body = { type: "error", error: { type: "authentication_error", message: `invalid x-api-key ${KEY}` } };
    const { client: c, calls, delays } = client([() => jsonResponse(401, body)]);
    const events = await collect(c);
    expect(events).toHaveLength(1);
    const e = events[0] as Extract<StreamEvent, { type: "error" }>;
    expect(e.error).toContain("401");
    expect(e.error).toContain("authentication_error");
    expect(e.error).toContain("invalid x-api-key");
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  test("429 then success: retried with a (fake) sleep, then a normal stream", async () => {
    const { client: c, calls, delays } = client([
      () => jsonResponse(429, { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "1" }),
      fx("anthropic-text.sse"),
    ]);
    const events = await collect(c);
    expect(calls).toHaveLength(2);
    expect(delays).toEqual([1000]);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("529 overloaded is retried like any 5xx", async () => {
    const { client: c, calls } = client([() => jsonResponse(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), fx("anthropic-text.sse")]);
    const events = await collect(c);
    expect(calls).toHaveLength(2);
    expect(events.at(-1)?.type).toBe("done");
  });

  test("retries exhausted: 5 attempts, one error event with status and provider message", async () => {
    const { client: c, calls, delays } = client([() => jsonResponse(500, { type: "error", error: { type: "api_error", message: "Internal server error" } })]);
    const events = await collect(c);
    expect(calls).toHaveLength(5);
    expect(delays).toHaveLength(4);
    expect(events).toEqual([{ type: "error", error: "HTTP 500 (api_error): Internal server error", kind: "server", status: 500 }]);
  });

  test("a connection error in the middle of the stream is NOT retried", async () => {
    const first =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n' +
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"par"}}\n\n';
    const { client: c, calls, delays } = client([() => brokenResponse(first)]);
    const events = await collect(c);
    expect(calls).toHaveLength(1);
    expect(delays).toEqual([]);
    expect(events[0]).toEqual({ type: "text_delta", text: "par" });
    expect(events.at(-1)?.type).toBe("error");
  });

  test("abort mid-stream ends the stream promptly with no error and no done", async () => {
    const first =
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"par"}}\n\n';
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

  test("a signal aborted before the call makes no request", async () => {
    const pre = new AbortController();
    pre.abort();
    const a = client([fx("anthropic-text.sse")]);
    expect(await collect(a.client, REQUEST, pre.signal)).toEqual([]);
    expect(a.calls).toHaveLength(0);
  });
});

describe("wire safety and breakpoints", () => {
  test("whitespace-only text is skipped and non-object arguments become {}", () => {
    const wire = toWireMessages([
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "\n\n" }, { type: "tool_call", id: "a", name: "t", args: ["/a"] }] },
      { role: "tool", toolCallId: "a", content: [{ type: "text", text: "  " }] },
    ]);
    expect(wire[1]!.content).toEqual([{ type: "tool_use", id: "a", name: "t", input: {} }]);
    expect(wire[2]!.content).toEqual([{ type: "tool_result", tool_use_id: "a" }]);
  });

  test("an anchored message gets a breakpoint on a copy of its last cacheable block", () => {
    const opaque = { type: "server_tool_use", id: "x" };
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "opaque", provider: "anthropic", data: opaque }, { type: "thinking", text: "t", signature: "s" }] },
      { role: "user", content: [{ type: "text", text: "next" }] },
    ];
    const wire = toWireMessages(messages, [1]);
    expect(wire[1]!.content[0]).toMatchObject({ cache_control: { type: "ephemeral" } });
    expect(wire[1]!.content[1]).not.toHaveProperty("cache_control");
    expect(opaque).toEqual({ type: "server_tool_use", id: "x" });
  });
});

describe("anthropic: failed tool results with nothing to say (BUG-50)", () => {
  const failed = (id: string, content: Extract<Message, { role: "tool" }>["content"]): Message => ({
    role: "tool",
    toolCallId: id,
    content,
    isError: true,
  });

  test("the request body carries content for blank, empty and missing error text", async () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: ["a", "b", "c"].map((id) => ({ type: "tool_call" as const, id, name: "t", args: {} })) },
      failed("a", [{ type: "text", text: "\n" }]),
      failed("b", [{ type: "text", text: "" }]),
      failed("c", []),
    ];
    const before = structuredClone(messages);
    const { client: c, calls } = client([fx("anthropic-text.sse")]);
    await collect(c, { ...REQUEST, messages, trailer: "[status]" });
    expect(calls[0]!.body.messages[2].content).toMatchObject([
      { type: "tool_result", tool_use_id: "a", is_error: true, content: "(no error output)" },
      { type: "tool_result", tool_use_id: "b", is_error: true, content: "(no error output)" },
      { type: "tool_result", tool_use_id: "c", is_error: true, content: "(no error output)" },
      { type: "text", text: "\n[status]" },
    ]);
    expect(messages).toEqual(before);
  });

  test("a tool that throws an empty message: the log keeps it, a resumed session goes out valid", async () => {
    const boom = toolWith("boom", async () => {
      throw new Error("");
    });
    const h = makeAgent([toolCallTurn([{ id: "t1", name: "boom", args: {} }]), textReply("ok")], { tools: [boom] });
    await h.agent.prompt("go");
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages[2]).toEqual(failed("t1", [{ type: "text", text: "" }]));
    expect(toWireMessages(parsed.replay.messages)[2]!.content).toEqual([
      { type: "tool_result", tool_use_id: "t1", is_error: true, content: "(no error output)" },
    ]);
  });
});

describe("a stream with broken JSON (F1-20)", () => {
  test("ends with an error event instead of a silent success", async () => {
    const { client: c } = client([() => sseResponse(["data: {not json}\n\n"])]);
    const events = await collect(c, REQUEST);
    expect(events.at(-1)).toEqual({ type: "error", error: "Malformed JSON in stream" });
  });
});
