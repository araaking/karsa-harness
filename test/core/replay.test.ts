import { describe, expect, test } from "bun:test";
import {
  conversationItems,
  INTERRUPTED_TEXT,
  parseSessionLog,
  repairMessages,
  replayEntries,
  replaySession,
  type ReplayResult,
  type SessionEntry,
} from "../../src/core";
import type { Message } from "../../src/llm/types";
import { makeAgent, ok, textTool, toolWith, type Harness } from "../support/agent-helpers";
import { errorTurn, maxTokensTurn, refusalTurn, textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";

/** The log text of a run, as the file sink would write it. */
function logText(entries: readonly SessionEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

function replayOf(h: Harness): ReplayResult {
  const r = replaySession(logText(h.sink.entries));
  if (!r.ok) throw new Error(r.error);
  return r.replay;
}

/** The core claim: replaying the log gives the history the agent had, message for message. */
function expectSameHistory(h: Harness): void {
  expect(replayOf(h).messages).toEqual([...h.agent.messages]);
}

describe("replay: equals the agent's own history", () => {
  test("a plain text prompt, with context blocks in the first user message only", async () => {
    const h = makeAgent([textReply("one"), textReply("two")], {
      contextProviders: [{ blocks: async () => ["<environment>x</environment>", "<skills>y</skills>"] }],
    });
    await h.agent.prompt("first");
    await h.agent.prompt("second");
    expectSameHistory(h);
    const first = replayOf(h).messages[0]!;
    expect(first.role === "user" && first.content.map((c) => (c.type === "text" ? c.text : ""))).toEqual([
      "<environment>x</environment>",
      "<skills>y</skills>",
      "first",
    ]);
  });

  test("tool calls and results, including an error result", async () => {
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "a", name: "t", args: { n: 1 } },
          { id: "b", name: "bad", args: {} },
        ]),
        textReply("done"),
      ],
      {
        tools: [
          textTool("t", () => "fine"),
          toolWith("bad", async () => {
            throw new Error("boom");
          }),
        ],
      },
    );
    await h.agent.prompt("go");
    expectSameHistory(h);
    const tools = replayOf(h).messages.filter((m) => m.role === "tool");
    expect(tools.map((m) => (m.role === "tool" ? m.isError : null))).toEqual([false, true]);
  });

  test("a denied call and an unknown tool become ordinary results", async () => {
    const h = makeAgent(
      [toolCallTurn([{ id: "a", name: "t", args: {} }, { id: "b", name: "nope", args: {} }]), textReply("ok")],
      {
        tools: [textTool("t", () => "never runs")],
        hooks: { beforeToolCall: async () => ({ decision: "deny", source: "rule", reason: "no" }) },
      },
    );
    await h.agent.prompt("go");
    expectSameHistory(h);
  });

  test("an interrupted tool call (abort while the tool runs)", async () => {
    const h = makeAgent([toolCallTurn([{ id: "a", name: "slow", args: {} }])], {
      tools: [
        toolWith("slow", (_id, _p, signal) => new Promise((_r, reject) => signal?.addEventListener("abort", () => reject(new Error("x")), { once: true }))),
      ],
    });
    h.agent.subscribe((e) => {
      if (e.type === "tool_execution_start") h.agent.abort();
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expectSameHistory(h);
    const tool = replayOf(h).messages.find((m) => m.role === "tool");
    expect(tool && tool.role === "tool" && tool.content).toEqual([{ type: "text", text: INTERRUPTED_TEXT }]);
  });

  test("max_tokens with a dangling call, a refusal with calls, a partial streamed message", async () => {
    const h = makeAgent(
      [
        maxTokensTurn({ text: "cut", calls: [{ id: "m", name: "t", args: { x: 1 } }] }),
        refusalTurn("no"),
        waitUntilAborted([{ type: "text_delta", text: "par" }]),
        errorTurn("stream broke", [{ type: "text_delta", text: "half" }]),
        textReply("end"),
      ],
      { tools: [textTool("t", () => "x")] },
    );
    await h.agent.prompt("one"); // max_tokens turn, then the loop goes on (call failed) and the model refuses
    let aborted = false;
    h.agent.subscribe((e) => {
      if (e.type === "message_update" && !aborted) {
        aborted = true;
        h.agent.abort();
      }
    });
    await h.agent.prompt("two"); // cancelled with partial text
    await h.agent.prompt("three"); // stream error with partial text
    expectSameHistory(h);
    // The odd cases really happened: a partial message (no stop reason) is in the history twice.
    expect(h.agent.messages.filter((m) => m.role === "assistant" && m.stopReason === undefined)).toHaveLength(2);
  });

  test("usage, cost and the model call count come back from the log", async () => {
    const h = makeAgent([toolCallTurn([{ id: "a", name: "t", args: {} }]), textReply("ok")], {
      tools: [textTool("t", () => "x")],
      costOf: () => 0.5,
    });
    await h.agent.prompt("go");
    const r = replayOf(h);
    expect(r.usage).toEqual(h.agent.usage);
    expect(r.cost).toBe(h.agent.cost);
    expect(r.calls).toBe(2);
    expect(r.lastCall).toEqual(h.agent.lastCallUsage);
    expect(r.lastReason).toBe("end_turn");
    expect(r.lastSeq).toBe(h.sink.entries.length - 1);
    expect(r.header.system).toBe("You are a test.");
  });

  test("an unknown cost stays unknown (never 0)", async () => {
    const h = makeAgent([textReply("a")]);
    await h.agent.prompt("go");
    expect(replayOf(h).cost).toBeUndefined();
  });

  test("a partial message does not count as a model call; the cancelled call is costed as an estimate", async () => {
    const h = makeAgent([waitUntilAborted([{ type: "text_delta", text: "p" }]), textReply("b")], { costOf: () => 1 });
    let aborted = false;
    h.agent.subscribe((e) => {
      if (e.type === "message_update" && !aborted) {
        aborted = true;
        h.agent.abort();
      }
    });
    await h.agent.prompt("one");
    await h.agent.prompt("two");
    const r = replayOf(h);
    expect(r.calls).toBe(1);
    expect(r.cost).toBe(2);
    expect(r.cost).toBe(h.agent.cost);
    expect(r.usage).toEqual(h.agent.usage);
    expect(h.sink.entries.find((e) => e.type === "usage/record")).toMatchObject({ data: { reason: "cancelled", estimated: true } });
  });

  test("entries of types replay does not know are ignored", async () => {
    const h = makeAgent([textReply("x")]);
    await h.agent.prompt("go");
    await h.agent.logMemoryCapture({ captured: true });
    await h.agent.logReview({ kind: "memory", reason: "end_turn", toolCalls: [], saved: [], logPath: "p" });
    expectSameHistory(h);
  });
});

