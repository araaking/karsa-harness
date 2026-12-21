// P1-12: empty-response guard (no text and no tool call): one silent retry, then an error.
import { describe, expect, test } from "bun:test";
import { replaySession } from "../../src/core";
import type { StreamEvent } from "../../src/llm/types";
import { makeAgent, entriesOfType } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";

const empty = (): StreamEvent[] => [
  {
    type: "done",
    message: { role: "assistant", content: [] },
    usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0 },
    stopReason: "end_turn",
  },
];

describe("empty response guard", () => {
  test("one empty answer is retried; it is never recorded in history or log", async () => {
    const h = makeAgent([empty(), textReply("real answer")]);
    const r = await h.agent.prompt("hi");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(2);
    expect(h.agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(entriesOfType(h.sink.entries, "assistant/message")).toHaveLength(1);
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });

  test("two empty answers in a row: stopReason error 'empty response'", async () => {
    const h = makeAgent([empty(), empty()]);
    const r = await h.agent.prompt("hi");
    expect(r.stopReason).toBe("error");
    expect(r.error).toContain("empty response");
    expect(h.agent.messages.map((m) => m.role)).toEqual(["user"]);
  });

  test("thinking alone or whitespace text counts as empty", async () => {
    const thinkingOnly: StreamEvent[] = [
      {
        type: "done",
        message: { role: "assistant", content: [{ type: "thinking", text: "hmm" }, { type: "text", text: "  \n" }] },
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        stopReason: "end_turn",
      },
    ];
    const h = makeAgent([thinkingOnly, textReply("ok")]);
    expect((await h.agent.prompt("hi")).stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(2);
  });
});
