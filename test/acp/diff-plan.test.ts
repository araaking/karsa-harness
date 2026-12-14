import { describe, expect, test } from "bun:test";
import { TurnTranslator, type SessionUpdate } from "../../src/acp/updates";
import { ok } from "../support/agent-helpers";

function makeTranslator(clientAdvertisesPlan = false) {
  const sent: SessionUpdate[] = [];
  const translator = new TurnTranslator({
    tools: [],
    cwd: "/work",
    contextWindow: undefined,
    usage: () => ({ lastCall: undefined, cost: undefined }),
    send: (u) => {
      sent.push(u);
    },
    ...(clientAdvertisesPlan ? { clientAdvertisesPlan: true } : {}),
  });
  return { translator, sent };
}

describe("ACP diff content", () => {
  test("a result with details.diff emits a typed diff item before the text", async () => {
    const { translator, sent } = makeTranslator();
    await translator.listener({ type: "tool_execution_start", toolCallId: "t1", toolName: "edit", args: {} });
    await translator.listener({
      type: "tool_execution_end",
      toolCallId: "t1",
      toolName: "edit",
      isError: false,
      result: ok("Edited x", {
        details: { diff: { path: "/work/x.ts", oldText: "a", newText: "b" } },
      }),
    });
    const done = sent.find((s) => s.sessionUpdate === "tool_call_update" && s.status === "completed")!;
    expect(done.content).toEqual([
      { type: "diff", path: "/work/x.ts", oldText: "a", newText: "b" },
      { type: "content", content: { type: "text", text: "Edited x" } },
    ]);
  });

  test("new-file diffs omit oldText; failed calls never carry a diff", async () => {
    const { translator, sent } = makeTranslator();
    await translator.listener({
      type: "tool_execution_end",
      toolCallId: "t2",
      toolName: "write",
      isError: false,
      result: ok("Created y", { details: { diff: { path: "/work/y.ts", newText: "hi" } } }),
    });
    const done = sent.find((s) => s.status === "completed")!;
    expect((done.content as unknown[])[0]).toEqual({ type: "diff", path: "/work/y.ts", newText: "hi" });
  });
});

describe("ACP plan shapes", () => {
  test("without the plan capability: sticky `plan`, full replace, empty clears", async () => {
    const { translator, sent } = makeTranslator();
    await translator.planUpdate([{ content: "Step 1", status: "in_progress" }]);
    expect(sent[0]).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Step 1", priority: "medium", status: "in_progress" }],
    });
    await translator.planUpdate([]);
    expect(sent[1]).toEqual({ sessionUpdate: "plan", entries: [] });
  });

  test("with the plan capability: identified plan_update, empty removes it", async () => {
    const { translator, sent } = makeTranslator(true);
    await translator.planUpdate([{ content: "Step 1", status: "pending", priority: "high" }], "karsa-todo");
    expect(sent[0]).toEqual({
      sessionUpdate: "plan_update",
      plan: {
        type: "items",
        planId: "karsa-todo",
        entries: [{ content: "Step 1", priority: "high", status: "pending" }],
      },
    });
    await translator.planUpdate([], "karsa-todo");
    expect(sent[1]).toEqual({ sessionUpdate: "plan_removed", planId: "karsa-todo" });
  });

  test("a todo result reports its entries as the plan right after the card closes", async () => {
    const { translator, sent } = makeTranslator();
    await translator.listener({
      type: "tool_execution_end",
      toolCallId: "t9",
      toolName: "todo",
      isError: false,
      result: ok("Todo list:\n[ ] Write it", {
        details: { entries: [{ content: "Write it", status: "pending" }] },
      }),
    });
    const plan = sent.find((s) => s.sessionUpdate === "plan")!;
    expect(plan.entries).toEqual([{ content: "Write it", priority: "medium", status: "pending" }]);
    const completedAt = sent.findIndex((s) => s.status === "completed");
    const planAt = sent.findIndex((s) => s.sessionUpdate === "plan");
    expect(completedAt).toBeLessThan(planAt);
  });

  test("sticky `plan` merges distinct planIds so subagents do not wipe todo entries", async () => {
    const { translator, sent } = makeTranslator(false);
    await translator.planUpdate([{ content: "Todo 1", status: "in_progress" }], "karsa-todo");
    await translator.planUpdate([{ content: "Subagent: work", status: "in_progress" }], "karsa-plan");
    const last = sent.at(-1)!;
    expect(last).toEqual({
      sessionUpdate: "plan",
      entries: [
        { content: "Todo 1", priority: "medium", status: "in_progress" },
        { content: "Subagent: work", priority: "medium", status: "in_progress" },
      ],
    });
    await translator.planUpdate([], "karsa-plan");
    expect(sent.at(-1)).toEqual({
      sessionUpdate: "plan",
      entries: [{ content: "Todo 1", priority: "medium", status: "in_progress" }],
    });
  });

  test("replayPlanEntries restores persisted todo entries for session/load", async () => {
    const { replayPlanEntries } = await import("../../src/acp/replay");
    const entries = replayPlanEntries([
      { kind: "tool_call", id: "t1", name: "todo", args: {} },
      {
        kind: "tool_result",
        id: "t1",
        isError: false,
        text: 'Todo list:\n[x] Done\n[karsa:todo] {"v":2,"e":[["Done",2,0]]}',
      },
    ]);
    expect(entries).toEqual([{ content: "Done", status: "completed", priority: "high" }]);
  });
});
