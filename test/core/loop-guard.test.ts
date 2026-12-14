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
    const secondLast = llm.requests[1]!.messages[llm.requests[1]!.messages.length - 1]!;
    expect(textOfMessage(secondLast)).toContain("[karsa status: turn 2/50");
    expect(textOfMessage(secondLast)).toContain("context 1% used (10/1000 tokens)");
    // The stored history (and therefore the log/replay) never sees the line.
    const history = agent.messages.map((m) => textOfMessage(m)).join("\n");
    expect(history).not.toContain("[karsa status:");
  });
});
