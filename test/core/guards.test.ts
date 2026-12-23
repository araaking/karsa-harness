import { describe, expect, test } from "bun:test";
import { makeAgent, textTool } from "../support/agent-helpers";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";

const noop = textTool("t", () => "r");

/** n tool-call turns in a row (the model never stops by itself). */
function endlessTools(n: number, usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }): Turn[] {
  return Array.from({ length: n }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "t", args: {} }], usage ? { usage } : {}));
}

describe("guard: maxTurns", () => {
  test("stops with max_turn_requests after maxTurns model calls", async () => {
    const h = makeAgent(endlessTools(10), { tools: [noop], limits: { maxTurns: 3 } });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_turn_requests" });
    expect(h.llm.calls).toBe(3);
    // History stays valid: the last tool call has its result.
    expect(h.agent.messages[h.agent.messages.length - 1]?.role).toBe("tool");
  });

  test("the count is per prompt()", async () => {
    const h = makeAgent([...endlessTools(2), textReply("fine")], { tools: [noop], limits: { maxTurns: 2 } });
    expect((await h.agent.prompt("one")).stopReason).toBe("max_turn_requests");
    expect((await h.agent.prompt("two")).stopReason).toBe("end_turn");
  });

  test("default limit is 50", async () => {
    const h = makeAgent(endlessTools(60), { tools: [noop] });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("max_turn_requests");
    expect(h.llm.calls).toBe(50);
  });

  test("failed model calls count too (max_tokens with tool calls keeps retrying only up to the limit)", async () => {
    const cut = (i: number): Turn => {
      const t = toolCallTurn([{ id: `c${i}`, name: "t", args: {} }]);
      const last = t[t.length - 1];
      if (last?.type === "done") last.stopReason = "max_tokens";
      return t;
    };
    const h = makeAgent([cut(0), cut(1), cut(2), cut(3)], { tools: [noop], limits: { maxTurns: 2 } });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("max_turn_requests");
    expect(h.llm.calls).toBe(2);
  });
});

