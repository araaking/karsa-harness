// The `model/switch` log entry: written after the header, read back by replay, absent in older logs.

import { describe, expect, test } from "bun:test";
import { Agent, createMemorySink, replaySession } from "../../src/core";
import { FakeLlmClient, textReply } from "../support/fake-llm";

const header = { type: "session", version: 1, id: "s", createdAt: 1, cwd: "/p", model: "m1" };
const log = (entries: object[]) => `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`;
const entry = (seq: number, type: string, data: object) => ({ type, seq, time: 1, data });
const provider = { id: "p2", name: "Two" };

function replay(entries: object[]) {
  const parsed = replaySession(log(entries));
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.replay;
}

describe("replay of model/switch", () => {
  test("an older log has none", () => {
    const r = replay([entry(1, "user/message", { text: "hi" })]);
    expect(r.modelSwitch).toBeUndefined();
    expect(r.messages).toHaveLength(1);
  });

  test("the last one holds, and a rewind does not undo the choice", () => {
    const r = replay([
      entry(1, "user/message", { text: "one" }),
      entry(2, "model/switch", { model: "a" }),
      entry(3, "user/message", { text: "two" }),
      entry(4, "model/switch", { model: "b", provider }),
      entry(5, "conversation/rewind", { toSeq: 1 }),
    ]);
    expect(r.modelSwitch).toEqual({ model: "b", provider });
    expect(r.messages).toHaveLength(1);
  });

  test("a damaged entry is passed over", () => {
    const r = replay([entry(1, "model/switch", { model: "a", provider: { id: 3 } }), entry(2, "model/switch", { model: "" }), entry(3, "model/switch", {})]);
    expect(r.modelSwitch).toEqual({ model: "a" });
  });

  test("the mark of which provider made a block survives", () => {
    const message = {
      role: "assistant",
      content: [
        { type: "thinking", text: "t", signature: "S", origin: "p2" },
        { type: "tool_call", id: "c", name: "ls", args: {}, providerData: { x: 1 }, origin: "p2" },
        { type: "opaque", provider: "anthropic", data: { type: "redacted_thinking" }, origin: "p2" },
      ],
    };
    const r = replay([
      entry(1, "user/message", { text: "hi" }),
      entry(2, "assistant/message", { message, usage: {} }),
      entry(3, "tool/result", { toolCallId: "c", isError: false, content: [] }),
    ]);
    expect(r.messages[1]!.content).toEqual(message.content as never);
  });
});

describe("Agent.logModelSwitch", () => {
  const agent = () => {
    const sink = createMemorySink();
    const made = new Agent({ llm: new FakeLlmClient([textReply("ok"), textReply("ok")]), model: "m1", system: "s", tools: [], sessionId: "s", cwd: "/p", sink });
    return { agent: made, sink };
  };

  test("before the first prompt it waits for the header; an unused session writes nothing", async () => {
    const { agent: a, sink } = agent();
    await a.logModelSwitch({ model: "m2", provider });
    expect(sink.entries).toEqual([]);
    await a.prompt("hi");
    expect(sink.entries.map((e) => e.type)).toEqual(["session", "model/switch", "user/message", "assistant/message", "turn/end"]);
    await a.logModelSwitch({ model: "m3" });
    expect(sink.entries.at(-1)).toMatchObject({ type: "model/switch", seq: 5, data: { model: "m3" } });
  });
});
