// session/update -> Karsa agent events (pure translator).

import { describe, expect, test } from "bun:test";
import { AcpUpdateTranslator, type AcpUpdateHandlers } from "../../src/acp";
import { INTERRUPTED_TEXT, type AgentEvent, type Message } from "../../src/core";

const chunk = (text: string, messageId?: string, kind = "agent_message_chunk") => ({
  sessionUpdate: kind,
  ...(messageId !== undefined ? { messageId } : {}),
  content: { type: "text", text },
});
const call = (toolCallId: string, extra: Record<string, unknown> = {}) => ({
  sessionUpdate: "tool_call",
  toolCallId,
  title: toolCallId,
  status: "pending",
  ...extra,
});
const upd = (toolCallId: string, extra: Record<string, unknown>) => ({ sessionUpdate: "tool_call_update", toolCallId, ...extra });
const text = (t: string) => [{ type: "content", content: { type: "text", text: t } }];

function run(updates: unknown[], stopReason: "end_turn" | "cancelled" | "max_tokens" | "refusal" = "end_turn", handlers?: AcpUpdateHandlers) {
  const translator = new AcpUpdateTranslator(handlers);
  const events: AgentEvent[] = [...translator.start([{ type: "text", text: "hi" }])];
  for (const update of updates) events.push(...translator.apply(update));
  events.push(...translator.end({ stopReason }));
  return { translator, events };
}

const compact = (events: AgentEvent[]): string[] =>
  events.map((e) => {
    switch (e.type) {
      case "message_start":
      case "message_end":
        return `${e.type}:${e.message.role}`;
      case "message_update":
        return `message_update:${e.delta.type}`;
      case "tool_execution_start":
      case "tool_execution_update":
      case "tool_execution_end":
        return `${e.type}:${e.toolCallId}`;
      default:
        return e.type;
    }
  });

/** The history a consumer builds from `message_end`. */
const history = (events: AgentEvent[]): Message[] => events.flatMap((e) => (e.type === "message_end" ? [e.message] : []));
const ends = (events: AgentEvent[]) => events.flatMap((e) => (e.type === "tool_execution_end" ? [e] : []));

describe("acp translator: text", () => {
  test("one message: turn, deltas, end", () => {
    const { events } = run([chunk("Hel", "m1"), chunk("think", "m1", "agent_thought_chunk"), chunk("lo", "m1")]);
    expect(compact(events)).toEqual([
      "agent_start",
      "message_start:user",
      "message_end:user",
      "turn_start",
      "message_start:assistant",
      "message_update:text_delta",
      "message_update:thinking_delta",
      "message_update:text_delta",
      "message_end:assistant",
      "turn_end",
      "agent_end",
    ]);
    expect(history(events)[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Hel" },
        { type: "thinking", text: "think" },
        { type: "text", text: "lo" },
      ],
      stopReason: "end_turn",
    });
    const last = events.flatMap((e) => (e.type === "message_update" ? [e.message] : [])).at(-1)!;
    expect(last.role === "assistant" && last.content.length).toBe(3);
  });

  test("a new messageId closes the message and starts a turn; a missing one does not", () => {
    const { events } = run([chunk("a", "m1"), chunk("b"), chunk("c", "m1"), chunk("d", "m2")]);
    expect(history(events).slice(1).map((m) => m.content)).toEqual([
      [{ type: "text", text: "abc" }],
      [{ type: "text", text: "d" }],
    ]);
    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(2);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(2);
  });

  test("stop reasons reach the last message", () => {
    for (const stop of ["max_tokens", "refusal"] as const) {
      const { events } = run([chunk("a")], stop);
      expect(history(events)[1]).toMatchObject({ stopReason: stop });
      expect(events.at(-1)).toEqual({ type: "agent_end", stopReason: stop });
    }
    expect(history(run([chunk("a")], "cancelled").events)[1]).not.toHaveProperty("stopReason");
  });

  test("content that is not text is marked, not dropped", () => {
    const { events } = run([{ sessionUpdate: "agent_message_chunk", content: { type: "resource_link", name: "n", uri: "file:///n" } }]);
    expect(history(events)[1]!.content).toEqual([{ type: "text", text: "[resource_link n file:///n]" }]);
  });

  test("a prompt with no answer has no turn", () => {
    expect(compact(run([]).events)).toEqual(["agent_start", "message_start:user", "message_end:user", "agent_end"]);
  });
});

