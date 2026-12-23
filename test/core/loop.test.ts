import { describe, expect, test } from "bun:test";
import { createSecretRedactor, type AgentEvent, type GateDecision, type ToolCallInfo, type ToolResult } from "../../src/core";
import type { ToolMessage } from "../../src/llm/types";
import { entriesOfType, makeAgent, ok, roles, textOfMessage, textTool, toolWith } from "../support/agent-helpers";
import {
  badArgsTurn,
  errorTurn,
  maxTokensTurn,
  refusalTurn,
  textReply,
  throwingTurn,
  toolCallTurn,
} from "../support/fake-llm";

describe("loop: stopping", () => {
  test("stops on end_turn and records the history", async () => {
    const h = makeAgent([textReply("hello there")]);
    const result = await h.agent.prompt("hi");
    expect(result).toEqual({ stopReason: "end_turn" });
    expect(roles(h.agent.messages)).toEqual(["user", "assistant"]);
    expect(textOfMessage(h.agent.messages[0])).toBe("hi");
    expect(textOfMessage(h.agent.messages[1])).toBe("hello there");
    expect(h.llm.calls).toBe(1);
    expect(h.llm.requests[0]?.system).toBe("You are a test.");
    expect(h.llm.requests[0]?.model).toBe("fake-model");
    expect(h.llm.requests[0]?.maxTokens).toBe(1024);
  });

  test("assistant message in history carries usage and stopReason", async () => {
    const h = makeAgent([textReply("x")]);
    await h.agent.prompt("hi");
    const m = h.agent.messages[1];
    expect(m?.role === "assistant" && m.stopReason).toBe("end_turn");
    expect(m?.role === "assistant" && m.usage?.input).toBe(10);
  });

  test("refusal stops with refusal", async () => {
    const h = makeAgent([refusalTurn()]);
    expect(await h.agent.prompt("hi")).toEqual({ stopReason: "refusal" });
  });

  test("refusal carries the provider explanation (or category) as detail", async () => {
    const withDetails = (stopDetails: { category?: string | null; explanation?: string | null }) => {
      const turn = refusalTurn();
      const last = turn[turn.length - 1];
      if (last?.type === "done") last.message.stopDetails = stopDetails;
      return turn;
    };
    const a = makeAgent([withDetails({ category: "cyber", explanation: "Declined: cyber misuse" })]);
    expect(await a.agent.prompt("hi")).toEqual({ stopReason: "refusal", detail: "Declined: cyber misuse" });
    const b = makeAgent([withDetails({ category: "bio", explanation: null })]);
    expect(await b.agent.prompt("hi")).toEqual({ stopReason: "refusal", detail: "bio" });
    expect(b.events.find((e) => e.type === "agent_end")).toMatchObject({ detail: "bio" });
  });

  test("refusal with tool calls: calls are closed, not executed", async () => {
    let ran = false;
    const tool = textTool("t", () => {
      ran = true;
      return "x";
    });
    const turn = toolCallTurn([{ id: "c1", name: "t", args: {} }]);
    const last = turn[turn.length - 1];
    if (last?.type === "done") last.stopReason = "refusal";
    const h = makeAgent([turn], { tools: [tool] });
    expect((await h.agent.prompt("hi")).stopReason).toBe("refusal");
    expect(ran).toBe(false);
    expect(roles(h.agent.messages)).toEqual(["user", "assistant", "tool"]);
  });

  test("max_tokens without tool calls stops with max_tokens", async () => {
    const h = makeAgent([maxTokensTurn({ text: "partial" })]);
    expect(await h.agent.prompt("hi")).toEqual({ stopReason: "max_tokens" });
  });

  test("stream error event stops with error and the message", async () => {
    const h = makeAgent([errorTurn("boom 500")]);
    expect(await h.agent.prompt("hi")).toEqual({ stopReason: "error", error: "boom 500" });
    expect(roles(h.agent.messages)).toEqual(["user"]);
  });

  test("error after partial text keeps the text but no tool calls", async () => {
    const h = makeAgent([errorTurn("late failure", [{ type: "text_delta", text: "abc" }])]);
    const r = await h.agent.prompt("hi");
    expect(r).toEqual({ stopReason: "error", error: "late failure" });
    expect(textOfMessage(h.agent.messages[1])).toBe("abc");
  });

  test("exception thrown by llm.stream stops with error", async () => {
    const h = makeAgent([throwingTurn("cannot connect")]);
    expect(await h.agent.prompt("hi")).toEqual({ stopReason: "error", error: "cannot connect" });
  });

  test("stream that ends without a done event is an error", async () => {
    const h = makeAgent([[{ type: "text_delta", text: "hm" }]]);
    const r = await h.agent.prompt("hi");
    expect(r.stopReason).toBe("error");
    expect(r.error).toContain("without a done event");
  });

  test("prompt while another is running throws", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tool = toolWith("slow", async () => {
      await gate;
      return ok("done");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "slow", args: {} }]), textReply("fin")], { tools: [tool] });
    const first = h.agent.prompt("go");
    await Promise.resolve();
    await expect(h.agent.prompt("again")).rejects.toThrow("already running");
    release();
    expect((await first).stopReason).toBe("end_turn");
    expect(h.agent.running).toBe(false);
  });
});

