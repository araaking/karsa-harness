import { describe, expect, test } from "bun:test";
import { createMemorySink, replaySession, type SessionEntry } from "../../src/core";
import { makeAgent, textOfMessage, textTool } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

function logText(entries: readonly SessionEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

/** Runs a first agent, then resumes a second one from what the first logged. */
async function firstThenResume(opts: { onSessionStart?: () => void; blocks?: () => string[] } = {}) {
  const first = makeAgent([toolCallTurn([{ id: "a", name: "t", args: {} }], { usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } }), textReply("done")], {
    tools: [textTool("t", () => "r")],
    costOf: () => 0.25,
    contextProviders: [{ blocks: async () => ["<environment>e</environment>"] }],
  });
  await first.agent.prompt("one");
  const parsed = replaySession(logText(first.sink.entries));
  if (!parsed.ok) throw new Error(parsed.error);
  const { replay } = parsed;

  const sink = createMemorySink();
  const calls = { sessionStart: 0, blocks: 0 };
  const second = makeAgent([textReply("again")], {
    sessionId: "sess-1",
    sink,
    tools: [textTool("t", () => "r")],
    costOf: () => 0.25,
    hooks: { onSessionStart: async () => void calls.sessionStart++ },
    contextProviders: [{ blocks: async () => (calls.blocks++, ["<environment>NEW</environment>"]) }],
    resume: {
      messages: replay.messages,
      lastSeq: replay.lastSeq,
      usage: { usage: replay.usage, cost: replay.cost, ...(replay.lastCall ? { lastCall: replay.lastCall } : {}), calls: replay.calls },
    },
  });
  return { first, second, sink, calls, replay };
}

describe("Agent resume", () => {
  test("the history is preloaded and sent to the model with the new prompt", async () => {
    const { second, replay } = await firstThenResume();
    expect(second.agent.messages).toEqual(replay.messages);
    await second.agent.prompt("two");
    const sent = second.llm.requests[0]!.messages;
    expect(sent).toHaveLength(replay.messages.length + 1);
    // The message is the bare prompt; the ephemeral status line is the request trailer (usage was restored).
    expect(textOfMessage(sent[sent.length - 1])).toBe("two");
    expect(second.llm.requests[0]!.trailer).toStartWith("[karsa status:");
  });

  test("no context blocks again and onSessionStart is not called again", async () => {
    const { second, calls } = await firstThenResume();
    await second.agent.prompt("two");
    expect(calls).toEqual({ sessionStart: 0, blocks: 0 });
    const last = second.agent.messages[second.agent.messages.length - 2]!;
    expect(last.role).toBe("user");
    expect(last.role === "user" && last.content).toHaveLength(1);
  });

  test("the log continues after lastSeq and has no second header", async () => {
    const { second, sink, replay } = await firstThenResume();
    await second.agent.prompt("two");
    expect(sink.entries.some((e) => e.type === "session")).toBe(false);
    const seqs = sink.entries.map((e) => (e.type === "session" ? 0 : e.seq));
    expect(seqs[0]).toBe(replay.lastSeq + 1);
    expect(seqs).toEqual(seqs.map((_, i) => replay.lastSeq + 1 + i));
  });

  test("usage and cost carry on from the log", async () => {
    const { second, replay } = await firstThenResume();
    expect(second.agent.usage).toEqual(replay.usage);
    expect(second.agent.cost).toBe(0.5);
    expect(second.agent.lastCallUsage).toEqual(replay.lastCall);
    await second.agent.prompt("two");
    expect(second.agent.cost).toBe(0.75);
    expect(second.agent.usage.input).toBe(replay.usage.input + 10);
  });

  test("an unknown earlier cost keeps the cost unknown", async () => {
    const h = makeAgent([textReply("x")], {
      resume: { messages: [], lastSeq: 0, usage: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: undefined, calls: 1 } },
    });
    await h.agent.prompt("go");
    expect(h.agent.cost).toBeUndefined();
  });

  test("the whole thing round-trips: the resumed log replays to the combined history", async () => {
    const { first, second, sink } = await firstThenResume();
    await second.agent.prompt("two");
    const all = [...first.sink.entries, ...sink.entries];
    const r = replaySession(logText(all));
    expect(r.ok && r.replay.messages).toEqual([...second.agent.messages]);
  });

  test("headerWritten false: a fresh log gets its header and seq from 1 (a review agent)", async () => {
    const seed = [{ role: "user" as const, content: [{ type: "text" as const, text: "q" }] }, { role: "assistant" as const, content: [{ type: "text" as const, text: "a" }] }];
    const h = makeAgent([textReply("fine")], { resume: { messages: seed, lastSeq: 0, headerWritten: false } });
    await h.agent.prompt("review it");
    expect(h.sink.entries[0]!.type).toBe("session");
    expect(h.sink.entries.slice(1).map((e) => (e.type === "session" ? 0 : e.seq))).toEqual([1, 2, 3, 4].slice(0, h.sink.entries.length - 1));
    expect(h.llm.requests[0]!.messages).toHaveLength(3);
  });

  test("resuming with no messages is still a first prompt (context is injected)", async () => {
    const calls = { blocks: 0, start: 0 };
    const h = makeAgent([textReply("x")], {
      resume: { messages: [], lastSeq: 3 },
      hooks: { onSessionStart: async () => void calls.start++ },
      contextProviders: [{ blocks: async () => (calls.blocks++, ["<b/>"]) }],
    });
    await h.agent.prompt("go");
    expect(calls).toEqual({ blocks: 1, start: 1 });
    expect(h.sink.entries.some((e) => e.type === "session")).toBe(false);
    expect(h.sink.entries[0]!.type === "session" ? -1 : (h.sink.entries[0] as { seq: number }).seq).toBe(4);
  });
});