describe("acp translator: tool calls", () => {
  test("announce, progress, finish, then a new turn", () => {
    const { events } = run([
      chunk("I will edit.", "m1"),
      call("t1", { name: "Edit", kind: "edit", rawInput: { file_path: "/a" } }),
      upd("t1", { status: "in_progress" }),
      upd("t1", {
        status: "completed",
        content: [...text("updated"), { type: "diff", path: "/a", oldText: "x", newText: "y" }],
      }),
      chunk("Done."),
    ]);
    expect(compact(events)).toEqual([
      "agent_start",
      "message_start:user",
      "message_end:user",
      "turn_start",
      "message_start:assistant",
      "message_update:text_delta",
      "message_update:tool_call_start",
      "message_update:tool_call_end",
      "tool_execution_start:t1",
      "tool_execution_update:t1",
      "tool_execution_end:t1",
      "message_end:assistant",
      "message_start:tool",
      "message_end:tool",
      "turn_end",
      "turn_start",
      "message_start:assistant",
      "message_update:text_delta",
      "message_end:assistant",
      "turn_end",
      "agent_end",
    ]);
    expect(events.find((e) => e.type === "tool_execution_start")).toEqual({
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "Edit",
      args: { file_path: "/a" },
    });
    expect(ends(events)[0]).toMatchObject({
      toolName: "Edit",
      isError: false,
      result: { content: [{ type: "text", text: "updated" }], details: { diffs: [{ path: "/a", oldText: "x", newText: "y" }] } },
    });
    expect(history(events).slice(1, 3)).toEqual([
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will edit." },
          { type: "tool_call", id: "t1", name: "Edit", args: { file_path: "/a" } },
        ],
        stopReason: "tool_use",
      },
      { role: "tool", toolCallId: "t1", content: [{ type: "text", text: "updated" }], isError: false },
    ]);
    const turnEnd = events.find((e) => e.type === "turn_end");
    expect(turnEnd?.type === "turn_end" && turnEnd.toolResults).toHaveLength(1);
  });

  test("parallel calls stay in one turn and keep their order", () => {
    const { events } = run([
      call("a"),
      call("b"),
      upd("b", { status: "completed", content: text("B") }),
      upd("a", { status: "completed", content: text("A") }),
      call("c"),
      upd("c", { status: "completed" }),
    ]);
    expect(history(events).slice(1).map((m) => (m.role === "tool" ? `tool:${m.toolCallId}` : m.role))).toEqual([
      "assistant",
      "tool:a",
      "tool:b",
      "assistant",
      "tool:c",
    ]);
  });

  test("a message that changes while a call is open stays in the same turn, so the history stays valid", () => {
    const { events } = run([chunk("a", "m1"), call("t"), chunk("b", "m2"), upd("t", { status: "completed" })]);
    expect(history(events).map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });

  test("the name: name, else the agent's Claude tool name, else the kind", () => {
    const { events } = run([
      call("a", { name: "read_file", kind: "read" }),
      call("b", { kind: "execute", _meta: { claudeCode: { toolName: "Bash" } } }),
      call("c", { kind: "fetch" }),
      call("d"),
    ]);
    const names = events.flatMap((e) => (e.type === "tool_execution_start" ? [e.toolName] : []));
    expect(names).toEqual(["read_file", "Bash", "fetch", "other"]);
  });

  test("a failed call is an error without diffs", () => {
    const { events } = run([
      call("t", { content: [{ type: "diff", path: "/a", newText: "y" }] }),
      upd("t", { status: "failed", content: text("no such file") }),
    ]);
    expect(ends(events)[0]).toMatchObject({ isError: true, result: { isError: true, content: [{ type: "text", text: "no such file" }] } });
    expect(ends(events)[0]!.result.details).toBeUndefined();
  });

  test("a diff sent with the call survives a final update that only carries text", () => {
    const { events } = run([
      call("t", { content: [{ type: "diff", path: "/a", oldText: null, newText: "new file" }] }),
      upd("t", { status: "completed", content: text("ok") }),
    ]);
    expect(ends(events)[0]!.result.details).toEqual({ diffs: [{ path: "/a", newText: "new file" }] });
  });

  test("input that comes later is the input in the history", () => {
    const { events, translator } = run([
      call("t", { title: "Terminal", rawInput: {} }),
      upd("t", { title: "ls -a", rawInput: { command: "ls -a" } }),
      upd("t", { status: "completed", rawOutput: "a" }),
    ]);
    const message = history(events)[1]!;
    expect(message.content).toEqual([{ type: "tool_call", id: "t", name: "other", args: { command: "ls -a" } }]);
    // raw output stands in for a result without content
    expect(ends(events)[0]!.result.content).toEqual([{ type: "text", text: "a" }]);
    expect(translator.toolCall("t")).toBeUndefined();
  });

  test("a single update can announce and finish a call", () => {
    const { events } = run([upd("t", { status: "completed", title: "x", kind: "read", content: text("r") })]);
    expect(compact(events).filter((c) => c.startsWith("tool_"))).toEqual(["tool_execution_start:t", "tool_execution_end:t"]);
  });

  test("late updates of a finished turn and repeated announcements change nothing", () => {
    const { events } = run([
      call("t"),
      call("t", { rawInput: { a: 1 } }),
      upd("t", { status: "completed" }),
      upd("t", { status: "completed" }),
      chunk("after"),
      upd("t", { status: "failed" }),
    ]);
    expect(events.filter((e) => e.type === "tool_execution_start")).toHaveLength(1);
    expect(ends(events)).toHaveLength(1);
  });

  test("calls still open at the end are interrupted", () => {
    const { events } = run([call("t", { status: "in_progress", content: text("half") })], "cancelled");
    expect(ends(events)[0]).toMatchObject({
      isError: true,
      result: { content: [{ type: "text", text: "half" }, { type: "text", text: INTERRUPTED_TEXT }] },
    });
    expect(history(events).map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(events.at(-1)).toEqual({ type: "agent_end", stopReason: "cancelled" });
  });

  test("the next prompt starts clean", () => {
    const { translator } = run([call("t", { status: "in_progress" })], "cancelled");
    const events = [...translator.start(), ...translator.apply(chunk("x")), ...translator.end({ stopReason: "end_turn" })];
    expect(compact(events)).toEqual([
      "agent_start",
      "turn_start",
      "message_start:assistant",
      "message_update:text_delta",
      "message_end:assistant",
      "turn_end",
      "agent_end",
    ]);
  });
});

