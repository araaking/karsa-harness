// A history that crosses providers: what only its maker can read is not sent to another one.

import { describe, expect, test } from "bun:test";
import { toWireMessages } from "../../src/llm/anthropic";
import { bindToProvider } from "../../src/llm/origin";
import type { LlmClient, LlmRequest, Message, StreamEvent } from "../../src/llm/types";

const assistant = (origin: string | undefined): Message => ({
  role: "assistant",
  content: [
    { type: "thinking", text: "signed", signature: "SIG", ...(origin ? { origin } : {}) },
    { type: "thinking", text: "plain", field: "reasoning_content" },
    { type: "opaque", provider: "anthropic", data: { type: "redacted_thinking", data: "x" }, ...(origin ? { origin } : {}) },
    { type: "text", text: "hello" },
    { type: "tool_call", id: "t1", name: "read", args: {}, providerData: { extra: 1 }, ...(origin ? { origin } : {}) },
  ],
});

/** What a client bound to `own` (in a session whose configured primary is `home`) sends and returns. */
async function through(own: string, home: string, messages: Message[], reply?: Message) {
  let sent: LlmRequest | undefined;
  const inner: LlmClient = {
    async *stream(request) {
      sent = request;
      if (reply?.role === "assistant") {
        yield { type: "done", message: reply, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, stopReason: "end_turn" };
      }
    },
  };
  const events: StreamEvent[] = [];
  const request: LlmRequest = { model: "m", system: "", messages, tools: [] };
  for await (const ev of bindToProvider(inner, own, home).stream(request, new AbortController().signal)) events.push(ev);
  return { sent: sent!.messages, events, request };
}

const kinds = (m: Message) => m.content.map((c) => c.type);

describe("bindToProvider", () => {
  test("keeps what this provider made and drops another's", async () => {
    const own = await through("b", "a", [assistant("b")]);
    expect(own.sent).toEqual([assistant("b")]);
    const other = await through("c", "a", [assistant("b")]);
    expect(kinds(other.sent[0]!)).toEqual(["thinking", "text", "tool_call"]);
    expect(other.sent[0]!.content[0]).toMatchObject({ text: "plain" });
    expect(other.sent[0]!.content[2]).not.toHaveProperty("providerData");
    // The history itself is not touched.
    expect(other.request.messages).toEqual([assistant("b")]);
  });

  test("an unmarked block is the configured primary's", async () => {
    expect((await through("a", "a", [assistant(undefined)])).sent).toEqual([assistant(undefined)]);
    expect(kinds((await through("b", "a", [assistant(undefined)])).sent[0]!)).toEqual(["thinking", "text", "tool_call"]);
  });

  test("marks what it returns, only where there is something to keep apart", async () => {
    const { events } = await through("b", "a", [], assistant(undefined));
    const done = events[0] as Extract<StreamEvent, { type: "done" }>;
    expect(done.message.content.map((c) => ("origin" in c ? c.origin : undefined))).toEqual(["b", undefined, "b", undefined, "b"]);
  });

  test("unmarked requests and replies pass through as the same objects", async () => {
    const plain: Message = { role: "user", content: [{ type: "text", text: "hi" }] };
    const reply: Message = { role: "assistant", content: [{ type: "text", text: "yo" }] };
    const { sent, events } = await through("a", "a", [plain], reply);
    expect(sent[0]).toBe(plain);
    expect((events[0] as Extract<StreamEvent, { type: "done" }>).message).toBe(reply);
  });
});

describe("the Anthropic adapter with another provider's tool ids", () => {
  test("makes them acceptable, the same for the call and its result", () => {
    const wire = toWireMessages([
      { role: "assistant", content: [{ type: "tool_call", id: "functions.read:0", name: "read", args: {} }, { type: "tool_call", id: "toolu_01-x", name: "ls", args: {} }] },
      { role: "tool", toolCallId: "functions.read:0", content: [{ type: "text", text: "a" }] },
      { role: "tool", toolCallId: "toolu_01-x", content: [{ type: "text", text: "b" }] },
    ]);
    expect(wire[0]!.content.map((b) => b.id)).toEqual(["functions_read_0", "toolu_01-x"]);
    expect(wire[1]!.content.map((b) => b.tool_use_id)).toEqual(["functions_read_0", "toolu_01-x"]);
  });
});
