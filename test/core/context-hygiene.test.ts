import { describe, expect, test } from "bun:test";
import {
  buildCompactionSummary,
  buildStructuredCompactionPrompt,
  compactionText,
  redactDeep,
  replaySession,
  type Message,
} from "../../src/core";
import { DEFAULT_PRUNE_SETTINGS, planPrune } from "../../src/core/prune";
import type { LlmClient, LlmRequest, StreamEvent } from "../../src/llm/types";
import { entriesOfType, makeAgent, ok, textOfMessage, textTool, toolWith } from "../support/agent-helpers";
import { hangForever, textReply, toolCallTurn, waitUntilAborted, DEFAULT_USAGE } from "../support/fake-llm";

const text = (role: "user" | "assistant", t: string): Message => ({ role, content: [{ type: "text", text: t }] });

/** A tool-heavy history whose older part is far over both summary budgets. */
function longHistory(first: Message[]): Message[] {
  const out = [...first];
  for (let i = 0; i < 140; i++) {
    out.push({ role: "assistant", content: [{ type: "tool_call", id: `c${i}`, name: "read", args: { path: `/f${i}` } }] });
    out.push({ role: "tool", toolCallId: `c${i}`, content: [{ type: "text", text: `r${i} ${"x".repeat(5000)}` }] });
  }
  return out;
}

describe("compaction keeps the goal and the earlier summary", () => {
  const goal = text("user", "GOAL-7: port the parser");
  for (const [name, build] of [
    ["deterministic", buildCompactionSummary],
    ["structured prompt", (m: readonly Message[]) => buildStructuredCompactionPrompt(m)],
  ] as const) {
    test(`${name}: first request survives a long history`, () => {
      expect(build(longHistory([goal]))).toContain("GOAL-7");
    });

    test(`${name}: a previous summary survives a second compaction`, () => {
      const history = longHistory([text("user", compactionText("EARLIER-DECISION-9")), text("user", "next step")]);
      const out = build(history);
      expect(out).toContain("EARLIER-DECISION-9");
      expect(out).toContain("next step");
      expect(out.indexOf("EARLIER-DECISION-9")).toBeLessThan(out.indexOf("next step"));
    });
  }

  test("a huge first request is cut with a marker, and tool results are capped so more turns fit", () => {
    const out = buildStructuredCompactionPrompt(longHistory([text("user", `START ${"y".repeat(50_000)} END`)]));
    expect(out).toContain("chars cut");
    expect(out).toContain("END");
    expect(out.split("TOOL RESULT:").length - 1).toBeGreaterThan(50);
  });
});

describe("compactNow with a focus", () => {
  const seed = [text("user", "a".repeat(4000)), text("assistant", "b".repeat(4000)), ...Array.from({ length: 4 }, () => text("user", "c"))];
  const agent = (compactWith?: (prompt: string) => Promise<{ summary: string } | undefined>) =>
    makeAgent([], {
      limits: { compaction: { keepRecent: 4 } },
      ...(compactWith ? { compactWith } : {}),
      resume: { messages: seed, lastSeq: 0 },
    }).agent;

  test("goes into the summary prompt", async () => {
    let prompt = "";
    await agent(async (p) => ((prompt = p), { summary: "S" })).compactNow({ focus: "the retry rules" });
    expect(prompt).toContain("the retry rules");
  });

  test("is quoted by the deterministic summary", async () => {
    const a = agent();
    expect(await a.compactNow({ focus: "the retry rules" })).toBe(true);
    expect(textOfMessage(a.messages[0])).toContain("the retry rules");
  });
});

/** A model that writes a big file every turn and reports the real size of each request. */
function bigWriter(turns: number, chars: number) {
  const requests: LlmRequest[] = [];
  let n = 0;
  const llm: LlmClient = {
    async *stream(request): AsyncGenerator<StreamEvent> {
      requests.push({ ...request, messages: structuredClone(request.messages) });
      const input = Math.round((request.system.length + JSON.stringify(request.tools).length + JSON.stringify(request.messages).length) / 4);
      const id = `c${++n}`;
      const content =
        n > turns
          ? [{ type: "text" as const, text: "done" }]
          : [{ type: "tool_call" as const, id, name: "write", args: { path: `/f${n}`, content: "0123456789\n".repeat(chars / 11) } }];
      yield { type: "done", message: { role: "assistant", content }, usage: { ...DEFAULT_USAGE, input }, stopReason: n > turns ? "end_turn" : "tool_use" };
    },
  };
  return { llm, requests };
}

