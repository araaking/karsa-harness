// F1-05: the stop gate (off by default, K7).

import { describe, expect, test } from "bun:test";
import { createStopGateChain, replayEntries, type Hooks, type LogEnvelope } from "../../src/core";
import { createTodoTool } from "../../src/tools/todo";
import { buildStopGate } from "../../src/cli/session/session-stop-gate";
import { entriesOfType, makeAgent, ok, textOfMessage, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const openTodo = () =>
  toolCallTurn([{ id: "t1", name: "todo", args: { entries: [{ content: "write tests", status: "pending" }] } }]);

const work = toolWith("work", async () => ok("done"));

function agentWith(turns: Parameters<typeof makeAgent>[0], hooks: Partial<Hooks>, extra: Parameters<typeof makeAgent>[1] = {}) {
  return makeAgent(turns, { tools: [createTodoTool(), work], hooks, ...extra });
}

const todoGate = (h: () => ReturnType<typeof makeAgent>, over: { planMode?: () => boolean; maxNudges?: number } = {}) =>
  buildStopGate({
    config: { todos: true, verify: "off", maxNudges: over.maxNudges ?? 2 },
    messages: () => h().agent.messages,
    isPlanMode: over.planMode ?? (() => false),
  })!;

const nudges = (h: ReturnType<typeof makeAgent>) =>
  h.agent.messages.filter((m) => m.role === "user" && textOfMessage(m).startsWith("[stop-gate:")).length;

describe("stop gate (F1-05)", () => {
  test("an open todo gets one nudge; a model that stops again without any tool call is not nudged twice", async () => {
    let h!: ReturnType<typeof makeAgent>;
    h = agentWith([openTodo(), textReply("done"), textReply("really done")], { beforeStop: todoGate(() => h) });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(nudges(h)).toBe(1);
    expect(h.llm.calls).toBe(3);
    expect(entriesOfType(h.sink.entries, "user/message")).toHaveLength(2);
    const replay = replayEntries({ type: "session", version: 1, id: "s", cwd: "/w", model: "m", createdAt: 0 }, h.sink.entries as LogEnvelope[]);
    expect(replay.messages).toEqual([...h.agent.messages]);
  });

  test("max_nudges caps the nudges", async () => {
    let h!: ReturnType<typeof makeAgent>;
    const w = (id: string) => toolCallTurn([{ id, name: "work", args: { id } }]);
    h = agentWith(
      [openTodo(), textReply("a"), w("w1"), textReply("b"), w("w2"), textReply("c")],
      { beforeStop: todoGate(() => h) },
    );
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(nudges(h)).toBe(2);
  });

  test("no gate when everything is off (the default)", () => {
    expect(buildStopGate({ config: undefined, messages: () => [], isPlanMode: () => false })).toBeUndefined();
    expect(
      buildStopGate({ config: { todos: false, verify: "off", maxNudges: 2 }, messages: () => [], isPlanMode: () => false }),
    ).toBeUndefined();
  });

  test("skipped in plan mode", async () => {
    let h!: ReturnType<typeof makeAgent>;
    h = agentWith([openTodo(), textReply("done")], { beforeStop: todoGate(() => h, { planMode: () => true }) });
    await h.agent.prompt("go");
    expect(nudges(h)).toBe(0);
  });

  test("skipped when the user refused a call in this prompt", async () => {
    let h!: ReturnType<typeof makeAgent>;
    h = agentWith([openTodo(), toolCallTurn([{ id: "w", name: "work", args: {} }]), textReply("done")], {
      beforeStop: todoGate(() => h),
      beforeToolCall: async (call) =>
        call.name === "work" ? { decision: "deny", source: "user" } : { decision: "allow", source: "rule" },
    });
    await h.agent.prompt("go");
    expect(nudges(h)).toBe(0);
  });

  test("skipped while a steering message or a follow-up is waiting", async () => {
    for (const queue of ["steer", "followUp"] as const) {
      let h!: ReturnType<typeof makeAgent>;
      let asked = 0;
      let follow: Promise<unknown> | undefined;
      const queueing = toolWith("queue", async () => {
        if (queue === "steer") h.agent.steer("and this");
        else follow = h.agent.followUp("and this");
        return ok("queued");
      });
      h = makeAgent(
        [toolCallTurn([{ id: "q", name: "queue", args: {} }]), textReply("done"), textReply("follow-up done")],
        {
          tools: [queueing],
          hooks: { beforeStop: async () => (asked++, undefined) },
        },
      );
      await h.agent.prompt("go");
      await follow;
      // The follow-up's own end still asks; the first end with a queued follow-up does not.
      expect(asked).toBe(1);
    }
  });

  test("not asked once the turn limit is reached, so a finished answer stays end_turn", async () => {
    let h!: ReturnType<typeof makeAgent>;
    h = agentWith([openTodo(), textReply("done")], { beforeStop: todoGate(() => h) }, { limits: { maxTurns: 2 } });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(nudges(h)).toBe(0);
  });

  test("an aborted prompt is not nudged", async () => {
    let h!: ReturnType<typeof makeAgent>;
    let asked = 0;
    h = makeAgent(
      [
        () =>
          (async function* () {
            h.agent.abort();
            yield { type: "text_delta" as const, text: "x" };
          })(),
      ],
      { hooks: { beforeStop: async () => (asked++, "again") } },
    );
    expect((await h.agent.prompt("go")).stopReason).toBe("cancelled");
    expect(asked).toBe(0);
  });

  test("the chain asks the checks in order and gives the first answer", async () => {
    const seen: string[] = [];
    const gate = createStopGateChain({
      maxNudges: 1,
      checks: [async () => (seen.push("a"), undefined), async () => (seen.push("b"), "nudge"), async () => (seen.push("c"), "other")],
    });
    expect(await gate({ nudges: 0, toolCallsSinceNudge: 0 })).toBe("nudge");
    expect(seen).toEqual(["a", "b"]);
    expect(await gate({ nudges: 1, toolCallsSinceNudge: 3 })).toBeUndefined();
  });
});
