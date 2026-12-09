import { describe, expect, test } from "bun:test";
import { INTERRUPTED_TEXT, type AgentEvent } from "../../src/core";
import type { Message, ToolMessage } from "../../src/llm/types";
import { entriesOfType, makeAgent, ok, roles, textOfMessage, toolWith, type Harness } from "../support/agent-helpers";
import { hangForever, textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";

/** Every tool call in an assistant message has exactly one matching tool message right after it. */
function expectValidHistory(messages: readonly Message[]): void {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role !== "assistant") continue;
    const ids = m.content.flatMap((c) => (c.type === "tool_call" ? [c.id] : []));
    const following = messages.slice(i + 1, i + 1 + ids.length);
    expect(following.map((f) => (f.role === "tool" ? f.toolCallId : null))).toEqual(ids);
  }
}

/** Aborts the agent the first time the predicate matches an event. */
function abortOn(h: Harness, predicate: (e: AgentEvent) => boolean): void {
  let fired = false;
  h.agent.subscribe((e) => {
    if (fired || !predicate(e)) return;
    fired = true;
    h.agent.abort();
  });
}

/** A tool that waits until its signal aborts, then rejects like a well-behaved tool. */
const waitingTool = (name: string, started?: string[]) =>
  toolWith(name, (id, _p, signal, onUpdate) => {
    started?.push(id);
    onUpdate?.("running");
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new Error("tool saw abort")), { once: true });
    });
  });

