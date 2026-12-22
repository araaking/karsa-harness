import { describe, expect, test } from "bun:test";
import { createTodoTool } from "../../src/tools/todo";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeAgent, textOfMessage, textTool } from "../support/agent-helpers";

function toolTexts(agent: ReturnType<typeof makeAgent>["agent"]): string[] {
  return agent.messages
    .filter((m) => m.role === "tool")
    .map((m) => textOfMessage(m));
}

describe("loop guard (repeat reminder)", () => {
  test("identical consecutive calls get an advisory reminder from the 3rd on, execution continues", async () => {
    const call = { id: "c1", name: "echo", args: { x: 1 } };
    const turns = [
      toolCallTurn([{ ...call, id: "c1" }]),
      toolCallTurn([{ ...call, id: "c2" }]),
      toolCallTurn([{ ...call, id: "c3" }]),
      toolCallTurn([{ ...call, id: "c4" }]),
      textReply("done"),
    ];
    const { agent } = makeAgent(turns, { tools: [textTool("echo", () => "ok")] });
    const result = await agent.prompt("go");
    expect(result.stopReason).toBe("end_turn");
    const texts = toolTexts(agent);
    expect(texts).toHaveLength(4);
    expect(texts[0]).toBe("ok");
    expect(texts[1]).toBe("ok");
    expect(texts[2]).toContain("ok");
    expect(texts[2]).toContain("[loop-guard:");
    expect(texts[2]).toContain("3 times in a row");
    expect(texts[3]).toContain("4 times in a row");
  });

  test("a different call breaks the streak; todo calls do not (bookkeeping)", async () => {
    const turns = [
      toolCallTurn([{ id: "c1", name: "echo", args: { x: 1 } }]),
      toolCallTurn([{ id: "c2", name: "todo", args: { entries: [] } }]),
      toolCallTurn([{ id: "c3", name: "echo", args: { x: 1 } }]),
      toolCallTurn([{ id: "c4", name: "echo", args: { x: 1 } }]),
      textReply("done"),
    ];
    const { agent } = makeAgent(turns, {
      tools: [textTool("echo", () => "ok"), createTodoTool()],
    });
    await agent.prompt("go");
    const texts = toolTexts(agent);
    // echo runs 1, (todo interleaved), 2, 3 -> reminder only on the last echo.
    expect(texts[0]).toBe("ok");
    expect(texts[2]).toBe("ok");
    expect(texts[3]).toContain("[loop-guard:");
  });

  test("different arguments are not a repeat", async () => {
    const turns = [
      toolCallTurn([{ id: "c1", name: "echo", args: { x: 1 } }]),
      toolCallTurn([{ id: "c2", name: "echo", args: { x: 2 } }]),
      toolCallTurn([{ id: "c3", name: "echo", args: { x: 1 } }]),
      textReply("done"),
    ];
    const { agent } = makeAgent(turns, { tools: [textTool("echo", () => "ok")] });
    await agent.prompt("go");
    for (const t of toolTexts(agent)) expect(t).not.toContain("[loop-guard:");
  });
});

describe("per-turn status line", () => {
  test("decorates the outgoing request from the 2nd model call, never the stored history", async () => {
    const turns = [
      toolCallTurn([{ id: "c1", name: "echo", args: {} }]),
      textReply("done"),
    ];
    const { agent, llm } = makeAgent(turns, {
      tools: [textTool("echo", () => "ok")],
      limits: { maxTurns: 50, contextWindow: 1000 },
    });
    await agent.prompt("go");
    expect(llm.calls).toBe(2);
    const firstTexts = llm.requests[0]!.messages.map((m) => textOfMessage(m)).join("\n");
    expect(firstTexts).not.toContain("[karsa status:");
    // The status line travels as the request trailer, never inside the messages (prompt-cache prefix).
    expect(llm.requests[0]!.trailer).toBeUndefined();
    expect(llm.requests[1]!.trailer).toContain("[karsa status: turn 2/50");
    expect(llm.requests[1]!.trailer).toContain("context 1% used (10/1000 tokens)");
    const secondTexts = llm.requests[1]!.messages.map((m) => textOfMessage(m)).join("\n");
    expect(secondTexts).not.toContain("[karsa status:");
    // The stored history (and therefore the log/replay) never sees the line.
    const history = agent.messages.map((m) => textOfMessage(m)).join("\n");
    expect(history).not.toContain("[karsa status:");
  });
});

// ---- Loop guard v2 (P1-3) ----
import { createLoopGuard, DEFAULT_EXEMPT_TOOLS, DEFAULT_PROGRESS_TOOLS, type GuardVerdict } from "../../src/core";
import type { ToolResult } from "../../src/core";

