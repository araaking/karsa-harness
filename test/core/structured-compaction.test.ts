import { describe, expect, test } from "bun:test";
import {
  buildStructuredCompactionPrompt,
  collectFileOps,
  pruneMessagesForSummary,
} from "../../src/core/compaction";
import type { Message } from "../../src/llm/types";
import { textReply } from "../support/fake-llm";
import { entriesOfType, makeAgent, textOfMessage } from "../support/agent-helpers";

const bigTool: Message = {
  role: "tool",
  toolCallId: "t1",
  content: [{ type: "text", text: "HEAD" + "x".repeat(20_000) + "TAIL" }],
};

describe("prune + file ops + prompt", () => {
  test("oversized tool text is pruned head+tail for the summarizer only", () => {
    const [pruned] = pruneMessagesForSummary([bigTool]);
    const text = textOfMessage(pruned);
    expect(text.startsWith("HEADxxxx")).toBe(true);
    expect(text.endsWith("TAIL")).toBe(true);
    expect(text).toContain("pruned for summarization");
    expect(text.length).toBeLessThan(6_000);
    // original untouched
    expect(textOfMessage(bigTool).length).toBeGreaterThan(20_000);
  });

  test("collectFileOps reads read/edit/write calls; prompt carries template + files", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "fix the bug in parser" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "1", name: "read", args: { path: "src/parser.ts" } },
          { type: "tool_call", id: "2", name: "edit", args: { path: "src/parser.ts", oldText: "a", newText: "b" } },
          { type: "tool_call", id: "3", name: "write", args: { path: "src/new.ts", content: "x" } },
        ],
      },
    ];
    expect(collectFileOps(messages)).toEqual({
      read: ["src/parser.ts"],
      modified: ["src/new.ts", "src/parser.ts"],
    });
    const prompt = buildStructuredCompactionPrompt(messages);
    expect(prompt).toContain("## Goal");
    expect(prompt).toContain("## Key decisions");
    expect(prompt).toContain("Files read: src/parser.ts");
    expect(prompt).toContain("Files modified: src/new.ts, src/parser.ts");
  });
});

import type { AgentOptions } from "../../src/core";
type CompactFn = NonNullable<AgentOptions["compactWith"]>;

async function seededAgent(compactWith?: CompactFn, llmSummary?: boolean) {
  const long = "word ".repeat(160);
  const h = makeAgent([textReply(long), textReply(long), textReply(long)], {
    ...(compactWith !== undefined ? { compactWith } : {}),
    limits: { compaction: { keepRecent: 4, ...(llmSummary !== undefined ? { llmSummary } : {}) } },
  });
  await h.agent.prompt("first question");
  await h.agent.prompt("second question");
  await h.agent.prompt("third question");
  return h;
}

