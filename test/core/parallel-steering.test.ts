import { describe, expect, test } from "bun:test";
import type { Agent } from "../../src/core";
import { makeAgent, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";
import type { ToolResult } from "../../src/core";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });

function timedTools() {
  const state = { active: 0, maxActive: 0 };
  const mk = (name: string, ms: number, text: string) =>
    toolWith(name, async () => {
      state.active++;
      state.maxActive = Math.max(state.maxActive, state.active);
      await sleep(ms);
      state.active--;
      return ok(text);
    });
  return { state, tools: [mk("slow", 40, "slow-result"), mk("fast", 1, "fast-result")] };
}

const twoCalls = () =>
  toolCallTurn([
    { id: "c1", name: "slow", args: {} },
    { id: "c2", name: "fast", args: {} },
  ]);

describe("parallel tool execution", () => {
  test("approved calls run concurrently; results stay in call order", async () => {
    const { state, tools } = timedTools();
    const h = makeAgent([twoCalls(), textReply("done")], { tools, limits: { parallelTools: true } });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(state.maxActive).toBe(2);
    const ends = h.events.filter((e) => e.type === "tool_execution_end").map((e) => (e.type === "tool_execution_end" ? e.toolCallId : ""));
    expect(ends).toEqual(["c2", "c1"]); // fast finished first
    const turnEnd = h.events.find((e) => e.type === "turn_end");
    if (turnEnd?.type !== "turn_end") throw new Error("no turn_end");
    expect(turnEnd.toolResults.map((tr) => tr.content[0]?.type === "text" ? tr.content[0].text : "")).toEqual([
      "slow-result",
      "fast-result",
    ]);
  });

  test("without the flag, calls stay sequential", async () => {
    const { state, tools } = timedTools();
    const h = makeAgent([twoCalls(), textReply("done")], { tools });
    await h.agent.prompt("go");
    expect(state.maxActive).toBe(1);
    const ends = h.events.filter((e) => e.type === "tool_execution_end").map((e) => (e.type === "tool_execution_end" ? e.toolCallId : ""));
    expect(ends).toEqual(["c1", "c2"]);
  });

  test("permission questions still happen one at a time, in call order", async () => {
    const { tools } = timedTools();
    let gateActive = 0;
    let gateMax = 0;
    const asked: string[] = [];
    const h = makeAgent([twoCalls(), textReply("done")], {
      tools,
      limits: { parallelTools: true },
      hooks: {
        beforeToolCall: async (call) => {
          gateActive++;
          gateMax = Math.max(gateMax, gateActive);
          asked.push(call.id);
          await sleep(5);
          gateActive--;
          return { decision: "allow", source: "rule" as const };
        },
      },
    });
    await h.agent.prompt("go");
    expect(gateMax).toBe(1);
    expect(asked).toEqual(["c1", "c2"]);
  });

  test("an abort during a later permission question does not invoke the already-approved call", async () => {
    const { state, tools } = timedTools();
    const h = makeAgent([twoCalls(), textReply("done")], {
      tools,
      limits: { parallelTools: true },
      hooks: {
        beforeToolCall: async (call) => {
          if (call.id === "c2") await sleep(40); // user deliberates; the abort lands here
          return { decision: "allow" as const, source: "rule" as const };
        },
      },
    });
    const p = h.agent.prompt("go");
    setTimeout(() => h.agent.abort(), 10);
    const r = await p;
    expect(r.stopReason).toBe("cancelled");
    expect(state.maxActive).toBe(0); // c1 was approved but never invoked after the abort
  });

  test("a denied call in a parallel turn is not executed, the rest still run", async () => {
    const { state, tools } = timedTools();
    const h = makeAgent([twoCalls(), textReply("done")], {
      tools,
      limits: { parallelTools: true },
      hooks: {
        beforeToolCall: async (call) =>
          call.id === "c1"
            ? { decision: "deny" as const, source: "rule" as const, reason: "no slow today" }
            : { decision: "allow" as const, source: "rule" as const },
      },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(state.maxActive).toBe(1);
    const turnEnd = h.events.find((e) => e.type === "turn_end");
    if (turnEnd?.type !== "turn_end") throw new Error("no turn_end");
    const texts = turnEnd.toolResults.map((tr) => (tr.content[0]?.type === "text" ? tr.content[0].text : ""));
    expect(texts[0]).toContain("Permission denied");
    expect(texts[1]).toBe("fast-result");
  });
});

describe("steering and follow-ups", () => {
  test("a steering text queued during a tool lands before the next model call", async () => {
    const holder: { agent?: Agent } = {};
    const t = toolWith("t", async () => {
      holder.agent!.steer("also check the tests");
      return ok("r");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("checked")], { tools: [t] });
    holder.agent = h.agent;
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    const second = h.llm.requests[1]!.messages;
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(JSON.stringify(second[3])).toContain("also check the tests");
  });

  test("steering queued while idle is consumed by the next prompt", async () => {
    const h = makeAgent([textReply("ok")]);
    h.agent.steer("pre-steer");
    expect(h.agent.pendingSteering).toBe(1);
    await h.agent.prompt("main");
    const first = h.llm.requests[0]!.messages;
    expect(JSON.stringify(first)).toContain("pre-steer");
    expect(JSON.stringify(first)).toContain("main");
    expect(h.agent.pendingSteering).toBe(0);
  });

  test("a follow-up queued while running runs as its own prompt cycle right after", async () => {
    const holder: { agent?: Agent; follow?: Promise<{ stopReason: string }> } = {};
    const t = toolWith("t", async () => {
      holder.follow = holder.agent!.followUp("and then this");
      return ok("r");
    });
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("one"), textReply("two")],
      { tools: [t] },
    );
    holder.agent = h.agent;
    const first = await h.agent.prompt("go");
    expect(first.stopReason).toBe("end_turn");
    const followResult = await holder.follow!;
    expect(followResult.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(3);
    expect(h.events.filter((e) => e.type === "agent_start")).toHaveLength(2);
    expect(h.llm.requests[2]!.messages.at(-1)).toMatchObject({ role: "user" });
    expect(JSON.stringify(h.llm.requests[2]!.messages.at(-1))).toContain("and then this");
  });

  test("an aborted follow-up resolves cancelled and never runs a phantom prompt cycle", async () => {
    const holder: { agent?: Agent; follow?: Promise<{ stopReason: string }> } = {};
    const t = toolWith("t", async () => {
      holder.follow = holder.agent!.followUp("PHANTOM-FOLLOWUP");
      await sleep(40);
      return ok("r");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("one")], { tools: [t] });
    holder.agent = h.agent;
    const p = h.agent.prompt("go");
    setTimeout(() => h.agent.abort(), 10);
    const first = await p;
    expect(first.stopReason).toBe("cancelled");
    const followResult = await holder.follow!;
    expect(followResult.stopReason).toBe("cancelled");
    // No phantom cycle: the queued text never enters history/log and no second prompt starts.
    expect(JSON.stringify(h.agent.messages)).not.toContain("PHANTOM-FOLLOWUP");
    expect(h.llm.calls).toBe(1);
    expect(h.events.filter((e) => e.type === "agent_start")).toHaveLength(1);
  });

  test("followUp while idle behaves like prompt", async () => {
    const h = makeAgent([textReply("solo")]);
    const r = await h.agent.followUp("just this");
    expect(r.stopReason).toBe("end_turn");
    expect(h.llm.calls).toBe(1);
  });
});