describe("replay: repairing a log that stops in the middle of a turn", () => {
  const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
  const call = (...ids: string[]): Message => ({
    role: "assistant",
    content: ids.map((id) => ({ type: "tool_call" as const, id, name: "t", args: {} })),
  });
  const result = (id: string): Message => ({ role: "tool", toolCallId: id, content: [{ type: "text", text: "r" }], isError: false });

  test("a call with no result gets an INTERRUPTED_TEXT error result", () => {
    const { messages, repaired } = repairMessages([user("go"), call("a")]);
    expect(repaired).toBe(1);
    expect(messages[2]).toEqual({ role: "tool", toolCallId: "a", content: [{ type: "text", text: INTERRUPTED_TEXT }], isError: true });
  });

  test("two calls, one result: the missing one is added right after the existing results", () => {
    const { messages } = repairMessages([user("go"), call("a", "b"), result("a"), user("next")]);
    expect(messages.map((m) => (m.role === "tool" ? `tool:${m.toolCallId}` : m.role))).toEqual(["user", "assistant", "tool:a", "tool:b", "user"]);
  });

  test("a result without a call is dropped; a complete history is unchanged", () => {
    const ok1 = [user("go"), call("a"), result("a")];
    expect(repairMessages(ok1).messages).toEqual(ok1);
    expect(repairMessages(ok1).repaired).toBe(0);
    expect(repairMessages([user("go"), result("zzz")]).messages).toEqual([user("go")]);
  });

  test("a real crash: log cut after the assistant message; the result is valid for the next prompt", async () => {
    const h = makeAgent([toolCallTurn([{ id: "a", name: "t", args: {} }]), textReply("done")], {
      tools: [textTool("t", () => "x")],
    });
    await h.agent.prompt("go");
    // Keep everything up to (and including) the assistant message with the call: a crash before the tool ran.
    const entries = h.sink.entries;
    const cut = entries.findIndex((e) => e.type === "assistant/message") + 1;
    const r = replaySession(logText(entries.slice(0, cut)));
    expect(r.ok && r.replay.repaired).toBe(1);
    expect(r.ok && r.replay.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });
});

describe("parseSessionLog", () => {
  const header = { type: "session", version: 1, id: "s", createdAt: 1, cwd: "/w", model: "m" };
  const env = (type: string, seq: number, data: unknown) => ({ type, seq, time: seq, data });
  const lines = (...objs: unknown[]) => objs.map((o) => JSON.stringify(o)).join("\n") + "\n";

  test("reads the header and the envelopes", () => {
    const r = parseSessionLog(lines(header, env("user/message", 1, { text: "hi" })));
    expect(r.ok && r.log.header.id).toBe("s");
    expect(r.ok && r.log.entries).toHaveLength(1);
    expect(r.ok && r.log.tornTail).toBe(false);
  });

  test("a torn last line is ignored and reported; validText holds only whole lines", () => {
    const text = lines(header, env("user/message", 1, { text: "hi" })) + '{"type":"assistant/mess';
    const r = parseSessionLog(text);
    expect(r.ok && r.log.tornTail).toBe(true);
    expect(r.ok && r.log.entries).toHaveLength(1);
    expect(r.ok && r.log.validText).toBe(lines(header, env("user/message", 1, { text: "hi" })));
  });

  test("a complete last line without a trailing newline is kept", () => {
    const r = parseSessionLog(lines(header).trimEnd() + "\n" + JSON.stringify(env("user/message", 1, { text: "x" })));
    expect(r.ok && r.log.entries).toHaveLength(1);
    expect(r.ok && r.log.tornTail).toBe(false);
  });

  test("an unknown version is rejected", () => {
    const r = parseSessionLog(lines({ ...header, version: 2 }));
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain("version");
  });

  test("a bad line in the middle is an error; an empty text and a missing header are errors", () => {
    expect(parseSessionLog(lines(header, env("user/message", 1, { text: "a" })).replace("user/message", "user/mess") + "{bad\n" + lines(env("x", 3, {})) ).ok).toBe(false);
    expect(parseSessionLog("").ok).toBe(false);
    expect(parseSessionLog(lines(env("user/message", 1, { text: "a" }))).ok).toBe(false);
    expect(parseSessionLog("not json\n").ok).toBe(false);
  });

  test("compaction/run preserves keepRecent below 4 (e.g. from keepRecentTokens) and collects tool/result outputPaths", () => {
    const msgs = [
      env("user/message", 1, { text: "one" }),
      env("assistant/message", 2, { message: { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "bash", args: {} }], stopReason: "tool_use" }, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
      env("tool/result", 3, { toolCallId: "c1", isError: false, content: [{ type: "text", text: "big" }], outputPath: "/tmp/out/c1.txt" }),
      env("user/message", 4, { text: "two" }),
      env("assistant/message", 5, { message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "end_turn" }, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0 }),
      env("compaction/run", 6, { summary: "sum", keepRecent: 2, droppedMessages: 3 }),
    ];
    const r = replaySession(lines(header, ...msgs));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // Summary + last 2 messages (user "two", assistant "hi"). Clamping >= 4 would wrongly keep 20.
    expect(r.replay.messages).toHaveLength(3);
    expect(r.replay.messages[1]).toEqual({ role: "user", content: [{ type: "text", text: "two" }] });
    expect(r.replay.outputPaths).toEqual({ c1: "/tmp/out/c1.txt" });
  });

  test("tolerant mode skips a corrupt middle line, lists it, and keeps it in validText; strict stays an error", () => {
    const good1 = env("user/message", 1, { text: "first" });
    const good2 = env("user/message", 2, { text: "second" });
    const text = lines(header, good1) + "{this line is corrupt\n" + lines(good2);
    expect(parseSessionLog(text).ok).toBe(false); // strict is the default
    expect(replaySession(text).ok).toBe(false);
    const r = parseSessionLog(text, { tolerant: true });
    expect(r.ok && r.log.entries.map((e) => e.seq)).toEqual([1, 2]);
    expect(r.ok && r.log.skippedLines).toEqual([3]);
    expect(r.ok && r.log.validText).toBe(text); // nothing deleted
    const replay = replaySession(text, { tolerant: true });
    expect(replay.ok && replay.replay.messages).toHaveLength(2);
    expect(replay.ok && replay.replay.lastSeq).toBe(2);
    // An intact log reports nothing skipped; a bad header is still fatal in tolerant mode.
    const intact = parseSessionLog(lines(header, good1), { tolerant: true });
    expect(intact.ok && intact.log.skippedLines).toEqual([]);
    expect(parseSessionLog("not json\n" + lines(good1), { tolerant: true }).ok).toBe(false);
    // A torn tail is still just a torn tail.
    const torn = parseSessionLog(text + '{"type":"assis', { tolerant: true });
    expect(torn.ok && torn.log.tornTail).toBe(true);
    expect(torn.ok && torn.log.skippedLines).toEqual([3]);
  });

  test("CRLF line endings and blank lines are fine", () => {
    const text = lines(header, env("user/message", 1, { text: "hi" })).replace(/\n/g, "\r\n") + "\r\n";
    const r = parseSessionLog(text);
    expect(r.ok && r.log.entries).toHaveLength(1);
  });

  test("works with the real file sink output of an agent", async () => {
    const h = makeAgent([textReply("hello")]);
    await h.agent.prompt("hi");
    const r = parseSessionLog(logText(h.sink.entries));
    expect(r.ok && r.log.entries.length).toBe(h.sink.entries.length - 1);
    expect(ok("x")).toBeDefined();
  });
});