describe("Agent compactNow with an injected summarizer", () => {
  test("LLM summary is used, its usage recorded, and the log entry marked via llm", async () => {
    let seenPrompt = "";
    const h = await seededAgent(async (prompt: string) => {
      seenPrompt = prompt;
      return { summary: "## Goal\nLLM SUMMARY MARKER", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } };
    });
    const before = h.agent.usage.input;
    expect(await h.agent.compactNow()).toBe(true);
    expect(seenPrompt).toContain("## Goal");
    expect(seenPrompt).toContain("first question");
    const first = h.agent.messages[0]!;
    expect(textOfMessage(first)).toContain("LLM SUMMARY MARKER");
    expect(h.agent.usage.input).toBe(before + 100);
    const entry = entriesOfType(h.sink.entries, "compaction/run")[0] as { data: { via?: string } };
    expect(entry.data.via).toBe("llm");
  });

  test("a throwing summarizer falls back to the deterministic summary", async () => {
    const h = await seededAgent(async () => {
      throw new Error("summarizer down");
    });
    expect(await h.agent.compactNow()).toBe(true);
    expect(textOfMessage(h.agent.messages[0]!)).toContain("<compaction>");
    expect(textOfMessage(h.agent.messages[0]!)).toContain("first question");
    const entry = entriesOfType(h.sink.entries, "compaction/run")[0] as { data: { via?: string } };
    expect(entry.data.via).toBe("deterministic");
  });

  test("an empty summary that was billed falls back to the deterministic one and counts its usage", async () => {
    const h = await seededAgent(async () => ({ summary: "", usage: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 } }));
    const before = h.agent.usage.input;
    expect(await h.agent.compactNow()).toBe(true);
    expect(textOfMessage(h.agent.messages[0]!)).toContain("first question");
    expect(h.agent.usage.input).toBe(before + 100);
    const entry = entriesOfType(h.sink.entries, "compaction/run")[0] as { data: { via?: string } };
    expect(entry.data.via).toBe("deterministic");
  });

  test("llmSummary=false never calls the summarizer", async () => {
    let calls = 0;
    const h = await seededAgent(
      async () => {
        calls++;
        return { summary: "should not be used" };
      },
      false,
    );
    expect(await h.agent.compactNow()).toBe(true);
    expect(calls).toBe(0);
    expect(textOfMessage(h.agent.messages[0]!)).not.toContain("should not be used");
  });

  test("prompt retains pruned tail markers and merges missing Files modified independently", async () => {
    const tailErr: Message = {
      role: "tool",
      toolCallId: "t_tail",
      content: [{ type: "text", text: "HEAD" + "x".repeat(20_000) + "UNIQUE_TAIL_ERROR" }],
    };
    const rwMsgs: Message[] = [
      { role: "user", content: [{ type: "text", text: "inspect" }] },
      {
        role: "assistant",
        content: [
          { type: "tool_call", id: "1", name: "read", args: { path: "src/a.ts" } },
          { type: "tool_call", id: "2", name: "edit", args: { path: "src/b.ts", oldText: "1", newText: "2" } },
        ],
      },
      tailErr,
    ];
    const prompt = buildStructuredCompactionPrompt(rwMsgs);
    expect(prompt).toContain("UNIQUE_TAIL_ERROR");

    const h = makeAgent([], {
      compactWith: async () => ({ summary: "## Goal\nFiles read: src/only-read.ts" }),
      limits: { compaction: { keepRecent: 4 } },
      resume: {
        messages: [
          ...rwMsgs,
          { role: "user", content: [{ type: "text", text: "recent u" }] },
          { role: "assistant", content: [{ type: "text", text: "recent a" }] },
          { role: "user", content: [{ type: "text", text: "recent u2" }] },
          { role: "assistant", content: [{ type: "text", text: "recent a2" }] },
        ],
        lastSeq: 0,
        headerWritten: false,
      },
    });
    expect(await h.agent.compactNow()).toBe(true);
    const compacted = textOfMessage(h.agent.messages[0]!);
    expect(compacted).toContain("Files read: src/only-read.ts");
    expect(compacted).toContain("Files modified: src/b.ts");
  });

  test("abort() cancels an in-flight compactNow()", async () => {
    let signalAborted = false;
    const h = await seededAgent(
      (_prompt, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            signalAborted = true;
            reject(new Error("aborted"));
          });
        }),
    );
    const p = h.agent.compactNow();
    await new Promise((r) => setTimeout(r, 10));
    h.agent.abort();
    expect(await p).toBe(false);
    expect(signalAborted).toBe(true);
  });

  test("replay restores compaction/run usage and cost", async () => {
    const { replaySession } = await import("../../src/core/replay");
    const h = await seededAgent(async () => ({
      summary: "## Goal\nCompacted summary",
      usage: { input: 250, output: 25, cacheRead: 0, cacheWrite: 0 },
    }));
    const beforeUsage = h.agent.usage.input;
    expect(await h.agent.compactNow()).toBe(true);
    expect(h.agent.usage.input).toBe(beforeUsage + 250);
    const replayed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    expect(replayed.ok).toBe(true);
    if (!replayed.ok) return;
    expect(replayed.replay.usage.input).toBe(h.agent.usage.input);
    expect(replayed.replay.usage.output).toBe(h.agent.usage.output);
  });

  test("a summarizer that fails after spending still has its call recorded and priced, once (F1-19)", async () => {
    const priced: string[] = [];
    const long = "word ".repeat(160);
    const h = makeAgent([textReply(long), textReply(long), textReply(long)], {
      // What the summarizer returns for an error or an empty answer: no text, but what the call cost.
      compactWith: async () => ({ summary: "", usage: { input: 70, output: 3, cacheRead: 0, cacheWrite: 0 }, model: "summarizer" }),
      limits: { compaction: { keepRecent: 4 } },
      costOf: (m) => {
        priced.push(m);
        return m === "summarizer" ? 0.02 : 0;
      },
    });
    await h.agent.prompt("first");
    await h.agent.prompt("second");
    await h.agent.prompt("third");
    const before = { input: h.agent.usage.input, cost: h.agent.cost ?? 0 };
    expect(await h.agent.compactNow()).toBe(true);
    expect(h.agent.usage.input - before.input).toBe(70);
    expect((h.agent.cost ?? 0) - before.cost).toBeCloseTo(0.02, 6);
    expect(priced.filter((m) => m === "summarizer")).toHaveLength(1);
    const entry = entriesOfType(h.sink.entries, "compaction/run")[0] as { data: { via?: string; cost?: number } };
    expect(entry.data).toMatchObject({ via: "deterministic", cost: 0.02 });
  });

  test("prices compaction usage with the summarizer's returned model when set", async () => {
    const pricedModels: string[] = [];
    const long = "word ".repeat(160);
    const h = makeAgent([textReply(long), textReply(long), textReply(long)], {
      compactWith: async () => ({
        summary: "## Goal\nCheaper summary",
        usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
        model: "cheap-model",
      }),
      limits: { compaction: { keepRecent: 4 } },
      costOf: (m) => {
        pricedModels.push(m);
        return m === "cheap-model" ? 0.01 : 1.0;
      },
    });
    await h.agent.prompt("first");
    await h.agent.prompt("second");
    await h.agent.prompt("third");
    const before = h.agent.cost ?? 0;
    expect(await h.agent.compactNow()).toBe(true);
    expect(pricedModels).toContain("cheap-model");
    expect((h.agent.cost ?? 0) - before).toBeCloseTo(0.01, 6);
  });
});
