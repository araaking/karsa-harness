// The stream-json translator: lines of `claude -p --output-format stream-json` to engine events.

import { describe, expect, test } from "bun:test";
import { createClaudeTranslator, type TranslatorItem } from "../../src/cli/engine/claude-stream";

const stream = (event: unknown, parent: string | null = null) => ({ type: "stream_event", event, parent_tool_use_id: parent });
const assistant = (id: string, block: unknown, parent: string | null = null) => ({
  type: "assistant",
  parent_tool_use_id: parent,
  message: { id, role: "assistant", content: [block], usage: { input_tokens: 3, output_tokens: 1 } },
});
const user = (content: unknown, parent: string | null = null) => ({ type: "user", parent_tool_use_id: parent, message: { role: "user", content } });

function run(lines: unknown[]): TranslatorItem[] {
  const t = createClaudeTranslator();
  return lines.flatMap((l) => t.push(l));
}

const kinds = (items: TranslatorItem[]) => items.map((i) => i.type);

describe("claude stream translator", () => {
  test("one message with text and a tool call, then its result", () => {
    const items = run([
      stream({ type: "message_start", message: { id: "m1", usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } } }),
      stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "He" } }),
      stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "llo" } }),
      stream({ type: "content_block_stop", index: 0 }),
      assistant("m1", { type: "text", text: "Hello" }),
      stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "Read", input: {} } }),
      stream({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"file_path":"a"}' } }),
      stream({ type: "content_block_stop", index: 1 }),
      assistant("m1", { type: "tool_use", id: "t1", name: "Read", input: { file_path: "a" } }),
      stream({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
      stream({ type: "message_stop" }),
      user([{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "body" }] }]),
    ]);
    expect(kinds(items)).toEqual([
      "message_start",
      "message_update", // text "He"
      "message_update", // text "llo"
      "message_update", // tool_call_start
      "message_update", // tool_call_delta
      "message_update", // tool_call_end
      "tool_execution_start",
      "message_end",
      "tool_execution_end",
    ]);
    const end = items.find((i) => i.type === "message_end") as any;
    expect(end.message).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Hello" }, { type: "tool_call", id: "t1", name: "Read", args: { file_path: "a" } }],
      usage: { input: 10, output: 9, cacheRead: 4, cacheWrite: 2 },
      stopReason: "tool_use",
    });
    expect(items.at(-1)).toMatchObject({ toolCallId: "t1", toolName: "Read", isError: false, result: { content: [{ type: "text", text: "body" }] } });
  });

  test("an assistant block with no stream events still shows its text, once", () => {
    const items = run([assistant("m9", { type: "text", text: "API Error: nope" }), { type: "result", subtype: "success", is_error: true, result: "API Error: nope" }]);
    expect(kinds(items)).toEqual(["message_start", "message_update", "message_end", "result"]);
    expect((items[1] as any).delta).toEqual({ type: "text_delta", text: "API Error: nope" });
    expect((items[3] as any).result).toMatchObject({ stopReason: "error", error: "API Error: nope", subtype: "success", isError: true });
  });

  test("sub-agent traffic only updates the parent call", () => {
    const items = run([
      assistant("s", { type: "tool_use", id: "sub1", name: "Grep", input: { pattern: "x" } }, "task1"),
      user([{ type: "tool_result", tool_use_id: "sub1", content: "hit" }], "task1"),
      stream({ type: "message_start", message: { id: "s2" } }, "task1"),
    ]);
    expect(kinds(items)).toEqual(["tool_execution_update", "tool_execution_update"]);
    expect(items[0]).toMatchObject({ toolCallId: "task1", partialResult: { subagentCall: { id: "sub1", name: "Grep", input: { pattern: "x" } } } });
    expect(items[1]).toMatchObject({ toolCallId: "task1", partialResult: { subagentResult: "sub1" } });
  });

  test("system messages: init, compaction, api retry, mcp errors; unknown types are ignored", () => {
    const items = run([
      { type: "system", subtype: "init", session_id: "abc", model: "claude-x", mcp_servers: [{ name: "karsa", status: "failed" }], mcp_server_errors: [{ name: "karsa", message: "bad" }] },
      { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 5 } },
      { type: "system", subtype: "api_retry", attempt: 2, max_retries: 5, retry_delay_ms: 1000, error: "rate_limit" },
      { type: "system", subtype: "task_notification" },
      { type: "rate_limit_event" },
      { type: "something_new" },
      "not an object",
    ]);
    expect(kinds(items)).toEqual(["engine_info", "engine_session", "engine_notice", "engine_notice", "compaction", "engine_notice"]);
    expect(items[0]).toMatchObject({ model: "claude-x" });
    expect(items[1]).toMatchObject({ externalId: "abc" });
    expect(items[4]).toMatchObject({ summary: "Compacted by Claude (manual, 5 tokens)", droppedMessages: 0 });
  });

  test("result subtypes map to stop reasons; the cost is the running total", () => {
    const map = (over: Record<string, unknown>) =>
      (run([{ type: "result", subtype: "success", is_error: false, ...over }])[0] as any).result;
    expect(map({ total_cost_usd: 0.5, num_turns: 3, duration_ms: 9, stop_reason: "end_turn" })).toEqual({
      stopReason: "end_turn",
      subtype: "success",
      isError: false,
      numTurns: 3,
      durationMs: 9,
      totalCostUsd: 0.5,
    });
    expect(map({ stop_reason: "max_tokens" }).stopReason).toBe("max_tokens");
    expect(map({ stop_reason: "refusal" }).stopReason).toBe("refusal");
    expect(map({ subtype: "error_max_turns", is_error: true })).toMatchObject({ stopReason: "max_turn_requests", detail: "engine_max_turns" });
    expect(map({ subtype: "error_during_execution", is_error: true, errors: ["boom", "bang"] })).toMatchObject({ stopReason: "error", error: "boom; bang" });
    expect(map({ subtype: "error_max_budget_usd", is_error: true }).stopReason).toBe("max_turn_requests");
    const window = run([{ type: "result", subtype: "success", modelUsage: { a: { contextWindow: 100 }, b: { contextWindow: 200 } } }]);
    expect(window[0]).toMatchObject({ type: "engine_info", contextWindow: 200 });
  });

  test("a successful Edit, Write or MultiEdit carries its change as diffs; a failed one does not", () => {
    const call = (id: string, name: string, input: unknown, isError = false) => [
      assistant(`m${id}`, { type: "tool_use", id, name, input }),
      user([{ type: "tool_result", tool_use_id: id, content: "ok", ...(isError ? { is_error: true } : {}) }]),
    ];
    const items = run([
      ...call("t1", "Edit", { file_path: "a", old_string: "x", new_string: "y" }),
      ...call("t2", "Write", { file_path: "b", content: "new" }),
      ...call("t3", "MultiEdit", { file_path: "c", edits: [{ old_string: "1", new_string: "2" }, { old_string: "3", new_string: "4" }] }),
      ...call("t4", "Edit", { file_path: "a", old_string: "x", new_string: "y" }, true),
      ...call("t5", "Bash", { command: "ls" }),
    ]);
    const details = items.flatMap((i) => (i.type === "tool_execution_end" ? [i.result.details] : []));
    expect(details).toEqual([
      { diffs: [{ path: "a", oldText: "x", newText: "y" }] },
      { diffs: [{ path: "b", newText: "new" }] },
      { diffs: [{ path: "c", oldText: "1", newText: "2" }, { path: "c", oldText: "3", newText: "4" }] },
      undefined,
      undefined,
    ]);
  });
});