describe("abort during the model stream", () => {
  test("cancels, keeps the partial text message, and the next prompt works", async () => {
    const h = makeAgent([waitUntilAborted([{ type: "text_delta", text: "par" }]), textReply("second")]);
    abortOn(h, (e) => e.type === "message_update");
    const r = await h.agent.prompt("first");
    expect(r).toEqual({ stopReason: "cancelled" });
    expect(roles(h.agent.messages)).toEqual(["user", "assistant"]);
    expect(textOfMessage(h.agent.messages[1])).toBe("par");

    const r2 = await h.agent.prompt("again");
    expect(r2.stopReason).toBe("end_turn");
    expect(roles(h.agent.messages)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(h.llm.requests[1]?.messages).toHaveLength(3);
  });

  test("works even when the adapter ignores the signal", async () => {
    const h = makeAgent([hangForever([{ type: "text_delta", text: "x" }])]);
    abortOn(h, (e) => e.type === "message_update");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
  });

  test("abort with no output at all leaves only the user message", async () => {
    const h = makeAgent([waitUntilAborted()]);
    abortOn(h, (e) => e.type === "turn_start");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(roles(h.agent.messages)).toEqual(["user"]);
    // turn_end still closes the turn
    const types = h.events.map((e) => e.type);
    expect(types).toContain("turn_end");
    expect(types[types.length - 1]).toBe("agent_end");
  });

  test("on abort only the streamed text is kept: tool calls, even completed ones, are dropped (nothing is left dangling)", async () => {
    const h = makeAgent([
      waitUntilAborted([
        { type: "text_delta", text: "let me " },
        { type: "tool_call_start", id: "done1", name: "t" },
        { type: "tool_call_delta", id: "done1", argsDelta: "{}" },
        { type: "tool_call_end", id: "done1" },
        { type: "tool_call_start", id: "half", name: "t" },
        { type: "tool_call_delta", id: "half", argsDelta: '{"a' },
      ]),
    ]);
    abortOn(h, (e) => e.type === "message_update" && e.delta.type === "tool_call_delta" && e.delta.id === "half");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(roles(h.agent.messages)).toEqual(["user", "assistant"]);
    expect(h.agent.messages[1]?.content).toEqual([{ type: "text", text: "let me " }]);
    expectValidHistory(h.agent.messages);
  });

  test("abort after only tool-call events leaves just the user message", async () => {
    const h = makeAgent([
      waitUntilAborted([
        { type: "tool_call_start", id: "done1", name: "t" },
        { type: "tool_call_delta", id: "done1", argsDelta: "{}" },
        { type: "tool_call_end", id: "done1" },
      ]),
    ]);
    abortOn(h, (e) => e.type === "message_update" && e.delta.type === "tool_call_end");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(roles(h.agent.messages)).toEqual(["user"]);
  });

  test("abort() while idle does nothing", async () => {
    const h = makeAgent([textReply("hi")]);
    h.agent.abort();
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });
});

describe("abort during a tool", () => {
  test("dangling calls are closed with the interrupted text; the next prompt works", async () => {
    const started: string[] = [];
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "a", name: "wait", args: {} },
          { id: "b", name: "wait", args: {} },
        ]),
        textReply("fresh start"),
      ],
      { tools: [waitingTool("wait", started)] },
    );
    abortOn(h, (e) => e.type === "tool_execution_update" && e.toolCallId === "a");
    const r = await h.agent.prompt("go");
    expect(r).toEqual({ stopReason: "cancelled" });
    expect(started).toEqual(["a"]); // b never started
    expect(roles(h.agent.messages)).toEqual(["user", "assistant", "tool", "tool"]);
    for (const i of [2, 3]) {
      const m = h.agent.messages[i] as ToolMessage;
      expect(m.isError).toBe(true);
      expect(m.content).toEqual([{ type: "text", text: INTERRUPTED_TEXT }]);
    }
    expectValidHistory(h.agent.messages);

    const r2 = await h.agent.prompt("continue");
    expect(r2.stopReason).toBe("end_turn");
    expect(h.llm.requests[1]?.messages).toHaveLength(5);
    expectValidHistory(h.agent.messages);
  });

  test("a tool that ignores the signal does not block the abort", async () => {
    const hang = toolWith("hang", () => new Promise(() => {}));
    const h = makeAgent([toolCallTurn([{ id: "a", name: "hang", args: {} }])], { tools: [hang] });
    abortOn(h, (e) => e.type === "tool_execution_start");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(textOfMessage(h.agent.messages[2])).toBe(INTERRUPTED_TEXT);
  });

  test("abort right when a tool call starts (before it ran): not executed, interrupted", async () => {
    const started: string[] = [];
    const h = makeAgent([toolCallTurn([{ id: "a", name: "wait", args: {} }])], { tools: [waitingTool("wait", started)] });
    abortOn(h, (e) => e.type === "tool_execution_start");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(started).toEqual([]);
    expect(textOfMessage(h.agent.messages[2])).toBe(INTERRUPTED_TEXT);
  });

  test("a finished tool keeps its real result when the abort comes right after; later calls are interrupted", async () => {
    const quick = toolWith("quick", async () => ok("finished anyway"));
    const never = toolWith("never", async () => ok("should not run"));
    const h: Harness = makeAgent(
      [
        toolCallTurn([
          { id: "a", name: "quick", args: {} },
          { id: "b", name: "never", args: {} },
        ]),
      ],
      { tools: [quick, never] },
    );
    abortOn(h, (e) => e.type === "tool_execution_end" && e.toolCallId === "a");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(textOfMessage(h.agent.messages[2])).toBe("finished anyway");
    expect(textOfMessage(h.agent.messages[3])).toBe(INTERRUPTED_TEXT);
    expectValidHistory(h.agent.messages);
  });

  test("abort while the permission gate is waiting interrupts the call", async () => {
    let ran = false;
    const tool = toolWith("t", async () => {
      ran = true;
      return ok("x");
    });
    const h = makeAgent([toolCallTurn([{ id: "a", name: "t", args: {} }])], {
      tools: [tool],
      hooks: { beforeToolCall: () => new Promise(() => {}) },
    });
    abortOn(h, (e) => e.type === "tool_execution_start");
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("cancelled");
    expect(ran).toBe(false);
    expect(textOfMessage(h.agent.messages[2])).toBe(INTERRUPTED_TEXT);
  });

  test("log records the interrupted results and a cancelled turn/end", async () => {
    const h = makeAgent([toolCallTurn([{ id: "a", name: "wait", args: {} }])], { tools: [waitingTool("wait")] });
    abortOn(h, (e) => e.type === "tool_execution_start");
    await h.agent.prompt("go");
    const results = entriesOfType(h.sink.entries, "tool/result");
    expect(results[0]).toMatchObject({ data: { toolCallId: "a", isError: true } });
    const ends = entriesOfType(h.sink.entries, "turn/end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ data: { reason: "cancelled" } });
  });
});