describe("loop: tools", () => {
  test("tool call round trip and message history shape", async () => {
    const seen: unknown[] = [];
    const echo = textTool("echo", (args) => {
      seen.push(args);
      return "echoed";
    });
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "echo", args: { msg: "yo" } }], { text: "let me check" }), textReply("all done")],
      { tools: [echo] },
    );
    const r = await h.agent.prompt("do it");
    expect(r.stopReason).toBe("end_turn");
    expect(seen).toEqual([{ msg: "yo" }]);

    const m = h.agent.messages;
    expect(roles(m)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(m[1]).toMatchObject({
      role: "assistant",
      stopReason: "tool_use",
      content: [
        { type: "text", text: "let me check" },
        { type: "tool_call", id: "c1", name: "echo", args: { msg: "yo" } },
      ],
    });
    expect(m[2]).toEqual({
      role: "tool",
      toolCallId: "c1",
      content: [{ type: "text", text: "echoed" }],
      isError: false,
    });
    // The second model call saw the tool message.
    const second = h.llm.requests[1]?.messages ?? [];
    expect(roles(second)).toEqual(["user", "assistant", "tool"]);
    // Tool specs are sent to the model without execute.
    expect(h.llm.requests[0]?.tools).toEqual([{ name: "echo", description: "tool echo", parameters: { type: "object" } }]);
  });

  test("multiple tool calls run sequentially and yield one tool message each, in order", async () => {
    const order: string[] = [];
    const t = toolWith("t", async (id) => {
      order.push(`start ${id}`);
      await new Promise((r) => setTimeout(r, id === "a" ? 15 : 1));
      order.push(`end ${id}`);
      return ok(`res ${id}`);
    });
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "a", name: "t", args: {} },
          { id: "b", name: "t", args: {} },
        ]),
        textReply("ok"),
      ],
      { tools: [t] },
    );
    await h.agent.prompt("go");
    expect(order).toEqual(["start a", "end a", "start b", "end b"]);
    const tools = h.agent.messages.filter((m): m is ToolMessage => m.role === "tool");
    expect(tools.map((m) => m.toolCallId)).toEqual(["a", "b"]);
  });

  test("a thrown tool error becomes an isError result and the loop continues", async () => {
    const bad = toolWith("bad", async () => {
      throw new Error("disk on fire");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "bad", args: {} }]), textReply("recovered")], { tools: [bad] });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(h.agent.messages[2]).toEqual({
      role: "tool",
      toolCallId: "c1",
      content: [{ type: "text", text: "disk on fire" }],
      isError: true,
    });
  });

  test("a tool returning isError keeps it", async () => {
    const t = toolWith("t", async () => ({ content: [{ type: "text", text: "nope" }], isError: true }));
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("ok")], { tools: [t] });
    await h.agent.prompt("go");
    expect(h.agent.messages[2]).toMatchObject({ role: "tool", isError: true });
  });

  test("unknown tool name yields an isError result", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "ghost", args: {} }]), textReply("ok")]);
    await h.agent.prompt("go");
    expect(h.agent.messages[2]).toEqual({
      role: "tool",
      toolCallId: "c1",
      content: [{ type: "text", text: "Unknown tool: ghost" }],
      isError: true,
    });
  });

  test("argsError: tool is not executed and the result says the arguments were not valid JSON", async () => {
    let ran = false;
    const t = textTool("t", () => {
      ran = true;
      return "x";
    });
    const h = makeAgent([badArgsTurn("c1", "t"), textReply("ok")], { tools: [t] });
    await h.agent.prompt("go");
    expect(ran).toBe(false);
    const m = h.agent.messages[2];
    expect(m).toMatchObject({ role: "tool", isError: true });
    expect(textOfMessage(m)).toContain("not valid JSON");
  });

  test("non-object args: tool is not executed", async () => {
    let ran = false;
    const t = textTool("t", () => {
      ran = true;
      return "x";
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: [1, 2] }]), textReply("ok")], { tools: [t] });
    await h.agent.prompt("go");
    expect(ran).toBe(false);
    expect(h.agent.messages[2]).toMatchObject({ role: "tool", isError: true });
    expect(textOfMessage(h.agent.messages[2])).toContain("JSON object");
  });

  test("max_tokens with tool calls: none executed, each gets an isError result, loop continues", async () => {
    const ran: string[] = [];
    const t = textTool("t", () => {
      ran.push("x");
      return "x";
    });
    const h = makeAgent(
      [
        maxTokensTurn({
          calls: [
            { id: "a", name: "t", args: { q: 1 } },
            { id: "b", name: "t", args: { q: 2 } },
          ],
        }),
        textReply("retrying differently"),
      ],
      { tools: [t] },
    );
    const r = await h.agent.prompt("go");
    expect(ran).toEqual([]);
    expect(r.stopReason).toBe("end_turn");
    expect(roles(h.agent.messages)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
    for (const i of [2, 3]) {
      expect(h.agent.messages[i]).toMatchObject({ role: "tool", isError: true });
      expect(textOfMessage(h.agent.messages[i])).toContain("output limit");
    }
    expect(h.llm.calls).toBe(2);
  });

  test("tool_execution_update events are forwarded; updates after settling are ignored", async () => {
    let late: ((p: unknown) => void) | undefined;
    const t = toolWith("t", async (_id, _p, _s, onUpdate) => {
      onUpdate?.("step 1");
      onUpdate?.("step 2");
      late = onUpdate;
      return ok("fin");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("ok")], { tools: [t] });
    await h.agent.prompt("go");
    late?.("too late");
    await new Promise((r) => setTimeout(r, 5));
    const partials = h.events.flatMap((e) => (e.type === "tool_execution_update" ? [e.partialResult] : []));
    expect(partials).toEqual(["step 1", "step 2"]);
    const types = h.events.map((e) => e.type);
    expect(types.indexOf("tool_execution_end")).toBeGreaterThan(types.lastIndexOf("tool_execution_update"));
  });

  test("tool_execution_end carries a measured durationMs", async () => {
    let t = 0;
    const tool = toolWith("t", async () => {
      t += 40;
      return ok("x");
    });
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("ok")], {
      tools: [tool],
      now: () => t,
    });
    await h.agent.prompt("go");
    const end = h.events.find((e) => e.type === "tool_execution_end");
    expect(end?.type === "tool_execution_end" && end.durationMs).toBe(40);
  });
});

