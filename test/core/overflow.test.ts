// P0-5: context-limit robustness at the loop level — structured overflow (BUG-27), missing usage
// (BUG-12), a tail too big to keep (BUG-10), summarizer usage (BUG-15), followUp during compaction (BUG-16).
import { describe, expect, test } from "bun:test";
import { IMAGE_REMOVED_TEXT, replaySession, type SessionEntry } from "../../src/core";
import type { StreamEvent } from "../../src/llm/types";
import { makeAgent, textTool, entriesOfType, textOfMessage } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const usage = (input: number) => ({ input, output: 3, cacheRead: 0, cacheWrite: 0 });
const overflow = (text = "HTTP 400: prompt is too long: 300000 tokens > 200000 maximum"): StreamEvent[] => [
  { type: "error", error: text, kind: "context_overflow" },
];

function replayOf(entries: SessionEntry[]) {
  const text = entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const parsed = replaySession(text);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.replay;
}

const bigTool = textTool("big", () => "y".repeat(20_000));

/** Several earlier turns so the history is compactable, ending in a tool-using prompt. */
async function warmUp(h: ReturnType<typeof makeAgent>, prompts: number): Promise<void> {
  for (let i = 0; i < prompts; i++) await h.agent.prompt(`question ${i} ${"q".repeat(2000)}`);
}

describe("context overflow (BUG-27): compact once, retry once", () => {
  test("one overflow: compaction runs, the model call is retried and succeeds; replay is exact", async () => {
    const h = makeAgent(
      [textReply("a1"), textReply("a2"), textReply("a3"), textReply("a4"), overflow(), textReply("recovered")],
      { limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } } },
    );
    await warmUp(h, 4);
    const r = await h.agent.prompt("one more");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(6);
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(1);
    // The retry request starts with the summary, not the first user message.
    expect(JSON.stringify(h.llm.requests[5]!.messages[0])).toContain("<compaction>");
    expect(textOfMessage(h.agent.messages.at(-1))).toBe("recovered");
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
  });

  test("a second overflow stops with a clear message mentioning the context", async () => {
    const h = makeAgent(
      [textReply("a1"), textReply("a2"), textReply("a3"), textReply("a4"), overflow(), overflow("HTTP 400: prompt is too long again")],
      { limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } } },
    );
    await warmUp(h, 4);
    const r = await h.agent.prompt("one more");
    expect(r.stopReason).toBe("error");
    expect(r.error).toMatch(/context/i);
    expect(h.llm.calls).toBe(6); // exactly one retry
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(1);
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
  });

  test("overflow that compaction cannot help (history too small) stops with a clear message", async () => {
    const h = makeAgent([overflow()], { limits: { contextWindow: 1_000_000 } });
    const r = await h.agent.prompt("hi");
    expect(r.stopReason).toBe("error");
    expect(r.error).toMatch(/context/i);
    expect(h.llm.calls).toBe(1);
  });

  test("an error without kind is not retried even when it mentions the context", async () => {
    const h = makeAgent(
      [textReply("a1"), textReply("a2"), textReply("a3"), textReply("a4"), [{ type: "error", error: "context length exceeded" }]],
      { limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } } },
    );
    await warmUp(h, 4);
    const r = await h.agent.prompt("one more");
    expect(r.stopReason).toBe("error");
    expect(h.llm.calls).toBe(5);
    expect(entriesOfType(h.sink.entries, "compaction/run")).toHaveLength(0);
  });
});