describe("replay: session context re-injected by a compaction (BUG-47)", () => {
  const block = "<project_instructions>\nRULE\n</project_instructions>";
  const limits = { contextWindow: 100_000, compaction: { keepRecent: 4 } };
  const big = textTool("t", () => "x".repeat(1000));
  const usage = (input: number) => ({ input, output: 3, cacheRead: 0, cacheWrite: 0 });
  const calls = (from: number, n: number, last = 10) =>
    Array.from({ length: n }, (_, i) =>
      toolCallTurn([{ id: `c${from + i}`, name: "t", args: {} }], { usage: usage(i === n - 1 ? last : 10) }),
    );

  test("an automatic and then a manual compaction replay to the very same history", async () => {
    const long = textReply("word ".repeat(400), { usage: usage(10) });
    const h = makeAgent([...calls(0, 3, 90_000), long, long, long], {
      tools: [big],
      limits,
      contextProviders: [{ blocks: async () => [block] }],
    });
    await h.agent.prompt("go");
    expectSameHistory(h);
    expect(h.agent.messages[0]!.content[0]).toEqual({ type: "text", text: block });
    await h.agent.prompt("more");
    await h.agent.prompt("and more");
    expect(await h.agent.compactNow()).toBe(true);
    expectSameHistory(h);
    expect(h.agent.messages[0]!.content[0]).toEqual({ type: "text", text: block });
  });

  const header = { type: "session", version: 1, id: "s", createdAt: 1, cwd: "/w", model: "m" };
  const entry = (type: string, seq: number, data: unknown) => ({ type, seq, time: seq, data });
  const log = (data: Record<string, unknown>) =>
    [
      header,
      entry("user/message", 1, { text: "one" }),
      entry("assistant/message", 2, { message: { role: "assistant", content: [{ type: "text", text: "a" }] } }),
      entry("user/message", 3, { text: "two" }),
      entry("compaction/run", 4, { summary: "sum", keepRecent: 1, droppedMessages: 2, ...data }),
    ]
      .map((e) => JSON.stringify(e))
      .join("\n") + "\n";
  const firstParts = (text: string): unknown[] => {
    const r = replaySession(text);
    if (!r.ok) throw new Error(r.error);
    return r.replay.messages[0]!.content;
  };

  test("a log without `context` (the old format) replays as before", () => {
    expect(firstParts(log({}))).toEqual([{ type: "text", text: expect.stringMatching(/^<compaction>/) }]);
  });

  test("`context` comes back before the summary; anything that is not text in it is ignored", () => {
    expect(firstParts(log({ context: ["<environment>e</environment>", 7, null] }))).toEqual([
      { type: "text", text: "<environment>e</environment>" },
      { type: "text", text: expect.stringMatching(/^<compaction>/) },
    ]);
    expect(firstParts(log({ context: "nope" }))).toHaveLength(1);
  });
});

