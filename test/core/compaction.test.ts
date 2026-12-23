import { describe, expect, test } from "bun:test";
import {
  applyCompaction,
  executeCompaction,
  KEEP_RECENT_LADDER,
  buildCompactionSummary,
  replaySession,
  tryCompactMessages,
  type ContextProvider,
  type Message,
  type SessionEntry,
} from "../../src/core";
import { makeAgent, textTool, entriesOfType } from "../support/agent-helpers";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";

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

describe("executeCompaction: a tail too big for the first cut (BUG-10)", () => {
  const huge = (id: string): Message[] => [
    { role: "assistant", content: [{ type: "tool_call", id, name: "t", args: {} }] },
    { role: "tool", toolCallId: id, content: [{ type: "text", text: `${id}:${"z".repeat(200_000)}` }] },
  ];
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "go" }] },
    ...huge("a"),
    ...huge("b"),
    ...huge("c"),
    { role: "assistant", content: [{ type: "text", text: "done" }] },
    { role: "user", content: [{ type: "text", text: "continue" }] },
  ];
  const run = (requireFit: boolean) =>
    executeCompaction({
      messages: history,
      settings: { enabled: true, thresholdFraction: 0.85, keepRecent: 20, llmSummary: false },
      contextWindow: 100_000, // ~400 KB: the 600 KB of tool results cannot all stay
      model: "m",
      signal: new AbortController().signal,
      recordUsage: () => {},
      internalError: () => {},
      requireFit,
    });

  test("the ladder constant is 20, 10, 6, 4", () => {
    expect([...KEEP_RECENT_LADDER]).toEqual([20, 10, 6, 4]);
  });

  test("with requireFit it shrinks the tail / trims tool results and returns a result that fits", async () => {
    const out = await run(true);
    expect(out).toBeDefined();
    expect(out!.keepRecent).toBeLessThan(20);
    const chars = JSON.stringify(out!.messages).length;
    expect(chars / 4).toBeLessThan(100_000);
    // Replaying exactly what was recorded gives the same messages.
    const again = applyCompaction(history, out!.summary, out!.keepRecent, out!.tailTrimChars);
    expect(again).toEqual(out!.messages);
  });

  test("a manual (not requireFit) compaction keeps the configured cut: nothing older to drop means undefined", async () => {
    expect(await run(false)).toBeUndefined();
  });
});

describe("keep_recent_tokens: token-based cut (P1-6)", () => {
  const { compactionSplitIndexByTokens, effectiveKeepRecent } = require("../../src/core") as typeof import("../../src/core");
  const call = (id: string): Message => ({ role: "assistant", content: [{ type: "tool_call", id, name: "t", args: {} }] });
  const res = (id: string, chars: number): Message => ({ role: "tool", toolCallId: id, content: [{ type: "text", text: "r".repeat(chars) }] });
  const user = (chars: number): Message => ({ role: "user", content: [{ type: "text", text: "u".repeat(chars) }] });
  const history: Message[] = [
    user(400),
    call("a"),
    res("a", 4000),
    call("b"),
    res("b", 4000),
    call("c"),
    res("c", 400),
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    user(200),
  ];

  test("keeps as many newest messages as fit the budget", () => {
    // ~ tokens: u200=50+, text=~20, res c=~100+, call ~25 ...
    const start = compactionSplitIndexByTokens(history, 300);
    expect(start).toBeGreaterThan(0);
    const kept = history.slice(start);
    const tokens = kept.reduce((n, m) => n + JSON.stringify(m.content).length / 4, 0);
    // the tail may exceed the budget only by the call that must stay with its result
    expect(tokens).toBeLessThan(300 + 100);
    expect(history.length - start).toBeGreaterThanOrEqual(3);
  });

  test("never splits a tool result from its call", () => {
    for (const budget of [1, 50, 150, 300, 1000, 1500, 5000]) {
      const start = compactionSplitIndexByTokens(history, budget);
      expect(history[start]?.role).not.toBe("tool");
    }
    // a budget that would land right on the result of "b" backs up to its call
    const res_b = history.findIndex((m) => m.role === "tool" && m.toolCallId === "b");
    for (let budget = 100; budget < 2600; budget += 50) {
      const start = compactionSplitIndexByTokens(history, budget);
      if (start === res_b) throw new Error(`cut landed on a tool result at budget ${budget}`);
    }
  });

  test("the newest message is always kept, even when it alone exceeds the budget", () => {
    const start = compactionSplitIndexByTokens([user(10), user(10), user(40_000)], 10);
    expect(start).toBe(2);
  });

  test("agent: keep_recent_tokens is honoured and the log records the equivalent count; replay is exact", async () => {
    const h = makeAgent(
      [
        ...Array.from({ length: 6 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "t", args: { n: i } }], { usage: usage(i === 5 ? 90_000 : 10_000) })),
        textReply("done", { usage: usage(10) }),
      ],
      { tools: [longTool], limits: { maxTurns: 30, contextWindow: 100_000, compaction: { keepRecent: 4, keepRecentTokens: 600, llmSummary: false } } },
    );
    await h.agent.prompt("go");
    const runs = entriesOfType(h.sink.entries, "compaction/run");
    expect(runs.length).toBeGreaterThanOrEqual(1);
    const d = (runs[0] as unknown as { data: { keepRecent: number } }).data;
    // 600 tokens fits ~2 call/result pairs of ~1000 chars each (250+ tokens): far fewer than 20 messages
    expect(d.keepRecent).toBeLessThanOrEqual(8);
    const text = h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const parsed = replaySession(text);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });

  test("effectiveKeepRecent is the plain count without a token budget", () => {
    expect(effectiveKeepRecent(history, { enabled: true, thresholdFraction: 0.85, keepRecent: 7 })).toBe(7);
  });

  test("beforeCompaction receives dropped messages; errors never block compaction; prompt-scope providers run per prompt", async () => {
    const queries: (string | undefined)[] = [];
    const droppedCounts: number[] = [];
    const h = makeAgent(
      [
        ...Array.from({ length: 6 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "t", args: { n: i } }], { usage: usage(i === 5 ? 90_000 : 10_000) })),
        textReply("done", { usage: usage(10) }),
        textReply("second", { usage: usage(10) }),
      ],
      {
        tools: [longTool],
        limits: { maxTurns: 30, contextWindow: 100_000, compaction: { keepRecent: 4, llmSummary: false } },
        contextProviders: [
          {
            scope: "prompt",
            blocks: async (q) => {
              queries.push(q);
              return q ? [`<recall>${q}</recall>`] : [];
            },
          },
        ],
        hooks: {
          beforeCompaction: async (dropped) => {
            droppedCounts.push(dropped.length);
            throw new Error("flush failed");
          },
        },
      },
    );
    await h.agent.prompt("first");
    await h.agent.prompt("second");
    expect(queries).toEqual(["first", "second"]);
    expect(droppedCounts.length).toBeGreaterThanOrEqual(1);
    expect(droppedCounts[0]).toBeGreaterThan(0);
    // Compaction succeeded despite beforeCompaction throwing, and replay is exact.
    expect(entriesOfType(h.sink.entries, "compaction/run").length).toBeGreaterThanOrEqual(1);
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });
});