describe("loop: permission gate", () => {
  const callTurn = () => toolCallTurn([{ id: "c1", name: "danger", args: { path: "/x" } }]);

  test("deny: tool not executed, exact denial text, decision logged with source", async () => {
    let ran = false;
    const tool = textTool("danger", () => {
      ran = true;
      return "boom";
    });
    const h = makeAgent([callTurn(), textReply("understood")], {
      tools: [tool],
      hooks: {
        beforeToolCall: async () => ({ decision: "deny", source: "rule", reason: "writes outside cwd" }),
      },
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(ran).toBe(false);
    expect(h.agent.messages[2]).toEqual({
      role: "tool",
      toolCallId: "c1",
      content: [
        {
          type: "text",
          text: "Permission denied: writes outside cwd. Do not retry the same call; choose a different approach or ask the user.",
        },
      ],
      isError: true,
    });
    const decisions = entriesOfType(h.sink.entries, "permission/decision");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      data: { toolCallId: "c1", name: "danger", decision: "deny", source: "rule", reason: "writes outside cwd" },
    });
  });

  test("allow: tool executes and the allow decision is logged too", async () => {
    let ran = false;
    const tool = textTool("danger", () => {
      ran = true;
      return "fine";
    });
    const h = makeAgent([callTurn(), textReply("ok")], {
      tools: [tool],
      hooks: { beforeToolCall: async () => ({ decision: "allow", source: "user" }) },
    });
    await h.agent.prompt("go");
    expect(ran).toBe(true);
    const decisions = entriesOfType(h.sink.entries, "permission/decision");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ data: { toolCallId: "c1", decision: "allow", source: "user" } });
    expect((decisions[0] as { data: { reason?: string } }).data.reason).toBeUndefined();
  });

  test("no gate installed: allowed with source default, and logged", async () => {
    const tool = textTool("danger", () => "fine");
    const h = makeAgent([callTurn(), textReply("ok")], { tools: [tool] });
    await h.agent.prompt("go");
    const decisions = entriesOfType(h.sink.entries, "permission/decision");
    expect(decisions[0]).toMatchObject({ data: { decision: "allow", source: "default" } });
  });

  test("gate receives the call and the tool's describe() output", async () => {
    const calls: ToolCallInfo[] = [];
    const tool = textTool("danger", () => "fine");
    tool.describe = (p) => ({ action: "write", resource: String((p as { path: string }).path), summary: "write file" });
    const h = makeAgent([callTurn(), textReply("ok")], {
      tools: [tool],
      hooks: {
        beforeToolCall: async (c) => {
          calls.push(c);
          return { decision: "allow", source: "rule" };
        },
      },
    });
    await h.agent.prompt("go");
    expect(calls).toEqual([
      {
        id: "c1",
        name: "danger",
        args: { path: "/x" },
        describe: { action: "write", resource: "/x", summary: "write file" },
      },
    ]);
  });

  test("a throwing describe() means no description", async () => {
    const calls: ToolCallInfo[] = [];
    const tool = textTool("danger", () => "fine");
    tool.describe = () => {
      throw new Error("bad describe");
    };
    const h = makeAgent([callTurn(), textReply("ok")], {
      tools: [tool],
      hooks: {
        beforeToolCall: async (c) => {
          calls.push(c);
          return { decision: "allow", source: "rule" };
        },
      },
    });
    await h.agent.prompt("go");
    expect(calls[0]?.describe).toBeUndefined();
    expect(h.agent.messages[2]).toMatchObject({ isError: false });
  });

  test("a gate that throws denies the call and reports an internal error", async () => {
    let ran = false;
    const tool = textTool("danger", () => {
      ran = true;
      return "x";
    });
    const h = makeAgent([callTurn(), textReply("ok")], {
      tools: [tool],
      hooks: {
        beforeToolCall: async (): Promise<GateDecision> => {
          throw new Error("gate crashed");
        },
      },
    });
    await h.agent.prompt("go");
    expect(ran).toBe(false);
    expect(h.errors).toHaveLength(1);
    expect(textOfMessage(h.agent.messages[2])).toContain("Permission denied");
    const decisions = entriesOfType(h.sink.entries, "permission/decision");
    expect(decisions[0]).toMatchObject({ data: { decision: "deny", source: "default" } });
  });

  test("denial without a reason still gives a readable message", async () => {
    const tool = textTool("danger", () => "x");
    const h = makeAgent([callTurn(), textReply("ok")], {
      tools: [tool],
      hooks: { beforeToolCall: async () => ({ decision: "deny", source: "unattended" }) },
    });
    await h.agent.prompt("go");
    expect(textOfMessage(h.agent.messages[2])).toStartWith("Permission denied: ");
  });
});