describe("missing usage (BUG-12): the guard works on an estimate, cost stays unknown", () => {
  const missing = (text: string, calls: Parameters<typeof toolCallTurn>[0] = []): StreamEvent[] => {
    const evs = calls.length > 0 ? toolCallTurn(calls) : textReply(text);
    return evs.map((e) =>
      e.type === "done" ? { ...e, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usageMissing: true } : e,
    );
  };

  test("a big history compacts at ~85% of the window by estimate; cost is undefined, never 0", async () => {
    // ~20 KB tool results, window 20k tokens (= 80 KB): the guard must fire from chars/4.
    const turns = [
      missing("", [{ id: "c1", name: "big", args: { n: 1 } }]),
      missing("", [{ id: "c2", name: "big", args: { n: 2 } }]),
      missing("", [{ id: "c3", name: "big", args: { n: 3 } }]),
      missing("", [{ id: "c4", name: "big", args: { n: 4 } }]),
      missing("", [{ id: "c5", name: "big", args: { n: 5 } }]),
      missing("done"),
    ];
    const h = makeAgent(turns, {
      tools: [bigTool],
      costOf: () => 0,
      limits: { maxTurns: 20, contextWindow: 20_000, compaction: { keepRecent: 4 } },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(entriesOfType(h.sink.entries, "compaction/run").length).toBeGreaterThanOrEqual(1);
    expect(h.agent.cost).toBeUndefined();
    expect(h.agent.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    // The log carries no cost for the calls whose usage is unknown.
    for (const e of entriesOfType(h.sink.entries, "assistant/message")) {
      expect(((e as unknown as { data: { cost?: number } }).data).cost).toBeUndefined();
    }
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
  });

  test("without compaction the estimated guard stops with context_limit", async () => {
    const turns = [
      missing("", [{ id: "c1", name: "big", args: { n: 1 } }]),
      missing("", [{ id: "c2", name: "big", args: { n: 2 } }]),
      missing("", [{ id: "c3", name: "big", args: { n: 3 } }]),
      missing("", [{ id: "c4", name: "big", args: { n: 4 } }]),
      missing("", [{ id: "c5", name: "big", args: { n: 5 } }]),
      missing("never"),
    ];
    const h = makeAgent(turns, {
      tools: [bigTool],
      limits: { maxTurns: 20, contextWindow: 20_000, compaction: { enabled: false } },
    });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_tokens", detail: "context_limit" });
  });

  test("the status line says the context size is estimated", async () => {
    const h = makeAgent([missing("", [{ id: "c1", name: "big", args: { n: 1 } }]), missing("done")], {
      tools: [bigTool],
      limits: { contextWindow: 1_000_000 },
    });
    await h.agent.prompt("go");
    expect(h.llm.requests[1]!.trailer).toMatch(/context ~[\d.]+% used .*estimated/);
  });
});

describe("a tail too big to keep (BUG-10)", () => {
  async function bigTailAgent() {
    const huge = textTool("huge", () => "z".repeat(200_000));
    const turns = [
      toolCallTurn([{ id: "h1", name: "huge", args: { n: 1 } }], { usage: usage(10) }),
      toolCallTurn([{ id: "h2", name: "huge", args: { n: 2 } }], { usage: usage(10) }),
      toolCallTurn([{ id: "h3", name: "huge", args: { n: 3 } }], { usage: usage(90_000) }),
      textReply("continued", { usage: usage(10) }),
    ];
    // 60k-token window = ~240 KB; three 200 KB tool results are far beyond it.
    return makeAgent(turns, {
      tools: [huge],
      limits: { maxTurns: 20, contextWindow: 100_000, compaction: { keepRecent: 20, llmSummary: false } },
    });
  }

  test("compaction retries with a smaller tail and trims oversized tool results instead of stopping", async () => {
    const h = await bigTailAgent();
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    const runs = entriesOfType(h.sink.entries, "compaction/run");
    expect(runs).toHaveLength(1);
    const d = (runs[0] as unknown as { data: unknown }).data as { keepRecent: number; tailTrimChars?: number };
    expect(d.keepRecent).toBeLessThanOrEqual(20);
    // 200 KB results cannot fit even with keepRecent 4, so the tail trim was needed and recorded.
    expect(d.tailTrimChars).toBeGreaterThan(0);
    const sent = h.llm.requests.at(-1)!.messages;
    expect(JSON.stringify(sent).length).toBeLessThan(100_000 * 4);
  });

  test("replay of the compaction (keepRecent + tail trim) reproduces the exact history", async () => {
    const h = await bigTailAgent();
    await h.agent.prompt("go");
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
  });
});

describe("summarizer usage does not overwrite lastCall (BUG-15)", () => {
  test("a compaction aborted after the summarizer ran leaves the context guard reading the real last call", async () => {
    const h = makeAgent([...Array.from({ length: 6 }, (_, i) => textReply(`a${i}`, { usage: usage(90) }))], {
      limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } },
      compactWith: async () => {
        h.agent.abort(); // the user cancels while the summarizer is running
        return { summary: "s", usage: usage(5) };
      },
    });
    for (let i = 0; i < 6; i++) await h.agent.prompt(`question ${i} ${"q".repeat(2000)}`);
    expect(h.agent.lastCallUsage).toEqual(usage(90));
    const before = h.agent.usage.input;
    expect(await h.agent.compactNow()).toBe(false);
    expect(h.agent.usage.input).toBe(before + 5); // spent, so counted in the totals ...
    expect(h.agent.lastCallUsage).toEqual(usage(90)); // ... but never "the last call"
  });

  test("when the LLM summary is used its usage joins the total but not lastCall", async () => {
    const h = makeAgent([...Array.from({ length: 8 }, (_, i) => textReply(`a${i}`, { usage: usage(10) }))], {
      limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } },
      compactWith: async () => ({ summary: "short summary", usage: { input: 777, output: 5, cacheRead: 0, cacheWrite: 0 } }),
    });
    for (let i = 0; i < 6; i++) await h.agent.prompt(`question ${i} ${"q".repeat(2000)}`);
    const before = h.agent.usage.input;
    expect(await h.agent.compactNow()).toBe(true);
    expect(h.agent.usage.input).toBe(before + 777);
    // Compaction clears lastCall; the summarizer's 777 must not show up as "the last call".
    expect(h.agent.lastCallUsage).toBeUndefined();
  });
});

