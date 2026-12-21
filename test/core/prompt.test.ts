import { describe, expect, test } from "bun:test";
import type { AgentEvent, ContextProvider, TurnSnapshot } from "../../src/core";
import { entriesOfType, makeAgent, textOfMessage, textTool } from "../support/agent-helpers";
import { errorTurn, textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";

const provider = (...blocks: string[]): ContextProvider => ({ blocks: async () => blocks });

describe("first prompt: session start and context blocks", () => {
  test("context blocks (in provider order) then the user text, on the first prompt only", async () => {
    const h = makeAgent([textReply("a"), textReply("b")], {
      contextProviders: [provider("<env>x</env>"), provider("<p>1</p>", "<p>2</p>")],
    });
    await h.agent.prompt("hello");
    await h.agent.prompt("again");
    const first = h.llm.requests[0]?.messages[0];
    expect(first?.content).toEqual([
      { type: "text", text: "<env>x</env>" },
      { type: "text", text: "<p>1</p>" },
      { type: "text", text: "<p>2</p>" },
      { type: "text", text: "hello" },
    ]);
    const secondUser = h.llm.requests[1]?.messages[2];
    expect(secondUser?.role).toBe("user");
    // The ephemeral per-turn status line rides as the request trailer, not inside the messages.
    const secondTexts = (secondUser?.content ?? []).map((c) => (c.type === "text" ? c.text : ""));
    expect(secondTexts).toEqual(["again"]);
    expect(h.llm.requests[1]?.trailer).toContain("[karsa status: turn 1/50");
  });

  test("onSessionStart is called once, before the context providers", async () => {
    const order: string[] = [];
    const h = makeAgent([textReply("a"), textReply("b")], {
      hooks: {
        onSessionStart: async () => {
          order.push("session");
        },
      },
      contextProviders: [
        {
          blocks: async () => {
            order.push("provider");
            return ["b"];
          },
        },
      ],
    });
    await h.agent.prompt("1");
    await h.agent.prompt("2");
    expect(order).toEqual(["session", "provider"]);
  });

  test("a provider that throws is skipped and reported; a failing onSessionStart does not stop the prompt", async () => {
    const h = makeAgent([textReply("ok")], {
      hooks: {
        onSessionStart: async () => {
          throw new Error("start failed");
        },
      },
      contextProviders: [
        {
          blocks: async () => {
            throw new Error("provider failed");
          },
        },
        provider("good"),
      ],
    });
    const r = await h.agent.prompt("hi");
    expect(r.stopReason).toBe("end_turn");
    expect(h.errors.map((e) => (e as Error).message)).toEqual(["start failed", "provider failed"]);
    expect(h.llm.requests[0]?.messages[0]?.content).toEqual([
      { type: "text", text: "good" },
      { type: "text", text: "hi" },
    ]);
  });

  test("the log keeps the raw text and the context blocks separately, only on the first prompt", async () => {
    const h = makeAgent([textReply("a"), textReply("b")], { contextProviders: [provider("<ctx/>")] });
    await h.agent.prompt("one");
    await h.agent.prompt("two");
    const users = entriesOfType(h.sink.entries, "user/message");
    expect(users[0]).toMatchObject({ data: { text: "one", contextBlocks: ["<ctx/>"] } });
    expect((users[1] as { data: object }).data).toEqual({ text: "two" });
  });
});

describe("hooks.onTurnEnd", () => {
  test("snapshot has the raw user text (no context blocks), final assistant text and a message copy", async () => {
    const snaps: TurnSnapshot[] = [];
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }], { text: "checking" }), textReply("final answer")], {
      tools: [t],
      contextProviders: [provider("<ctx/>")],
      hooks: {
        onTurnEnd: async (s) => {
          snaps.push(s);
        },
      },
    });
    await h.agent.prompt("my question");
    expect(snaps).toHaveLength(1);
    const s = snaps[0] as TurnSnapshot;
    expect(s.sessionId).toBe("sess-1");
    expect(s.userText).toBe("my question");
    expect(s.assistantText).toBe("final answer");
    expect(s.stopReason).toBe("end_turn");
    expect(s.messages).toHaveLength(4);
    expect(textOfMessage(s.messages[0])).toContain("<ctx/>"); // history has them; userText does not
    // A copy: mutating it does not touch the agent.
    s.messages.length = 0;
    expect(h.agent.messages).toHaveLength(4);
  });

  test("fires once per prompt, after agent_end, for every stop reason", async () => {
    const order: string[] = [];
    const reasons: string[] = [];
    const h = makeAgent([textReply("ok"), errorTurn("bad"), waitUntilAborted()], {
      hooks: {
        onTurnEnd: async (s) => {
          order.push("onTurnEnd");
          reasons.push(s.stopReason);
        },
      },
    });
    h.agent.subscribe((e: AgentEvent) => {
      if (e.type === "agent_end") order.push("agent_end");
      if (e.type === "turn_start" && h.llm.calls === 2) h.agent.abort();
    });
    await h.agent.prompt("1");
    await h.agent.prompt("2");
    await h.agent.prompt("3");
    expect(reasons).toEqual(["end_turn", "error", "cancelled"]);
    expect(order).toEqual(["agent_end", "onTurnEnd", "agent_end", "onTurnEnd", "agent_end", "onTurnEnd"]);
  });

  test("assistantText is empty when there was no assistant message", async () => {
    const snaps: TurnSnapshot[] = [];
    const h = makeAgent([errorTurn("bad")], { hooks: { onTurnEnd: async (s) => void snaps.push(s) } });
    await h.agent.prompt("x");
    expect(snaps[0]?.assistantText).toBe("");
  });

  test("an exception from onTurnEnd goes to onInternalError and the result is unchanged", async () => {
    const h = makeAgent([textReply("ok")], {
      hooks: {
        onTurnEnd: async () => {
          throw new Error("capture failed");
        },
      },
    });
    const r = await h.agent.prompt("x");
    expect(r).toEqual({ stopReason: "end_turn" });
    expect(h.errors.map((e) => (e as Error).message)).toEqual(["capture failed"]);
  });
});
