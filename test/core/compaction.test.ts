import { describe, expect, test } from "bun:test";
import {
  applyCompaction,
  buildCompactionSummary,
  replaySession,
  tryCompactMessages,
  type Message,
  type SessionEntry,
} from "../../src/core";
import { makeAgent, textTool, entriesOfType } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const usage = (input: number) => ({ input, output: 3, cacheRead: 0, cacheWrite: 0 });
const longTool = textTool("t", () => "x".repeat(1000));

function longTurns(n: number, usageAt?: (i: number) => { input: number; output: number; cacheRead: number; cacheWrite: number }): import("../support/fake-llm").Turn[] {
  return Array.from({ length: n }, (_, i) =>
    toolCallTurn([{ id: `c${i}`, name: "t", args: {} }], usageAt ? { usage: usageAt(i) } : {}),
  );
}

describe("tryCompactMessages (pure)", () => {
  const msgs: Message[] = [
    { role: "user", content: [{ type: "text", text: `first question ${"q".repeat(2000)}` }] },
    { role: "assistant", content: [{ type: "tool_call", id: "a", name: "t", args: {} }] },
    { role: "tool", toolCallId: "a", content: [{ type: "text", text: "y".repeat(3000) }] },
    { role: "assistant", content: [{ type: "text", text: "noted" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
  ];

  test("drops the older part into one summary user message and keeps the tail valid", () => {
    const r = tryCompactMessages(msgs, { enabled: true, thresholdFraction: 0.85, keepRecent: 3 });
    expect(r).toBeDefined();
    // keepRecent 3 would start at the tool result; the split steps back to its assistant call,
    // so only the (long) first user message is dropped.
    expect(r!.droppedMessages).toBe(1);
    expect(r!.messages[0]!.role).toBe("user");
    expect(JSON.stringify(r!.messages[0])).toContain("<compaction>");
    expect(r!.messages[0]).not.toBe(msgs[0]);
    expect(r!.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
    expect(r!.summary).toContain("USER: first question");
  });

  test("the cut never lands between a tool result and its call", () => {
    const out = applyCompaction(msgs, "SUM", 4);
    // keepRecent 4 would start at the tool result; it must step back to its assistant call.
    expect(out.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
    expect(out[1]!.role).toBe("assistant");
  });

  test("nothing to drop, or no shrink, means no compaction", () => {
    expect(tryCompactMessages(msgs, { enabled: true, thresholdFraction: 0.85, keepRecent: 50 })).toBeUndefined();
    const tiny: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "yo" }] },
      { role: "user", content: [{ type: "text", text: "again" }] },
      { role: "assistant", content: [{ type: "text", text: "yes" }] },
      { role: "user", content: [{ type: "text", text: "more" }] },
    ];
    // Dropping two 2-char messages cannot beat the summary header.
    expect(tryCompactMessages(tiny, { enabled: true, thresholdFraction: 0.85, keepRecent: 3 })).toBeUndefined();
  });

  test("the summary is bounded and keeps the newest lines", () => {
    const many: Message[] = Array.from({ length: 60 }, (_, i) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text: `message number ${i} ` + "z".repeat(400) }],
    }));
    const s = buildCompactionSummary(many);
    expect(s.length).toBeLessThanOrEqual(6000);
    expect(s).toContain("message number 59");
  });
});

describe("agent compaction (automatic at the window threshold)", () => {
  const limits = { contextWindow: 100_000, compaction: { keepRecent: 4 } };

  test("instead of stopping, the history is compacted and the model is called again", async () => {
    const turns = [
      ...longTurns(3, (i) => usage(i === 2 ? 90_000 : 10_000)),
      textReply("continued", { usage: usage(10) }),
    ];
    const h = makeAgent(turns, { tools: [longTool], limits });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(4);
    // The 4th request starts with the compaction summary instead of the first user message.
    const sent = h.llm.requests[3]!.messages;
    expect(JSON.stringify(sent[0])).toContain("<compaction>");
    expect(sent.map((m) => m.role)[0]).toBe("user");
    // Logged, so resume reproduces it.
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(1);
    expect(h.events.some((e) => e.type === "compaction")).toBe(true);
  });

  test("with compaction disabled the 85% guard still stops", async () => {
    const turns = [...longTurns(3, (i) => usage(i === 2 ? 90_000 : 10_000)), textReply("never")];
    const h = makeAgent(turns, {
      tools: [longTool],
      limits: { contextWindow: 100_000, compaction: { enabled: false, keepRecent: 4 } },
    });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_tokens", detail: "context_limit" });
    expect(h.llm.calls).toBe(3);
  });

  test("replay of a compacted log equals the agent history", async () => {
    const turns = [...longTurns(3), textReply("done")];
    const h = makeAgent(turns, {
      tools: [longTool],
      limits: { contextWindow: 100000, compaction: { keepRecent: 4 } },
    });
    await h.agent.prompt("go");
    expect(await h.agent.compactNow()).toBe(true);
    const text = h.sink.entries.map((e: SessionEntry) => JSON.stringify(e)).join("\n") + "\n";
    const parsed = replaySession(text);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
    expect(parsed.replay.lastCall).toBeUndefined(); // the compaction cleared it, in both
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(1);
  });

  test("compactNow is false when there is nothing older to drop", async () => {
    const h = makeAgent([textReply("hi")], { limits: { contextWindow: 100000 } });
    await h.agent.prompt("hello");
    expect(await h.agent.compactNow()).toBe(false);
  });
});
