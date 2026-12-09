import { describe, expect, test } from "bun:test";
import { conversationItems, parseSessionLog, type SessionEntry } from "../../src/core";
import { makeAgent, ok, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";

function itemsOf(entries: readonly SessionEntry[]) {
  const text = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const parsed = parseSessionLog(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return conversationItems(parsed.log.entries);
}

describe("conversationItems", () => {
  test("keeps the user's own text apart from the injected context blocks", async () => {
    const h = makeAgent([textReply("hello"), textReply("again")], {
      contextProviders: [{ blocks: async () => ["<environment>x</environment>"] }],
    });
    await h.agent.prompt("first");
    await h.agent.prompt("second");
    expect(itemsOf(h.sink.entries)).toEqual([
      { kind: "user", text: "first" },
      { kind: "assistant_text", text: "hello" },
      { kind: "user", text: "second" },
      { kind: "assistant_text", text: "again" },
    ]);
  });

  test("lists tool calls with their arguments and results, in order", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: { a: 1 } }], { text: "calling" }), textReply("done")], {
      tools: [toolWith("t", async () => ok("result text"))],
    });
    await h.agent.prompt("go");
    expect(itemsOf(h.sink.entries)).toEqual([
      { kind: "user", text: "go" },
      { kind: "assistant_text", text: "calling" },
      { kind: "tool_call", id: "c1", name: "t", args: { a: 1 } },
      { kind: "tool_result", id: "c1", isError: false, text: "result text" },
      { kind: "assistant_text", text: "done" },
    ]);
  });

  test("an unknown call has an error result; a partial message keeps its text", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "missing", args: {} }]), waitUntilAborted([{ type: "text_delta", text: "part" }])]);
    const p = h.agent.prompt("go");
    await new Promise((r) => setTimeout(r, 30));
    h.agent.abort();
    await p;
    const items = itemsOf(h.sink.entries);
    expect(items).toContainEqual({ kind: "tool_result", id: "c1", isError: true, text: "Unknown tool: missing" });
    expect(items.at(-1)).toEqual({ kind: "assistant_text", text: "part" });
  });

  test("does not repair: a call without a result stays without one; unknown or broken entries are skipped", () => {
    const entries = [
      { type: "user/message", seq: 1, time: 0, data: { text: "hi" } },
      { type: "assistant/message", seq: 2, time: 0, data: { message: { role: "assistant", content: [{ type: "tool_call", id: "x", name: "t", args: {} }] }, usage: {} } },
      { type: "memory/capture", seq: 3, time: 0, data: {} },
      { type: "future/entry", seq: 4, time: 0, data: { a: 1 } },
      { type: "user/message", seq: 5, time: 0, data: "not an object" },
      { type: "tool/result", seq: 6, time: 0, data: { toolCallId: 5, content: [] } },
    ];
    expect(conversationItems(entries)).toEqual([
      { kind: "user", text: "hi" },
      { kind: "tool_call", id: "x", name: "t", args: {} },
    ]);
  });
});