describe("acp translator: state", () => {
  test("usage, commands, config options and plan are kept, not turned into events", () => {
    const seen: unknown[] = [];
    const translator = new AcpUpdateTranslator({
      onPlan: (p) => seen.push(["plan", p]),
      onCommands: (c) => seen.push(["commands", c.length]),
      onConfigOptions: (o) => seen.push(["options", o.length]),
    });
    const updates = [
      { sessionUpdate: "usage_update", used: 10, size: 200, cost: { amount: 0.5, currency: "USD" } },
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "compact", description: "Compact", input: { hint: "what" } }, { name: 3 }],
      },
      {
        sessionUpdate: "config_option_update",
        configOptions: [
          {
            id: "model",
            name: "Model",
            type: "select",
            category: "model",
            currentValue: "a",
            options: [{ group: "g", name: "G", options: [{ value: "a", name: "A" }] }],
          },
          { id: "brave", name: "Brave", type: "boolean", currentValue: true },
        ],
      },
      {
        sessionUpdate: "plan",
        entries: [
          { content: "one", priority: "high", status: "in_progress" },
          { content: 2, status: "pending" },
        ],
      },
    ];
    for (const u of updates) expect(translator.apply(u)).toEqual([]);
    expect(translator.usage).toEqual({ used: 10, size: 200, cost: { amount: 0.5, currency: "USD" } });
    expect(translator.commands).toEqual([{ name: "compact", description: "Compact", input: { hint: "what" } }]);
    expect(translator.configOptions).toEqual([
      { id: "model", name: "Model", category: "model", currentValue: "a", options: [{ value: "a", name: "A" }] },
    ]);
    expect(seen).toEqual([
      ["commands", 1],
      ["options", 1],
      ["plan", [{ content: "one", priority: "high", status: "in_progress" }]],
    ]);
    // the cost is kept when a later update has none
    translator.apply({ sessionUpdate: "usage_update", used: 20, size: 200 });
    expect(translator.usage).toEqual({ used: 20, size: 200, cost: { amount: 0.5, currency: "USD" } });
  });

  test("unknown kinds and malformed updates are ignored", () => {
    const translator = new AcpUpdateTranslator();
    translator.start();
    for (const u of [
      null,
      42,
      "x",
      {},
      { sessionUpdate: 7 },
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
      { sessionUpdate: "current_mode_update", currentModeId: "plan" },
      { sessionUpdate: "session_info_update", title: "t" },
      { sessionUpdate: "notice", severity: "info", title: "n" },
      { sessionUpdate: "compaction_update", compactionId: "c", status: "completed" },
      { sessionUpdate: "plan_update" },
      { sessionUpdate: "_vendor/thing" },
      { sessionUpdate: "tool_call" },
      { sessionUpdate: "agent_message_chunk" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text" } },
      { sessionUpdate: "usage_update", used: "1" },
      { sessionUpdate: "available_commands_update" },
    ]) {
      expect(translator.apply(u)).toEqual([]);
    }
    expect(translator.usage).toBeUndefined();
  });

  test("outside a prompt, content makes no events", () => {
    const translator = new AcpUpdateTranslator();
    expect(translator.apply(chunk("late"))).toEqual([]);
    expect(translator.apply(call("t"))).toEqual([]);
    expect(translator.active).toBe(false);
  });
});