describe("session context after a compaction (BUG-47)", () => {
  const MARKER = "PROJECT-RULE-MARKER: never push to main";
  const block = `<project_instructions>\n${MARKER}\n</project_instructions>`;
  const fixed: ContextProvider = { blocks: async () => [block] };
  const long = "word ".repeat(160);
  const replies = (n: number): Turn[] => Array.from({ length: n }, () => textReply(long));
  const limits = { keepRecent: 4 };
  const count = (value: unknown, needle = MARKER): number => JSON.stringify(value).split(needle).length - 1;
  const partsOf = (m: Message | undefined): string[] => (m?.content ?? []).map((c) => (c.type === "text" ? c.text : ""));

  async function ask(h: ReturnType<typeof makeAgent>, ...prompts: string[]): Promise<void> {
    for (const p of prompts) expect((await h.agent.prompt(p)).stopReason).toBe("end_turn");
  }

  test("compactNow: the next request has the context again, in the summary message, context first", async () => {
    const h = makeAgent(replies(4), { contextProviders: [fixed], limits: { compaction: limits } });
    await ask(h, "one", "two", "three");
    expect(await h.agent.compactNow()).toBe(true);
    await ask(h, "four");
    const sent = h.llm.requests.at(-1)!.messages;
    expect(count(sent)).toBe(1);
    const first = partsOf(sent[0]);
    expect(first).toHaveLength(2);
    expect(first[0]).toBe(block);
    expect(first[1]).toStartWith("<compaction>");
  });

  test("automatic compaction in the middle of a turn brings it back too", async () => {
    const turns = [...longTurns(3, (i) => usage(i === 2 ? 90_000 : 10_000)), textReply("continued", { usage: usage(10) })];
    const h = makeAgent(turns, {
      tools: [longTool],
      contextProviders: [fixed],
      limits: { contextWindow: 100_000, compaction: limits },
    });
    await ask(h, "go");
    const sent = h.llm.requests[3]!.messages;
    expect(partsOf(sent[0])[0]).toBe(block);
    expect(partsOf(sent[0]).at(-1)).toStartWith("<compaction>");
    expect(count(sent)).toBe(1);
  });

  test("the retry after a context overflow carries it", async () => {
    const h = makeAgent(
      [...replies(3), [{ type: "error", error: "prompt is too long", kind: "context_overflow" }], textReply("recovered")],
      { contextProviders: [fixed], limits: { contextWindow: 1_000_000, compaction: limits } },
    );
    await ask(h, "one", "two", "three", "four");
    const sent = h.llm.requests.at(-1)!.messages;
    expect(partsOf(sent[0])[0]).toBe(block);
    expect(count(sent)).toBe(1);
  });

  test("a second compaction has it exactly once and the summarizer is never fed the old copy", async () => {
    const prompts: string[] = [];
    const h = makeAgent(replies(7), {
      contextProviders: [fixed],
      limits: { compaction: limits },
      compactWith: async (p) => (prompts.push(p), { summary: "## Goal\nshort" }),
    });
    await ask(h, "one", "two", "three");
    expect(await h.agent.compactNow()).toBe(true);
    await ask(h, "four", "five");
    expect(await h.agent.compactNow()).toBe(true);
    await ask(h, "six");
    expect(count(h.llm.requests.at(-1)!.messages)).toBe(1);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("PREVIOUS SUMMARY:\n## Goal");
    expect(prompts[1]).not.toContain(MARKER);
    const runs = entriesOfType(h.sink.entries, "compaction/run") as Extract<SessionEntry, { type: "compaction/run" }>[];
    expect(runs.map((r) => r.data.context)).toEqual([[block], [block]]);
    expect(runs[1]!.data.summary).not.toContain(MARKER);
  });

  test("session providers are read again at each compaction; prompt-scoped ones are not", async () => {
    let version = 0;
    const perPrompt: (string | undefined)[] = [];
    const h = makeAgent(replies(4), {
      contextProviders: [
        { blocks: async () => [`<environment>v${++version}</environment>`] },
        { scope: "prompt", blocks: async (q) => (perPrompt.push(q), []) },
      ],
      limits: { compaction: limits },
    });
    await ask(h, "one", "two", "three");
    expect(await h.agent.compactNow()).toBe(true);
    await ask(h, "four");
    expect(version).toBe(2);
    expect(perPrompt).toEqual(["one", "two", "three", "four"]);
    expect(partsOf(h.llm.requests.at(-1)!.messages[0])[0]).toBe("<environment>v2</environment>");
  });

  test("a provider that fails is skipped and reported; the others still come back", async () => {
    let calls = 0;
    const h = makeAgent(replies(3), {
      contextProviders: [
        { blocks: async () => (++calls > 1 ? Promise.reject(new Error("unreadable")) : ["<environment>e</environment>"]) },
        fixed,
      ],
      limits: { compaction: limits },
    });
    await ask(h, "one", "two", "three");
    expect(await h.agent.compactNow()).toBe(true);
    expect(partsOf(h.agent.messages[0])[0]).toBe(block);
    expect(String(h.errors[0])).toContain("unreadable");
  });

  test("an agent without session providers (a sub-agent) logs no context", async () => {
    const h = makeAgent(replies(3), { limits: { compaction: limits } });
    await ask(h, "one", "two", "three");
    expect(await h.agent.compactNow()).toBe(true);
    expect(partsOf(h.agent.messages[0])).toHaveLength(1);
    const [run] = entriesOfType(h.sink.entries, "compaction/run") as Extract<SessionEntry, { type: "compaction/run" }>[];
    expect(run!.data).not.toHaveProperty("context");
  });

  test("cancelling while the context is read cancels the compaction and changes nothing", async () => {
    let calls = 0;
    const h = makeAgent(replies(3), {
      // The second read never answers and ignores the signal.
      contextProviders: [{ blocks: () => (++calls > 1 ? new Promise<string[]>(() => {}) : Promise.resolve([block])) }],
      limits: { compaction: limits },
    });
    await ask(h, "one", "two", "three");
    const before = h.agent.messages;
    const running = h.agent.compactNow();
    await new Promise((r) => setTimeout(r, 10));
    h.agent.abort();
    expect(await running).toBe(false);
    expect(h.agent.messages).toEqual(before);
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(0);
  });

  test("a kept message that still carries a block is not given it a second time", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "old ".repeat(100) }] },
      { role: "user", content: [{ type: "text", text: block }, { type: "text", text: "go" }] },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    const out = applyCompaction(messages, "SUM", 2, undefined, [block, "<environment>e</environment>"]);
    expect(count(out)).toBe(1);
    expect(partsOf(out[0])).toEqual(["<environment>e</environment>", expect.stringContaining("SUM")]);
  });

  test("context that cannot fit the window is left out rather than stopping the session", async () => {
    const messages: Message[] = Array.from({ length: 8 }, (_, i) => ({
      role: "user" as const,
      content: [{ type: "text" as const, text: `m${i} ${"z".repeat(3000)}` }],
    }));
    const errors: unknown[] = [];
    const run = (context: string[]) =>
      executeCompaction({
        messages,
        settings: { enabled: true, thresholdFraction: 0.85, keepRecent: 4 },
        contextWindow: 8_000,
        model: "m",
        signal: new AbortController().signal,
        context,
        recordUsage: () => {},
        internalError: (e) => errors.push(e),
        requireFit: true,
      });
    const small = await run(["<environment>e</environment>"]);
    expect(small?.context).toEqual(["<environment>e</environment>"]);
    expect(errors).toEqual([]);
    const huge = await run(["c".repeat(40_000)]);
    expect(huge).toBeDefined();
    expect(huge!.context).toBeUndefined();
    expect(count(huge!.messages, "cccccccccc")).toBe(0);
    expect(String(errors[0])).toContain("did not fit");
  });
});