describe("replay: conversation rewind and redo (F2-03)", () => {
  const CONTEXT = { blocks: async () => ["<context>PROJECT-RULES</context>"] };
  const texts = (messages: readonly Message[]): string[] =>
    messages.map((m) => m.content.map((c) => (c.type === "text" ? c.text : c.type)).join("|"));
  /** The history at the point where `count` prompts were done, as `/rewind` computes it. */
  const rewind = async (h: Harness, toSeq: number): Promise<void> => {
    const parsed = parseSessionLog(logText(h.sink.entries));
    if (!parsed.ok) throw new Error(parsed.error);
    const prefix = parsed.log.entries.filter((e) => e.seq <= toSeq);
    await h.agent.rewindTo(toSeq, replayEntries(parsed.log.header, prefix).messages);
  };
  const lastSeq = (h: Harness): number => h.agent.logSeq;

  test("a rewind and its redo are both logged, so replay equals the live history", async () => {
    const h = makeAgent([textReply("A1"), textReply("B1")]);
    await h.agent.prompt("first");
    const after1 = lastSeq(h);
    await h.agent.prompt("second");
    await rewind(h, after1);
    expectSameHistory(h);
    expect(texts(h.agent.messages)).toEqual(["first", "A1"]);
    // What ACP replays on session/load leaves the rewound turn out too.
    const parsed = parseSessionLog(logText(h.sink.entries));
    expect(parsed.ok && conversationItems(parsed.log.entries).map((i) => (i.kind === "user" ? i.text : i.kind))).toEqual(["first", "assistant_text"]);
    expect(await h.agent.redoRewind()).toBe(true);
    expect(texts(h.agent.messages)).toEqual(["first", "A1", "second", "B1"]);
    expectSameHistory(h);
    expect(await h.agent.redoRewind()).toBe(false); // one step only
  });

  test("a new prompt disarms redo", async () => {
    const h = makeAgent([textReply("A1"), textReply("B1"), textReply("C1")]);
    await h.agent.prompt("first");
    const after1 = lastSeq(h);
    await h.agent.prompt("second");
    await rewind(h, after1);
    await h.agent.prompt("third");
    expect(await h.agent.redoRewind()).toBe(false);
    expect(texts(h.agent.messages)).toEqual(["first", "A1", "third", "C1"]);
    expectSameHistory(h);
  });

  test("rewinding before the first prompt attaches the session context again", async () => {
    const h = makeAgent([textReply("A1"), textReply("B1")], { contextProviders: [CONTEXT] });
    await h.agent.prompt("first");
    await rewind(h, 0);
    await h.agent.prompt("again");
    expect(texts(h.llm.requests[1]!.messages)).toEqual(["<context>PROJECT-RULES</context>|again"]);
    expectSameHistory(h);
  });

  test("a resumed session keeps the cost of the rewound calls", async () => {
    const h = makeAgent([textReply("A1"), textReply("B1")], { costOf: () => 1 });
    await h.agent.prompt("first");
    const after1 = lastSeq(h);
    await h.agent.prompt("second");
    await rewind(h, after1);
    const replay = replayOf(h);
    expect(h.agent.cost).toBe(2);
    expect(replay.cost).toBe(2);
    expect(replay.calls).toBe(2);
    expect(replay.usage).toEqual(h.agent.usage);
  });

  test("steering does not move the point a checkpoint names", async () => {
    let steered = false;
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "note", args: {} }]), textReply("A1"), textReply("B1")], {
      tools: [textTool("note", () => "noted")],
    });
    h.agent.subscribe((e) => {
      if (e.type === "tool_execution_end" && !steered) {
        steered = true;
        h.agent.steer("also this");
      }
    });
    await h.agent.prompt("first");
    await h.agent.recordCheckpoint("ref-2");
    await h.agent.prompt("second");
    const at = replayOf(h).checkpoints!.find((c) => c.ref === "ref-2")!.atSeq;
    await rewind(h, at);
    expect(texts(h.agent.messages)).toEqual(["first", "tool_call", "noted", "also this", "A1"]);
    expectSameHistory(h);
  });
});