const okR = (text = "ok"): ToolResult => ({ content: [{ type: "text", text }] });
const errR = (text = "boom"): ToolResult => ({ content: [{ type: "text", text }], isError: true });
const mk = (mode: "advisory" | "strict" = "advisory") =>
  createLoopGuard({ mode, progressTools: DEFAULT_PROGRESS_TOOLS, exempt: DEFAULT_EXEMPT_TOOLS });
const kinds = (vs: GuardVerdict[]) => vs.map((v) => v.kind);

describe("loop guard v2: detectors (pure)", () => {
  test("A-B-A-B-A-B (3 rounds) -> remind on the 6th call, nothing before", () => {
    const g = mk();
    const A = { name: "read", args: { path: "/a" } };
    const B = { name: "grep", args: { pattern: "x" } };
    const vs = [A, B, A, B, A, B].map((c) => g.observe(c, okR(`out ${c.name}`)));
    expect(kinds(vs)).toEqual(["none", "none", "none", "none", "none", "remind"]);
    expect((vs[5] as { text: string }).text).toContain("going in circles");
  });

  test("bash failing with slightly different args -> warning on the 3rd failure", () => {
    const g = mk();
    const vs = ["ls /x1", "ls /x12", "ls /x123"].map((cmd, i) => g.observe({ name: "bash", args: { command: `${cmd}a${"b".repeat(i)}` } }, errR(`no such file ${i}${"z".repeat(i)}`)));
    expect(kinds(vs)).toEqual(["none", "none", "remind"]);
    expect((vs[2] as { text: string }).text).toContain("failed 3 times in a row");
  });

  test("identical failure: warn at 2, strong at 5; a successful write in between resets", () => {
    const g = mk();
    const c = { name: "edit", args: { path: "/a", n: 1 } };
    expect(kinds([g.observe(c, errR("no match")), g.observe(c, errR("no match"))])).toEqual(["none", "remind"]);
    g.observe({ name: "write", args: { path: "/b" } }, okR()); // progress
    expect(g.observe(c, errR("no match")).kind).toBe("none"); // counter was reset
    const g2 = mk();
    const vs = Array.from({ length: 5 }, () => g2.observe(c, errR("no match")));
    expect((vs[4] as { text: string }).text).toContain("failed 5 times with the same error");
  });

  test("digits are normalised in failure fingerprints (ids, timestamps)", () => {
    const g = mk();
    const v1 = g.observe({ name: "read", args: { path: "/a", id: 11 } }, errR("not found at 100"));
    const v2 = g.observe({ name: "read", args: { path: "/a", id: 22 } }, errR("not found at 200"));
    expect(v1.kind).toBe("none");
    expect(v2.kind).toBe("remind");
  });

  test("BUG-59: the same error on v1/a.ts and v2/a.ts is not one repeated failure", () => {
    const attempts: [unknown, unknown][] = [
      [{ path: "v1/a.ts" }, { path: "v2/a.ts" }],
      [{ path: "v1" }, { path: "v2" }],
      [{ command: "cat src/v1/a.ts" }, { command: "cat src/v2/a.ts" }],
      [{ command: "node step1.js" }, { command: "node step2.js" }],
      [{ path: "/a", offset: 100 }, { path: "/a", offset: 200 }],
    ];
    for (const [first, second] of attempts) {
      const g = mk();
      g.observe({ name: "read", args: first }, errR("no such file"));
      expect([first, g.observe({ name: "read", args: second }, errR("no such file")).kind]).toEqual([first, "none"]);
    }
  });

  test("BUG-59: ids, ports, line numbers and temp paths in the output still count as the same failure", () => {
    const attempts: [unknown, unknown][] = [
      [{ command: "curl localhost:8080/job?id=17" }, { command: "curl localhost:8080/job?id=18" }],
      [{ command: "sleep 1\necho 2" }, { command: "sleep 3\necho 4" }],
      [{ command: "make" }, { command: "make" }],
    ];
    for (const [first, second] of attempts) {
      const g = mk();
      g.observe({ name: "bash", args: first }, errR("job 17 failed: /tmp/build-111/x.o:12"));
      const v = g.observe({ name: "bash", args: second }, errR("job 17 failed: /tmp/build-111/x.o:99"));
      expect([first, v.kind]).toEqual([first, "remind"]);
    }
    const g = mk();
    g.observe({ name: "bash", args: { command: "make" } }, errR("error in /tmp/build-111/x.o"));
    expect(g.observe({ name: "bash", args: { command: "make" } }, errR("error in /tmp/build-222/x.o")).kind).toBe("remind");
  });

  test("two identical read results >= 512 chars: the second becomes a stub naming tool and args", () => {
    const g = mk();
    const c = { name: "read", args: { path: "/big.txt" } };
    const big = "x".repeat(600);
    expect(g.observe(c, okR(big)).kind).toBe("none");
    const v = g.observe(c, okR(big));
    expect(v.kind).toBe("stub");
    expect((v as { text: string }).text).toContain("read(");
    expect((v as { text: string }).text).toContain("/big.txt");
    // a changed result is not a stub; a mutation in between clears the memory
    const g2 = mk();
    g2.observe(c, okR(big));
    g2.observe({ name: "edit", args: { path: "/big.txt" } }, okR());
    expect(g2.observe(c, okR(big)).kind).toBe("none");
  });

  test("advisory never stops; strict stops a failure spiral at 8", () => {
    const adv = mk("advisory");
    const strict = mk("strict");
    let last: GuardVerdict = { kind: "none" };
    let stopAt = 0;
    for (let i = 1; i <= 12; i++) {
      const call = { name: "bash", args: { command: `try ${"x".repeat(i)}` } };
      const result = errR(`error variant ${"q".repeat(i * 3)}`);
      expect(adv.observe(call, result).kind).not.toBe("stop");
      last = strict.observe(call, result);
      if (last.kind === "stop" && stopAt === 0) stopAt = i;
    }
    expect(stopAt).toBe(8);
  });

  test("unknown-tool streak warns at 3; exempt tools are ignored; reset() forgets", () => {
    const g = mk();
    const unk = { content: [{ type: "text" as const, text: "Unknown tool: x" }], isError: true, details: { unknownTool: true } };
    const vs = ["a", "b", "c"].map((n) => g.observe({ name: n, args: {} }, unk));
    expect(vs[2]!.kind).toBe("remind");
    expect((vs[2] as { text: string }).text).toContain("does not exist");
    expect(g.observe({ name: "todo", args: {} }, errR()).kind).toBe("none");
    g.reset();
    expect(g.observe({ name: "d", args: {} }, unk).kind).toBe("none");
  });
});