describe("followUp during compactNow (BUG-16)", () => {
  test("the follow-up promise settles instead of hanging", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = makeAgent([...Array.from({ length: 6 }, (_, i) => textReply(`a${i}`)), textReply("follow-up answer")], {
      limits: { contextWindow: 1_000_000, compaction: { keepRecent: 4 } },
      compactWith: async () => {
        await gate;
        return { summary: "sum" };
      },
    });
    for (let i = 0; i < 6; i++) await h.agent.prompt(`question ${i} ${"q".repeat(2000)}`);
    const compacting = h.agent.compactNow();
    await Promise.resolve();
    expect(h.agent.running).toBe(true);
    const followUp = h.agent.followUp("and then?");
    release();
    expect(await compacting).toBe(true);
    const result = await Promise.race([followUp, new Promise<"hung">((r) => setTimeout(() => r("hung"), 1000))]);
    expect(result).not.toBe("hung");
    expect((result as { stopReason: string }).stopReason).toBe("end_turn");
    expect(textOfMessage(h.agent.messages.at(-1))).toBe("follow-up answer");
  });
});

describe("provider rejects an image (BUG-32): images become a marker, one retry, replay exact", () => {
  const PNG_B64 = "iVBORw0KGgo="; // the 8-byte PNG signature
  const rejected = (text = "HTTP 400: messages.0.content.1.image: Could not process image"): StreamEvent[] => [
    { type: "error", error: text, kind: "image_rejected" },
  ];
  const withImage = (caption: string) => [
    { type: "text" as const, text: caption },
    { type: "image" as const, data: PNG_B64, mediaType: "image/png" },
  ];
  const imagesIn = (messages: readonly unknown[]) => JSON.stringify(messages).split('"type":"image"').length - 1;

  test("the rejected image is replaced in the history and the log, the call is retried and succeeds", async () => {
    const h = makeAgent([textReply("saw it"), rejected(), textReply("answered without the picture")]);
    await h.agent.promptContent(withImage("first picture"));
    const r = await h.agent.promptContent(withImage("second picture"));
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(3);
    // The retry carries no image at all (an earlier accepted image could be the culprit too).
    expect(imagesIn(h.llm.requests[2]!.messages)).toBe(0);
    expect(JSON.stringify(h.llm.requests[2]!.messages)).toContain(IMAGE_REMOVED_TEXT);
    expect(imagesIn(h.agent.messages)).toBe(0);
    const logged = entriesOfType(h.sink.entries, "history/strip-images");
    expect(logged).toHaveLength(1);
    expect((logged[0] as { data?: unknown }).data).toMatchObject({ removed: 2 });
    expect(h.events.filter((e) => e.type === "images_removed")).toHaveLength(1);
    // Resume sees the same, image-free history.
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
    expect(textOfMessage(h.agent.messages.at(-1))).toBe("answered without the picture");
  });

  test("a second rejection stops with the error; only one retry", async () => {
    const h = makeAgent([rejected(), rejected("HTTP 400: Could not process image again")]);
    const r = await h.agent.promptContent(withImage("look"));
    expect(r.stopReason).toBe("error");
    expect(h.llm.calls).toBe(2);
    expect(replayOf(h.sink.entries).messages).toEqual([...h.agent.messages]);
  });

  test("with no image in the history nothing is stripped and nothing is retried", async () => {
    const h = makeAgent([rejected("HTTP 400: Invalid image")]);
    const r = await h.agent.prompt("plain text");
    expect(r.stopReason).toBe("error");
    expect(h.llm.calls).toBe(1);
    expect(entriesOfType(h.sink.entries, "history/strip-images")).toHaveLength(0);
  });
});