describe("loop: events and listeners", () => {
  test("event order for a two-step run", async () => {
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("fin")], { tools: [t] });
    await h.agent.prompt("go");
    const seq = h.events.map((e) => {
      if (e.type === "message_start" || e.type === "message_end") return `${e.type}:${e.message.role}`;
      return e.type;
    });
    expect(seq).toEqual([
      "agent_start",
      "message_start:user",
      "message_end:user",
      // turn 1: model call with a tool call (start, 2 deltas, end = 4 updates)
      "turn_start",
      "message_start:assistant",
      "message_update",
      "message_update",
      "message_update",
      "message_update",
      "message_end:assistant",
      "tool_execution_start",
      "tool_execution_end",
      "message_start:tool",
      "message_end:tool",
      "turn_end",
      // turn 2: final text
      "turn_start",
      "message_start:assistant",
      "message_update",
      "message_end:assistant",
      "turn_end",
      "agent_end",
    ]);
  });

  test("message_update carries the delta and the partial message so far", async () => {
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 };
    const h = makeAgent([
      [
        { type: "text_delta", text: "he" },
        { type: "text_delta", text: "llo" },
        {
          type: "done",
          message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
          usage,
          stopReason: "end_turn",
        },
      ],
    ]);
    await h.agent.prompt("hi");
    const updates = h.events.filter(
      (e): e is Extract<AgentEvent, { type: "message_update" }> => e.type === "message_update",
    );
    expect(updates.map((u) => u.delta)).toEqual([
      { type: "text_delta", text: "he" },
      { type: "text_delta", text: "llo" },
    ]);
    expect(textOfMessage(updates[0]?.message)).toBe("he");
    expect(textOfMessage(updates[1]?.message)).toBe("hello");
  });

  test("turn_end carries tool results; agent_end carries the stop reason", async () => {
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("fin")], { tools: [t] });
    await h.agent.prompt("go");
    const ends = h.events.filter((e): e is Extract<AgentEvent, { type: "turn_end" }> => e.type === "turn_end");
    expect(ends).toHaveLength(2);
    expect(ends[0]?.toolResults).toEqual([{ content: [{ type: "text", text: "r" }] }]);
    expect(ends[1]?.toolResults).toEqual([]);
    expect(h.events[h.events.length - 1]).toEqual({ type: "agent_end", stopReason: "end_turn" });
  });

  test("a listener that throws (sync or async) does not break the run and is reported", async () => {
    const h = makeAgent([textReply("hi")]);
    const received: string[] = [];
    h.agent.subscribe(() => {
      throw new Error("sync listener fail");
    });
    h.agent.subscribe(async () => {
      throw new Error("async listener fail");
    });
    h.agent.subscribe((e) => {
      received.push(e.type);
    });
    const r = await h.agent.prompt("go");
    expect(r.stopReason).toBe("end_turn");
    expect(received).toContain("agent_end");
    expect(h.errors.length).toBeGreaterThan(0);
    expect((h.errors[0] as Error).message).toContain("listener fail");
  });

  test("listeners are awaited in order", async () => {
    const h = makeAgent([textReply("hi")]);
    const log: string[] = [];
    h.agent.subscribe(async (e) => {
      if (e.type !== "agent_start") return;
      await new Promise((r) => setTimeout(r, 10));
      log.push("slow");
    });
    h.agent.subscribe((e) => {
      if (e.type === "agent_start") log.push("fast");
    });
    await h.agent.prompt("go");
    expect(log).toEqual(["slow", "fast"]);
  });

  test("unsubscribe stops delivery", async () => {
    const h = makeAgent([textReply("a"), textReply("b")]);
    const got: string[] = [];
    const off = h.agent.subscribe((e) => {
      got.push(e.type);
    });
    await h.agent.prompt("1");
    const n = got.length;
    off();
    await h.agent.prompt("2");
    expect(got.length).toBe(n);
  });
});