describe("automatic compaction does not thrash", () => {
  for (const prune of [true, false]) {
    test(`40 KB write arguments on a 128k window, prune ${prune ? "on" : "off"}`, async () => {
      const { llm, requests } = bigWriter(40, 40_000);
      const h = makeAgent([], {
        llm,
        tools: [textTool("write", () => "written")],
        limits: { contextWindow: 128_000, maxTurns: 60, prune: { enabled: prune } },
      });
      expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
      expect(entriesOfType(h.sink.entries, "compaction/run").length).toBeLessThanOrEqual(prune ? 1 : 12);
      for (const r of requests) expect(JSON.stringify(r.messages).length / 4).toBeLessThan(128_000);
    });
  }
});

describe("pruning old write arguments", () => {
  const history: Message[] = [text("user", "go")];
  for (let i = 0; i < 12; i++) {
    history.push({ role: "assistant", content: [{ type: "tool_call", id: `w${i}`, name: "write", args: { path: `/f${i}`, content: "z".repeat(40_000), lines: [1, 2] } }] });
    history.push({ role: "tool", toolCallId: `w${i}`, content: [{ type: "text", text: "ok" }] });
  }

  test("cuts the outgoing copy only, keeps the arguments valid and the newest turns whole", () => {
    const before = JSON.stringify(history);
    const out = planPrune(history, DEFAULT_PRUNE_SETTINGS, { contextWindow: 200_000 }).messages;
    const args = (i: number) => (out[1 + i * 2]!.content[0] as { args: { path: string; content: string; lines: number[] } }).args;
    expect(args(0).content.length).toBeLessThan(5_000);
    expect(args(0).content).toContain("not shown here");
    expect(args(0).path).toBe("/f0");
    expect(args(0).lines).toEqual([1, 2]);
    expect(args(11).content.length).toBe(40_000);
    expect(JSON.stringify(history)).toBe(before);
  });
});

describe("loop guard and pruning", () => {
  const big = Array.from({ length: 400 }, (_, i) => `line ${i}: value ${i} filler filler`).join("\n");
  const read = toolWith("read", async (_id, p) => ok((p as { path: string }).path === "/a" ? big : "q".repeat(70_000)));
  const call = (i: number, path: string) => toolCallTurn([{ id: `c${i}`, name: "read", args: { path } }]);
  const last = (messages: readonly Message[]) => textOfMessage([...messages].reverse().find((m) => m.role === "tool"));

  test("a re-read of a result the model can no longer see is returned in full", async () => {
    const paths = ["/a", "/b1", "/b2", "/b3", "/b4", "/a", "/a"];
    const h = makeAgent([...paths.map((p, i) => call(i, p)), textReply("done")], { tools: [read], limits: { contextWindow: 200_000 } });
    await h.agent.prompt("go");
    const results = h.agent.messages.filter((m) => m.role === "tool").map(textOfMessage);
    expect(results[5]).toStartWith(big);
    // The one right after it is still in the protected tail, so it is stubbed.
    expect(last(h.agent.messages)).toContain("returned exactly the same");
  });
});

describe("onTurnEnd after a compaction inside the prompt", () => {
  test("still carries the final answer", async () => {
    const seen: string[] = [];
    const h = makeAgent(
      [
        textReply("first"),
        toolCallTurn([{ id: "c1", name: "t", args: {} }], { usage: { ...DEFAULT_USAGE, input: 190_000 } }),
        textReply("SECOND ANSWER"),
      ],
      {
        tools: [textTool("t", () => "r")],
        limits: { contextWindow: 200_000, compaction: { keepRecent: 4 } },
        hooks: { onTurnEnd: async (s) => void seen.push(s.assistantText) },
        resume: { messages: Array.from({ length: 20 }, (_, i) => text(i % 2 ? "assistant" : "user", `old ${i} ${"o".repeat(400)}`)), lastSeq: 0 },
      },
    );
    await h.agent.prompt("one");
    await h.agent.prompt("two");
    expect(entriesOfType(h.sink.entries, "compaction/run").length).toBeGreaterThan(0);
    expect(seen).toEqual(["first", "SECOND ANSWER"]);
  });
});

