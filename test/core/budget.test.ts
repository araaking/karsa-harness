// F1-09: wall-clock and token budgets (and the review findings on them).

import { describe, expect, test } from "bun:test";
import { createAskUserTool } from "../../src/tools/ask-user";
import { entriesOfType, makeAgent, ok, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn, DEFAULT_USAGE } from "../support/fake-llm";

const step = (id: string) => toolCallTurn([{ id, name: "t", args: { id } }]);
/** A clock the test drives: `advance` moves it, nothing else does. */
function clock() {
  let at = 1000;
  return { now: () => at, advance: (ms: number) => void (at += ms) };
}

describe("wall-clock budget", () => {
  test("wraps up once, then stops", async () => {
    const c = clock();
    const t = toolWith("t", async () => (c.advance(27_000), ok("x")));
    const h = makeAgent([step("1"), step("2"), step("3"), step("4"), textReply("never")], {
      tools: [t],
      limits: { maxWallS: 100 },
      now: c.now,
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("max_turn_requests");
    expect(r.detail).toBe("max_wall");
    expect(r.error).toContain("wall-clock");
    const notices = h.llm.requests.filter((q) => q.trailer?.includes("wrap up"));
    expect(notices).toHaveLength(1);
    expect(h.llm.calls).toBe(4);
  });

  test("time spent in ask_user does not count", async () => {
    const c = clock();
    const ask = createAskUserTool(async () => {
      c.advance(3_600_000);
      return { kind: "text" as const, text: "yes" };
    });
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "ask_user", args: { question: "ok?" } }]), textReply("done")],
      { tools: [ask], limits: { maxWallS: 60 }, now: c.now },
    );
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.requests[1]!.trailer).toContain("elapsed 0s");
  });

  test("time spent waiting on a permission question does not count", async () => {
    const c = clock();
    const h = makeAgent([step("1"), textReply("done")], {
      tools: [toolWith("t", async () => ok("x"))],
      limits: { maxWallS: 60 },
      now: c.now,
      hooks: { beforeToolCall: async () => (c.advance(3_600_000), { decision: "allow" as const, source: "user" as const }) },
    });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });
});

describe("token budget", () => {
  const cached = { input: 10, output: 10, cacheRead: 600, cacheWrite: 0 };

  test("max_total_tokens counts every token of every call, cached ones included", async () => {
    const t = toolWith("t", async () => ok("x"));
    const h = makeAgent(
      [
        toolCallTurn([{ id: "c1", name: "t", args: {} }], { usage: cached }),
        toolCallTurn([{ id: "c2", name: "t", args: { a: 1 } }], { usage: cached }),
        textReply("done"),
      ],
      { tools: [t], limits: { maxTotalTokens: 1000 } },
    );
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("max_turn_requests");
    expect(r.detail).toBe("max_total_tokens");
    expect(r.error).toContain("1240 used");
    expect(h.llm.calls).toBe(2);
  });

  test("the budget is per prompt: what earlier prompts used does not count", async () => {
    const h = makeAgent([textReply("a", { usage: cached }), textReply("b", { usage: cached })], {
      limits: { maxTotalTokens: 1000 },
    });
    expect((await h.agent.prompt("one")).stopReason).toBe("end_turn");
    expect((await h.agent.prompt("two")).stopReason).toBe("end_turn");
  });

  test("a cache write counts too", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }], { usage: { ...DEFAULT_USAGE, cacheWrite: 2000 } }), textReply("x")], {
      tools: [toolWith("t", async () => ok("x"))],
      limits: { maxTotalTokens: 1000 },
    });
    expect((await h.agent.prompt("go")).detail).toBe("max_total_tokens");
    expect(entriesOfType(h.sink.entries, "turn/end")).toHaveLength(1);
  });
});