describe("loop guard v2: in the loop", () => {
  test("strict: a failure spiral ends the prompt with max_turn_requests / loop_detected, every call answered", async () => {
    const failing = textTool("flaky", () => {
      throw new Error("always broken");
    });
    const turns = Array.from({ length: 12 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "flaky", args: { n: i * 1000 } }]));
    const { agent } = makeAgent(turns, { tools: [failing], limits: { maxTurns: 50, loopGuard: "strict" } });
    const r = await agent.prompt("go");
    expect(r.stopReason).toBe("max_turn_requests");
    expect(r.detail).toBe("loop_detected");
    expect(agent.messages.filter((m) => m.role === "tool")).toHaveLength(8);
    expect(toolTexts(agent).at(-1)).toContain("stopping this run");
  });

  test("advisory: the same spiral runs to the model's own end, only reminders", async () => {
    const failing = textTool("flaky", () => {
      throw new Error("always broken");
    });
    const turns = [
      ...Array.from({ length: 10 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "flaky", args: { n: i * 1000 } }])),
      textReply("giving up"),
    ];
    const { agent } = makeAgent(turns, { tools: [failing], limits: { maxTurns: 50 } });
    const r = await agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(toolTexts(agent).some((t) => t.includes("[loop-guard:"))).toBe(true);
  });

  test("identical large read results: the 2nd is a stub in the history (and replay equals history)", async () => {
    const big = "y".repeat(700);
    const turns = [
      toolCallTurn([{ id: "c1", name: "read", args: { path: "/f" } }]),
      toolCallTurn([{ id: "c2", name: "read", args: { path: "/f" } }]),
      textReply("done"),
    ];
    const { agent, sink } = makeAgent(turns, { tools: [textTool("read", () => big)] });
    await agent.prompt("go");
    const texts = toolTexts(agent);
    expect(texts[0]).toBe(big);
    expect(texts[1]).toContain("returned exactly the same 700 characters");
    const { replaySession } = await import("../../src/core");
    const parsed = replaySession(sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...agent.messages]);
  });

  test("parallel path: identical calls of one turn are counted too", async () => {
    const turns = [
      toolCallTurn([
        { id: "a1", name: "echo", args: { x: 1 } },
        { id: "a2", name: "echo", args: { x: 1 } },
        { id: "a3", name: "echo", args: { x: 1 } },
      ]),
      textReply("done"),
    ];
    const { agent } = makeAgent(turns, { tools: [textTool("echo", () => "ok")], limits: { maxTurns: 50, parallelTools: true } });
    await agent.prompt("go");
    const byId = new Map(agent.messages.filter((m) => m.role === "tool").map((m) => [(m as { toolCallId: string }).toolCallId, textOfMessage(m)]));
    // Observed in completion order: exactly one of the three (the last to finish) carries the reminder.
    const reminded = [...byId.values()].filter((t) => t.includes("3 times in a row"));
    expect(reminded).toHaveLength(1);
    expect([...byId.values()].filter((t) => t === "ok")).toHaveLength(2);
  });
});