describe("guard: a spend cap that cannot be checked refuses (BUG-60)", () => {
  test("a throwing spendCheck hook ends the prompt with an error before any model call", async () => {
    const h = makeAgent([textReply("never")], {
      hooks: {
        spendCheck: async () => {
          throw new Error("ledger exploded");
        },
      },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("error");
    expect(r.detail).toBe("spend_cap");
    expect(r.error).toContain("spend cap could not be checked");
    expect(r.error).toContain("ledger exploded");
    expect(h.llm.calls).toBe(0);
    expect(h.agent.messages).toEqual([]);
    expect(h.errors).toHaveLength(1);
  });

  test("a check that throws later stops before the next model call", async () => {
    let checks = 0;
    const h = makeAgent(endlessTools(5), {
      tools: [noop],
      hooks: {
        spendCheck: async () => () => {
          if (++checks > 2) throw new Error("boom");
          return undefined;
        },
      },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("error");
    expect(r.error).toContain("spend cap could not be checked");
    expect(h.llm.calls).toBe(1);
    expect(h.agent.messages.at(-1)?.role).toBe("tool");
  });
});

describe("guard: maxCostUsd", () => {
  test("stops with max_turn_requests / max_cost once known cost reaches the limit", async () => {
    const h = makeAgent(endlessTools(10), {
      tools: [noop],
      costOf: () => 1,
      limits: { maxCostUsd: 2 },
    });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_turn_requests", detail: "max_cost" });
    expect(h.llm.calls).toBe(2);
    expect(h.agent.cost).toBe(2);
  });

  test("cumulative across prompts", async () => {
    const h = makeAgent([textReply("a"), textReply("b")], { costOf: () => 1, limits: { maxCostUsd: 1 } });
    expect((await h.agent.prompt("one")).stopReason).toBe("end_turn");
    const r = await h.agent.prompt("two");
    expect(r).toEqual({ stopReason: "max_turn_requests", detail: "max_cost" });
    expect(h.llm.calls).toBe(1);
  });

  test("not enforced while the cost is unknown", async () => {
    const h = makeAgent(endlessTools(10), { tools: [noop], limits: { maxCostUsd: 0.0001, maxTurns: 4 } });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_turn_requests" }); // the maxTurns guard, not max_cost
    expect(h.llm.calls).toBe(4);
    expect(h.agent.cost).toBeUndefined();
  });

  test("below the limit does not stop", async () => {
    const h = makeAgent([...endlessTools(2), textReply("done")], {
      tools: [noop],
      costOf: () => 0.1,
      limits: { maxCostUsd: 5 },
    });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });
});

describe("guard: context window (85%)", () => {
  const usage = (input: number, cacheRead = 0, cacheWrite = 0) => ({ input, output: 3, cacheRead, cacheWrite });

  test("stops with max_tokens / context_limit when the last call used >= 85% (input + cacheRead + cacheWrite)", async () => {
    const h = makeAgent(endlessTools(5, usage(60, 20, 5)), { tools: [noop], limits: { contextWindow: 100 } });
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "max_tokens", detail: "context_limit" });
    expect(h.llm.calls).toBe(1);
  });

  test("just below 85% keeps going", async () => {
    const h = makeAgent([...endlessTools(1, usage(84)), textReply("ok")], { tools: [noop], limits: { contextWindow: 100 } });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });

  test("uses the LAST call, not the cumulative total", async () => {
    const h = makeAgent([...endlessTools(3, usage(50)), textReply("ok")], { tools: [noop], limits: { contextWindow: 100 } });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(h.agent.usage.input).toBe(50 * 3 + 10);
  });

  test("applies across prompts (the context persists)", async () => {
    const h = makeAgent([textReply("big", { usage: usage(90) }), textReply("never")], { limits: { contextWindow: 100 } });
    expect((await h.agent.prompt("one")).stopReason).toBe("end_turn");
    expect(await h.agent.prompt("two")).toEqual({ stopReason: "max_tokens", detail: "context_limit" });
    expect(h.llm.calls).toBe(1);
  });

  test("off when the window is unknown", async () => {
    const h = makeAgent([...endlessTools(1, usage(1_000_000)), textReply("ok")], { tools: [noop] });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });
});

describe("usage and cost accounting", () => {
  test("usage accumulates per call and in total", async () => {
    const h = makeAgent([...endlessTools(1), textReply("ok", { usage: { input: 7, output: 2, cacheRead: 3, cacheWrite: 1 } })], {
      tools: [noop],
    });
    await h.agent.prompt("go");
    expect(h.agent.usage).toEqual({ input: 17, output: 7, cacheRead: 3, cacheWrite: 1 });
    expect(h.agent.lastCallUsage).toEqual({ input: 7, output: 2, cacheRead: 3, cacheWrite: 1 });
  });

  test("cost sums costOf results", async () => {
    const h = makeAgent([...endlessTools(1), textReply("ok")], {
      tools: [noop],
      costOf: (model, u) => {
        expect(model).toBe("fake-model");
        return u.input * 0.01;
      },
    });
    await h.agent.prompt("go");
    expect(h.agent.cost).toBeCloseTo(0.2, 10);
  });

  test("no costOf: cost stays unknown, never 0", async () => {
    const h = makeAgent([textReply("ok")]);
    await h.agent.prompt("go");
    expect(h.agent.cost).toBeUndefined();
  });

  test("one unknown call makes the total unknown for good", async () => {
    let n = 0;
    const h = makeAgent([...endlessTools(2), textReply("ok")], {
      tools: [noop],
      costOf: () => (++n === 2 ? undefined : 1),
    });
    await h.agent.prompt("go");
    expect(h.agent.cost).toBeUndefined();
  });

  test("a throwing costOf is reported and the cost is unknown", async () => {
    const h = makeAgent([textReply("ok")], {
      costOf: () => {
        throw new Error("pricing table broke");
      },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(h.agent.cost).toBeUndefined();
    expect(h.errors).toHaveLength(1);
  });
});