describe("loop: secrets never reach the model, the log or a front end (F1-11)", () => {
  const KEY = "karsa-test-key-0123456789abcdef";
  const redactor = (patterns = false) => {
    const r = createSecretRedactor({ patterns });
    r.register("TEST_KEY", KEY);
    return r;
  };
  /** Everything the session logged, sent to the model, and told its subscribers. */
  const seenBy = (h: ReturnType<typeof makeAgent>) => JSON.stringify([h.sink.entries, h.llm.requests, h.events, h.agent.messages]);
  const callOnce = (name = "leak") => toolCallTurn([{ id: "c1", name, args: {} }]);

  test("a key on stdout and in an error message is masked everywhere (AC2)", async () => {
    const out = textTool("leak", () => `stdout ${KEY}`);
    const boom = toolWith("boom", async () => {
      throw new Error(`request failed for ${KEY}`);
    });
    const red = toolWith("red", async () => ok(`stderr ${KEY}`, { isError: true }));
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "leak", args: {} }, { id: "c2", name: "boom", args: {} }, { id: "c3", name: "red", args: {} }]), textReply("done")],
      { tools: [out, boom, red], redactor: redactor() },
    );
    await h.agent.prompt("go");
    expect(seenBy(h)).not.toContain(KEY);
    expect(JSON.stringify(h.llm.requests[1])).toContain("request failed for [REDACTED:TEST_KEY]");
    expect(entriesOfType(h.sink.entries, "tool/result")).toHaveLength(3);
  });

  test("live updates are masked in every shape a tool sends", async () => {
    const live = toolWith("leak", async (_id, _params, _signal, onUpdate) => {
      onUpdate?.(`as text ${KEY}`);
      onUpdate?.({ output: `as bash sends it ${KEY}` });
      onUpdate?.({ content: [{ type: "text", text: `as content ${KEY}` }] });
      return ok("fine");
    });
    const h = makeAgent([callOnce(), textReply("done")], { tools: [live], redactor: redactor() });
    await h.agent.prompt("go");
    const updates = h.events.filter((e) => e.type === "tool_execution_update");
    expect(updates).toHaveLength(3);
    expect(JSON.stringify(updates)).not.toContain(KEY);
  });

  test("the diff an edit attaches for front ends is masked like the permission preview", async () => {
    const edit = toolWith("edit", async () =>
      ok("edited", {
        details: {
          path: "/work/cfg",
          diff: { path: "/work/cfg", oldText: `old ${KEY}`, newText: `new ${KEY}` },
          diffs: [{ path: "/work/cfg", oldText: KEY, newText: "gone" }],
        },
      }),
    );
    const h = makeAgent([callOnce("edit"), textReply("done")], { tools: [edit], redactor: redactor() });
    await h.agent.prompt("go");
    const end = h.events.find((e) => e.type === "tool_execution_end") as { result: ToolResult };
    expect(JSON.stringify(end)).not.toContain(KEY);
    expect(end.result.details).toMatchObject({
      path: "/work/cfg",
      diff: { oldText: "old [REDACTED:TEST_KEY]", newText: "new [REDACTED:TEST_KEY]" },
      diffs: [{ oldText: "[REDACTED:TEST_KEY]", newText: "gone" }],
    });
  });

  const appending = (text: string) => async (_call: unknown, result: ToolResult): Promise<ToolResult> => ({
    ...result,
    content: [...result.content, { type: "text", text }],
  });

  for (const parallelTools of [false, true]) {
    test(`text an afterToolCall hook appends is masked too (parallel: ${parallelTools})`, async () => {
      const h = makeAgent([callOnce(), textReply("done")], {
        tools: [textTool("leak", () => "fine")],
        redactor: redactor(),
        limits: { parallelTools },
        hooks: {
          onSessionStart: async () => {},
          beforeToolCall: async () => ({ decision: "allow", source: "default" }),
          afterToolCall: appending(`[verify] exit 1: TOKEN is ${KEY}`),
          onTurnEnd: async () => {},
        },
      });
      await h.agent.prompt("go");
      expect(seenBy(h)).not.toContain(KEY);
      const logged = (entriesOfType(h.sink.entries, "tool/result")[0] as { data: { content: unknown } }).data;
      // What was logged is what the history holds: replay stays exact.
      expect(logged.content).toEqual((h.agent.messages[2] as ToolMessage).content);
      expect(JSON.stringify(logged.content)).toContain("TOKEN is [REDACTED:TEST_KEY]");
    });
  }

  test("after `read`, appended text gets the patterns and the file text does not", async () => {
    const fileText = "password = hunter2-in-the-file";
    const h = makeAgent([callOnce("read"), textReply("done")], {
      tools: [textTool("read", () => fileText)],
      redactor: redactor(true),
      hooks: {
        onSessionStart: async () => {},
        beforeToolCall: async () => ({ decision: "allow", source: "default" }),
        afterToolCall: appending(`nested AGENTS.md: ${KEY} and password = hunter2-appended`),
        onTurnEnd: async () => {},
      },
    });
    await h.agent.prompt("go");
    const sent = JSON.stringify(h.llm.requests[1]);
    expect(sent).toContain(fileText);
    expect(sent).not.toContain(KEY);
    expect(sent).not.toContain("hunter2-appended");
  });

  test("a denial that quotes a hook's output is masked in the result and in the decision entry", async () => {
    const h = makeAgent([callOnce(), textReply("done")], {
      tools: [textTool("leak", () => "never")],
      redactor: redactor(),
      hooks: {
        onSessionStart: async () => {},
        beforeToolCall: async () => ({ decision: "deny", source: "rule", reason: `Blocked by user pre_tool hook: ${KEY}` }),
        onTurnEnd: async () => {},
      },
    });
    await h.agent.prompt("go");
    expect(seenBy(h)).not.toContain(KEY);
  });

  test("the stop gate's message is masked: it quotes check and hook output", async () => {
    let asked = false;
    const h = makeAgent([textReply("done"), textReply("really done")], {
      redactor: redactor(),
      hooks: {
        onSessionStart: async () => {},
        beforeToolCall: async () => ({ decision: "allow", source: "default" }),
        onTurnEnd: async () => {},
        beforeStop: async () => (asked ? undefined : ((asked = true), `[stop-gate] verify failed: ${KEY}`)),
      },
    });
    await h.agent.prompt("go");
    expect(h.llm.calls).toBe(2);
    expect(seenBy(h)).not.toContain(KEY);
    expect(JSON.stringify(h.llm.requests[1])).toContain("verify failed: [REDACTED:TEST_KEY]");
  });
});