describe("a tool result that breaks the pipeline", () => {
  test("a malformed block becomes an error result and the history stays paired", async () => {
    const bad = toolWith("bad", async () => ({ content: [{ type: "image" }] }) as never);
    const h = makeAgent([toolCallTurn([{ id: "c", name: "bad", args: {} }]), textReply("ok")], { tools: [bad] });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(h.agent.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(textOfMessage(h.agent.messages[2])).toContain("invalid result");
  });

  test("a throw after execute still yields a result", async () => {
    const throwing = toolWith("t", async () => ({
      content: [{ type: "text", text: "fine" }],
      get details(): unknown {
        throw new Error("boom");
      },
    }));
    const h = makeAgent([toolCallTurn([{ id: "c", name: "t", args: {} }]), textReply("ok")], { tools: [throwing] });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(textOfMessage(h.agent.messages[2])).toContain("boom");
  });
});

describe("an oversized first message", () => {
  test("is refused before it enters the history, and the next prompt works", async () => {
    let asked = 0;
    const h = makeAgent([textReply("hi")], {
      limits: { contextWindow: 10_000 },
      contextProviders: [{ blocks: async () => ((asked += 1), ["ctx"]) }],
    });
    const r = await h.agent.prompt("x".repeat(60_000));
    expect(r.stopReason).toBe("error");
    expect(r.error).toContain("too large");
    expect(h.agent.messages).toEqual([]);
    expect(entriesOfType(h.sink.entries, "user/message")).toEqual([]);
    expect((await h.agent.prompt("small")).stopReason).toBe("end_turn");
    expect(textOfMessage(h.agent.messages[0])).toBe("ctxsmall");
    expect(asked).toBe(2);
  });
});

describe("cancel while a context provider is slow", () => {
  test("ends the prompt and hands the provider the signal", async () => {
    let signal: AbortSignal | undefined;
    const h = makeAgent([textReply("never")], {
      contextProviders: [{ scope: "prompt", blocks: (_q, s) => ((signal = s), new Promise<string[]>(() => {})) }],
    });
    const run = h.agent.prompt("go");
    while (!signal) await Bun.sleep(1);
    h.agent.abort();
    expect((await run).stopReason).toBe("cancelled");
    expect(signal.aborted).toBe(true);
  });
});

describe("cost of calls that leave nothing in the history", () => {
  const costOf = (_m: string, u: { input: number; output: number }) => u.input + u.output;

  test("a failed stream counts what the provider reported", async () => {
    const h = makeAgent(
      [
        (request) =>
          (async function* (): AsyncGenerator<StreamEvent> {
            request.onUsage?.({ input: 100, output: 1, cacheRead: 0, cacheWrite: 0 });
            yield { type: "error", error: "boom" };
          })(),
      ],
      { costOf },
    );
    await h.agent.prompt("go");
    expect(h.agent.usage.input).toBe(100);
    expect(h.agent.cost).toBe(101);
    expect(entriesOfType(h.sink.entries, "usage/record")[0]).toMatchObject({ data: { reason: "failed", cost: 101 } });
  });

  test("an empty answer is logged, so a resumed session counts it", async () => {
    const h = makeAgent([textReply(" "), textReply("ok")], { costOf });
    await h.agent.prompt("go");
    const log = h.sink.entries.map((e) => JSON.stringify(e)).join("\n");
    const replayed = replaySession(log);
    expect(replayed.ok && replayed.replay.cost).toBe(h.agent.cost!);
    expect(replayed.ok && replayed.replay.usage).toEqual(h.agent.usage);
  });

  test("a call that never answered is not counted", async () => {
    const h = makeAgent([[{ type: "error", error: "401" }]], { costOf });
    await h.agent.prompt("go");
    expect(h.agent.cost).toBe(0);
    expect(entriesOfType(h.sink.entries, "usage/record")).toEqual([]);
  });
});

describe("close", () => {
  test("cancels a running prompt, closes the sink once and refuses new prompts", async () => {
    let closed = 0;
    const entries: string[] = [];
    const h = makeAgent([waitUntilAborted([{ type: "text_delta", text: "p" }]), hangForever()], {
      sink: { append: async (e) => void entries.push(e.type), close: async () => void closed++ },
    });
    const run = h.agent.prompt("go");
    while (!h.llm.calls) await Bun.sleep(1);
    await Promise.all([h.agent.close(), h.agent.close()]);
    expect((await run).stopReason).toBe("cancelled");
    expect(entries.at(-1)).toBe("turn/end");
    expect(closed).toBe(1);
    await expect(h.agent.prompt("again")).rejects.toThrow("closed");
  });
});

describe("redaction and pictures", () => {
  test("image data is left alone, other strings are still masked", () => {
    const data = `iVBOR/${"A".repeat(80)}/x`;
    const out = redactDeep({ type: "image", data, mediaType: "image/png" });
    expect(out.data).toBe(data);
    expect(redactDeep({ type: "note", data }).data).not.toBe(data);
  });
});
