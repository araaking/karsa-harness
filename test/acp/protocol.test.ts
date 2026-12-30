import { describe, expect, test } from "bun:test";
import {
  asParams,
  callLocations,
  callTitle,
  conversationToUpdates,
  createAsk,
  parseMcpServers,
  parsePermissionResponse,
  permissionParams,
  promptToParts,
  promptToText,
  RpcError,
  toolKind,
  TurnTranslator,
  UNFINISHED_CALL_TEXT,
  type SessionUpdate,
} from "../../src/acp";
import { decodeCursor, encodeCursor, absolutePath } from "../../src/acp/params";
import type { AgentEvent, ConversationItem, PermissionRequest, Tool, ToolResult } from "../../src/core";

function code(fn: () => unknown): number | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof RpcError ? e.code : -1;
  }
  return undefined;
}

const PNG_B64 = "iVBORw0KGgo="; // the 8-byte PNG signature

describe("params", () => {
  test("asParams accepts absent/null/object and rejects the rest", () => {
    expect(asParams(undefined)).toEqual({});
    expect(asParams(null)).toEqual({});
    expect(asParams({ a: 1 })).toEqual({ a: 1 });
    expect(code(() => asParams([1]))).toBe(-32602);
    expect(code(() => asParams("x"))).toBe(-32602);
  });

  test("absolute paths only", () => {
    expect(absolutePath(process.platform === "win32" ? "C:\\work" : "/work", "cwd")).toBeTruthy();
    expect(code(() => absolutePath("work/dir", "cwd"))).toBe(-32602);
    expect(code(() => absolutePath("./x", "cwd"))).toBe(-32602);
  });

  test("mcpServers: stdio entries, defaults, unsupported types, bad shapes", () => {
    expect(parseMcpServers(undefined)).toEqual([]);
    expect(parseMcpServers(null)).toEqual([]);
    expect(
      parseMcpServers([
        { name: "a", command: "x", args: ["--s"], env: [{ name: "K", value: "v" }], _meta: { z: 1 }, extra: true },
        { name: "b", command: "y" },
        { type: "stdio", name: "c", command: "z", args: [], env: [] },
        { type: "http", name: "h", url: "http://x", headers: [] },
        { type: "sse", name: "s", url: "http://x", headers: [] },
      ]),
    ).toEqual([
      { kind: "stdio", name: "a", command: "x", args: ["--s"], env: { K: "v" } },
      { kind: "stdio", name: "b", command: "y", args: [], env: {} },
      { kind: "stdio", name: "c", command: "z", args: [], env: {} },
      { kind: "http", name: "h", url: "http://x", headers: {} },
      { kind: "sse", name: "s", url: "http://x", headers: {} },
    ]);
    for (const bad of [
      "x",
      [1],
      [{ command: "x" }],
      [{ name: "a" }],
      [{ name: "a", command: "x", args: [1] }],
      [{ name: "a", command: "x", env: [{ name: "K" }] }],
      [{ name: "a", command: "x", env: "K=v" }],
    ]) {
      expect(code(() => parseMcpServers(bad))).toBe(-32602);
    }
  });

  test("cursor round trip; a broken one is invalid params", () => {
    expect(decodeCursor(encodeCursor(50))).toBe(50);
    for (const bad of ["!!!", btoa("nope"), btoa(JSON.stringify({ o: -1 })), btoa(JSON.stringify({ o: 1.5 })), btoa(JSON.stringify({}))]) {
      expect(code(() => decodeCursor(bad))).toBe(-32602);
    }
  });
});

describe("prompt content", () => {
  test("text blocks join with a newline", () => {
    expect(promptToText([{ type: "text", text: "a" }, { type: "text", text: "b" }])).toBe("a\nb");
  });
  test("resource_link becomes a line naming the link", () => {
    expect(promptToText([{ type: "resource_link", name: "notes.md", uri: "file:///p/notes.md", mimeType: "text/markdown" }])).toBe(
      "[resource_link] notes.md file:///p/notes.md",
    );
  });
  test("an embedded text resource is wrapped; attribute and closing tag are neutralised", () => {
    const text = promptToText([
      { type: "text", text: "look" },
      { type: "resource", resource: { uri: 'file:///a"b<c>.txt', text: "line1\nx </resource> y", mimeType: "text/plain" } },
    ]);
    expect(text).toBe('look\n<resource uri="file:///a&quot;b&lt;c&gt;.txt">\nline1\nx <\\/resource> y\n</resource>');
  });
  test("image blocks are validated: real media type from the bytes; svg, junk and oversized data are refused", () => {
    // The client says jpeg, the bytes say png: the model gets the truth.
    expect(promptToParts([{ type: "image", data: PNG_B64, mimeType: "image/jpeg" }])).toEqual([
      { type: "image", data: PNG_B64, mediaType: "image/png" },
    ]);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
    expect(() => promptToParts([{ type: "image", data: svg, mimeType: "image/svg+xml" }])).toThrow(/SVG/);
    expect(() => promptToParts([{ type: "image", data: "!!not base64!!", mimeType: "image/png" }])).toThrow(/base64/);
    expect(() => promptToParts([{ type: "image", data: `data:image/png;base64,${PNG_B64}`, mimeType: "image/png" }])).toThrow(/data: URL/);
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(6 * 1024 * 1024)]).toString("base64");
    expect(() => promptToParts([{ type: "image", data: big, mimeType: "image/png" }])).toThrow(/limit is 5\.0 MB/);
    // The wiring layer can raise the limit for a provider that accepts more.
    expect(promptToParts([{ type: "image", data: big, mimeType: "image/png" }], { maxImageBytes: 20 * 1024 * 1024 })).toHaveLength(1);
  });
  test("an image block becomes an image part; audio, binary resources and unknown blocks are refused", () => {
    expect(promptToParts([{ type: "text", text: "look" }, { type: "image", data: PNG_B64, mimeType: "image/png" }])).toEqual([
      { type: "text", text: "look" },
      { type: "image", data: PNG_B64, mediaType: "image/png" },
    ]);
    expect(promptToText([{ type: "image", data: PNG_B64, mimeType: "image/png" }])).toBe("[image]");
    for (const block of [
      { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "file:///x.bin", blob: "AAAA" } },
      { type: "video" },
      { type: "text" },
      { type: "resource_link", name: "x" },
      "text",
      null,
    ]) {
      expect(code(() => promptToText([block]))).toBe(-32602);
    }
  });
  test("a prompt that is not an array, or has no text, is refused", () => {
    expect(code(() => promptToText("hello"))).toBe(-32602);
    expect(code(() => promptToText(undefined))).toBe(-32602);
    expect(code(() => promptToText([]))).toBe(-32602);
    expect(code(() => promptToText([{ type: "text", text: "  " }]))).toBe(-32602);
  });
});

function tool(name: string, over: Partial<Tool> = {}): Tool {
  return {
    name,
    description: name,
    parameters: {},
    async execute() {
      return { content: [] };
    },
    ...over,
  };
}

describe("tool metadata", () => {
  test("kinds", () => {
    expect(toolKind("read", true)).toBe("read");
    expect(toolKind("skill_view", true)).toBe("read");
    expect(toolKind("write", false)).toBe("edit");
    expect(toolKind("edit", false)).toBe("edit");
    expect(toolKind("skill_manage", false)).toBe("edit");
    expect(toolKind("bash", false)).toBe("execute");
    expect(toolKind("mcp__srv__lookup", true)).toBe("other");
    expect(toolKind("mcp__srv__lookup", false)).toBe("other");
    expect(toolKind("some_memory_recall", true)).toBe("search");
    expect(toolKind("some_memory_write", false)).toBe("other");
  });
  test("titles fall back to the tool name; locations only for path tools", () => {
    expect(callTitle("bash", { action: "bash", resource: "ls", summary: "Run: ls" })).toBe("Run: ls");
    expect(callTitle("bash", undefined)).toBe("bash");
    expect(callTitle("bash", { action: "bash", resource: "", summary: " " })).toBe("bash");
    const cwd = process.platform === "win32" ? "C:\\proj" : "/proj";
    expect(callLocations({ action: "write", resource: "src/a.ts", summary: "" }, cwd)).toHaveLength(1);
    expect(callLocations({ action: "write", resource: "src/a.ts", summary: "" }, cwd)![0]!.path.endsWith("a.ts")).toBe(true);
    expect(callLocations({ action: "bash", resource: "ls", summary: "" }, cwd)).toBeUndefined();
    expect(callLocations(undefined, cwd)).toBeUndefined();
  });
});

// ---- translator ----

function makeTranslator(over: { contextWindow?: number | undefined; cost?: number | undefined; tools?: Tool[] } = {}) {
  const sent: SessionUpdate[] = [];
  const state = { lastCall: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 } as any, cost: over.cost };
  const t = new TurnTranslator({
    tools: over.tools ?? [
      tool("bash", { describe: (p) => ({ action: "bash", resource: String((p as any).command), summary: `Run: ${(p as any).command}` }) }),
      tool("write", { describe: (p) => ({ action: "write", resource: String((p as any).path), summary: `Write ${(p as any).path}` }) }),
      tool("recall", { readOnly: true }),
    ],
    cwd: process.platform === "win32" ? "C:\\proj" : "/proj",
    contextWindow: "contextWindow" in over ? over.contextWindow : 1000,
    usage: () => state,
    send: (u) => void sent.push(u),
  });
  return { t, sent, state };
}

const text = (s: string): ToolResult => ({ content: [{ type: "text", text: s }] });
const textDelta = (s: string): AgentEvent => ({
  type: "message_update",
  message: { role: "assistant", content: [] },
  delta: { type: "text_delta", text: s },
});
const callStart = (id: string, name: string): AgentEvent => ({
  type: "message_update",
  message: { role: "assistant", content: [] },
  delta: { type: "tool_call_start", id, name },
});
const execStart = (id: string, name: string, args: unknown): AgentEvent => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName: name,
  args,
});
const execEnd = (id: string, name: string, result: ToolResult, isError = false): AgentEvent => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: name,
  result,
  isError,
});

async function feed(t: TurnTranslator, ...events: AgentEvent[]): Promise<void> {
  for (const e of events) await t.listener(e);
}

describe("event translator", () => {
  test("text deltas become agent_message_chunk; empty deltas are skipped", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, textDelta("Hel"), textDelta(""), textDelta("lo"));
    expect(sent).toEqual([
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hel" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "lo" } },
    ]);
  });

  test("thinking (an opaque block) is never sent", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, {
      type: "message_end",
      message: { role: "assistant", content: [{ type: "opaque", provider: "p", data: { thinking: "secret" } }] },
    });
    expect(JSON.stringify(sent)).not.toContain("secret");
    expect(sent.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(false);
  });

  test("a streamed call: tool_call at the stream start, refined at execution start, in_progress only after approval, then completed", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, callStart("c1", "bash"));
    expect(sent).toEqual([{ sessionUpdate: "tool_call", toolCallId: "c1", title: "bash", name: "bash", kind: "execute", status: "pending" }]);
    await feed(t, execStart("c1", "bash", { command: "ls -la" }));
    expect(sent[1]).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "c1", title: "Run: ls -la", rawInput: { command: "ls -la" } });
    // not in_progress yet: the gate has not allowed it
    expect(sent.some((u) => u.status === "in_progress")).toBe(false);
    // the permission question refers to the call as the client already knows it
    expect(t.snapshot("c1", "fallback")).toEqual({ toolCallId: "c1", title: "Run: ls -la", kind: "execute" });
    await t.executionApproved("c1");
    expect(sent[2]).toMatchObject({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "in_progress", title: "Run: ls -la" });
    await feed(t, execEnd("c1", "bash", text("file1\nfile2")));
    expect(sent[3]).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "c1",
      status: "completed",
      content: [{ type: "content", content: { type: "text", text: "file1\nfile2" } }],
    });
    expect(t.open).toEqual([]);
  });

  test("rawInput is sent once per call, also after the approval", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, callStart("c1", "bash"), execStart("c1", "bash", { command: "ls" }));
    await t.executionApproved("c1");
    await feed(t, execEnd("c1", "bash", text("o")));
    expect(sent.filter((u) => "rawInput" in u)).toHaveLength(1);
  });

  test("a call first seen at execution start is announced in full (with locations for path tools)", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, execStart("w1", "write", { path: "src/a.ts", content: "x" }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      sessionUpdate: "tool_call",
      toolCallId: "w1",
      title: "Write src/a.ts",
      kind: "edit",
      status: "pending",
      rawInput: { path: "src/a.ts", content: "x" },
    });
    expect((sent[0] as any).locations[0].path.endsWith("a.ts")).toBe(true);
  });

  test("a denied call (no approval) ends failed, never in_progress", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, execStart("c1", "bash", { command: "rm x" }), execEnd("c1", "bash", text("Permission denied: no"), true));
    expect(sent.map((u) => u.status ?? "-")).toEqual(["pending", "failed"]);
  });

  test("an error result is failed; an empty result has no content", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, execStart("c1", "bash", { command: "x" }), execEnd("c1", "bash", text(""), false));
    expect(sent[1]).toEqual({ sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [] });
  });

  test("calls announced by the stream but never executed are failed at turn_end (and not again at agent_end)", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, callStart("c1", "bash"), callStart("c2", "write"));
    await feed(t, { type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
    const closing = sent.filter((u) => u.sessionUpdate === "tool_call_update");
    expect(closing.map((u) => [u.toolCallId, u.status])).toEqual([
      ["c1", "failed"],
      ["c2", "failed"],
    ]);
    expect(JSON.stringify(closing[0])).toContain(UNFINISHED_CALL_TEXT);
    await feed(t, { type: "agent_end", stopReason: "cancelled" });
    expect(sent.filter((u) => u.sessionUpdate === "tool_call_update")).toHaveLength(2);
  });

  test("every announced call reaches a terminal status: cancelled mid-execution, interrupted result", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, callStart("c1", "bash"), execStart("c1", "bash", { command: "sleep 9" }));
    await t.executionApproved("c1");
    await feed(t, execEnd("c1", "bash", text("[interrupted by the user before this finished]"), true));
    await feed(t, { type: "agent_end", stopReason: "cancelled" });
    const last = sent.filter((u) => u.toolCallId === "c1").at(-1)!;
    expect(last.status).toBe("failed");
    expect(t.open).toEqual([]);
  });

  test("a tool call id that is reused later is announced again", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, execStart("c1", "bash", { command: "a" }), execEnd("c1", "bash", text("1")));
    await feed(t, execStart("c1", "bash", { command: "b" }), execEnd("c1", "bash", text("2")));
    expect(sent.filter((u) => u.sessionUpdate === "tool_call")).toHaveLength(2);
  });

  test("usage_update after each complete model response: used = context tokens, size = window, cost only when known", async () => {
    const a = makeTranslator({ cost: 0.0123 });
    await feed(a.t, {
      type: "message_end",
      message: { role: "assistant", content: [], usage: { input: 100, output: 20, cacheRead: 30, cacheWrite: 0 } },
    });
    expect(a.sent).toEqual([{ sessionUpdate: "usage_update", used: 130, size: 1000, cost: { amount: 0.0123, currency: "USD" } }]);

    const b = makeTranslator({ cost: undefined });
    await feed(b.t, {
      type: "message_end",
      message: { role: "assistant", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    });
    expect(b.sent).toEqual([{ sessionUpdate: "usage_update", used: 130, size: 1000 }]);
    expect("cost" in b.sent[0]!).toBe(false);
  });

  test("no usage_update without a context window, for a partial message, or for a user message", async () => {
    const a = makeTranslator({ contextWindow: undefined });
    await feed(a.t, { type: "message_end", message: { role: "assistant", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } });
    const b = makeTranslator();
    await feed(b.t, { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "part" }] } });
    await feed(b.t, { type: "message_end", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
  });

  test("an unknown tool still gets kind other and its name as title", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, execStart("x1", "mystery", {}), execEnd("x1", "mystery", text("Unknown tool: mystery"), true));
    expect(sent[0]).toMatchObject({ title: "mystery", kind: "other" });
  });

  test("only documented update kinds are produced (no notice, compaction or plan)", async () => {
    const { t, sent } = makeTranslator();
    await feed(t, { type: "agent_start" }, textDelta("x"), callStart("c1", "bash"), execStart("c1", "bash", { command: "a" }));
    await t.executionApproved("c1");
    await feed(t, execEnd("c1", "bash", text("o")), { type: "turn_end", message: { role: "assistant", content: [] }, toolResults: [] });
    const kinds = new Set(sent.map((u) => u.sessionUpdate));
    for (const k of kinds) expect(["agent_message_chunk", "tool_call", "tool_call_update", "usage_update"]).toContain(k);
  });
});

// ---- permission ----

const request = (): PermissionRequest => ({
  id: "r1",
  toolCallId: "c1",
  tool: "bash",
  summary: "Run: npm test",
  options: [
    { id: "allow_once", name: "Allow once", kind: "allow_once" },
    { id: "allow_always", name: "Always allow `npm test` commands in this project", kind: "allow_always" },
    { id: "reject_once", name: "Reject", kind: "reject_once" },
  ],
});

describe("permission mapping", () => {
  test("the request carries the call as the client knows it and Karsa's options unchanged", () => {
    const params = permissionParams("s1", request(), { toolCallId: "c1", title: "Run: npm test", kind: "execute" });
    expect(params).toEqual({
      sessionId: "s1",
      toolCall: { toolCallId: "c1", title: "Run: npm test", kind: "execute" },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_always", name: "Always allow `npm test` commands in this project", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    });
  });

  test("the scope of an always-allow option stays inside Karsa: the client gets the name only", () => {
    const req = request();
    req.options[1] = { ...req.options[1]!, scope: { kind: "bash_prefix", value: "npm test" } };
    const params = permissionParams("s1", req, { toolCallId: "c1", title: "Run: npm test", kind: "execute" });
    expect(params.options).toEqual(request().options.map((o) => ({ optionId: o.id, name: o.name, kind: o.kind })));
    expect(JSON.stringify(params)).not.toContain("scope");
  });

  test("the full text of a long command is shown as content, with terminal controls stripped", () => {
    const req = { ...request(), detail: "echo start\n\u001b[2Jrm -rf build" };
    const params = permissionParams("s1", req, { toolCallId: "c1", title: "Run: echo start…", kind: "execute" });
    expect((params.toolCall as { content: unknown }).content).toEqual([
      { type: "content", content: { type: "text", text: "echo start\nrm -rf build" } },
    ]);
  });

  test("a title the client already knows cannot hide or reorder characters (IMP-21)", () => {
    const params = permissionParams("s1", request(), { toolCallId: "c1", title: "Run: echo \u202etxt", kind: "execute" });
    expect((params.toolCall as { title: string }).title).toBe("Run: echo \\u{202E}txt");
  });

  test("the session-scoped option keeps kind allow_always (ACP vocabulary), its own id and a scope in its name", () => {
    const req = request();
    req.options.splice(2, 0, { id: "allow_session", name: "Allow all bash commands for this session", kind: "allow_always" });
    const params = permissionParams("s1", req, { toolCallId: "c1", title: "t", kind: "execute" }) as { options: { optionId: string; name: string; kind: string }[] };
    expect(params.options[2]).toEqual({ optionId: "allow_session", name: "Allow all bash commands for this session", kind: "allow_always" });
    expect(parsePermissionResponse({ outcome: { outcome: "selected", optionId: "allow_session" } }, req)).toEqual({
      outcome: "selected",
      optionId: "allow_session",
    });
    // Not offered -> not accepted.
    expect(parsePermissionResponse({ outcome: { outcome: "selected", optionId: "allow_session" } }, request())).toEqual({ outcome: "cancelled" });
  });

  test("a selected option of ours is passed on; everything else is cancelled", () => {
    const req = request();
    expect(parsePermissionResponse({ outcome: { outcome: "selected", optionId: "allow_once" } }, req)).toEqual({
      outcome: "selected",
      optionId: "allow_once",
    });
    expect(parsePermissionResponse({ outcome: { outcome: "selected", optionId: "reject_once" } }, req)).toEqual({
      outcome: "selected",
      optionId: "reject_once",
    });
    for (const bad of [
      { outcome: { outcome: "cancelled" } },
      { outcome: { outcome: "selected", optionId: "allow_forever" } },
      { outcome: { outcome: "selected" } },
      { outcome: { outcome: "selected", optionId: 1 } },
      { outcome: { outcome: "approved", optionId: "allow_once" } },
      { outcome: "selected", optionId: "allow_once" },
      { outcome: null },
      {},
      null,
      "selected",
      undefined,
    ]) {
      expect(parsePermissionResponse(bad, req)).toEqual({ outcome: "cancelled" });
    }
  });

  test("createAsk: an error from the client, a throw, or an abort is cancelled, never an approval", async () => {
    const snapshot = () => ({ toolCallId: "c1", title: "t", kind: "other" as const });
    const ok = createAsk({
      conn: { request: async () => ({ outcome: { outcome: "selected", optionId: "allow_once" } }) },
      sessionId: () => "s1",
      snapshot,
    });
    expect(await ok(request(), new AbortController().signal)).toEqual({ outcome: "selected", optionId: "allow_once" });

    const failing = createAsk({ conn: { request: async () => Promise.reject(new RpcError(-32603, "boom")) }, sessionId: () => "s1", snapshot });
    expect(await failing(request(), new AbortController().signal)).toEqual({ outcome: "cancelled" });

    const aborted = new AbortController();
    aborted.abort();
    let called = false;
    const pre = createAsk({ conn: { request: async () => ((called = true), {}) }, sessionId: () => "s1", snapshot });
    expect(await pre(request(), aborted.signal)).toEqual({ outcome: "cancelled" });
    expect(called).toBe(false);

    // the abort signal is handed to the connection, which releases the pending request
    let seen: AbortSignal | undefined;
    const ac = new AbortController();
    const waiting = createAsk({
      conn: {
        request: (_m, _p, o) =>
          new Promise((_resolve, reject) => {
            seen = o?.signal;
            o?.signal?.addEventListener("abort", () => reject(new RpcError(-32800, "cancelled")), { once: true });
          }),
      },
      sessionId: () => "s1",
      snapshot,
    });
    const pending = waiting(request(), ac.signal);
    ac.abort();
    expect(await pending).toEqual({ outcome: "cancelled" });
    expect(seen).toBe(ac.signal);
  });
});

// ---- replay ----

describe("conversation replay", () => {
  const tools = [tool("bash", { describe: (p) => ({ action: "bash", resource: String((p as any).command), summary: `Run: ${(p as any).command}` }) })];
  const items: ConversationItem[] = [
    { kind: "user", text: "list files" },
    { kind: "assistant_text", text: "Sure." },
    { kind: "tool_call", id: "c1", name: "bash", args: { command: "ls" } },
    { kind: "tool_call", id: "c2", name: "bash", args: { command: "rm x" } },
    { kind: "tool_call", id: "c3", name: "bash", args: { command: "sleep 9" } },
    { kind: "tool_result", id: "c1", isError: false, text: "a\nb" },
    { kind: "tool_result", id: "c2", isError: true, text: "Permission denied: no" },
    { kind: "assistant_text", text: "Done." },
  ];
  test("user text, assistant text and every tool call with its final status and content", () => {
    const updates = conversationToUpdates(items, tools, "/proj");
    expect(updates.map((u) => u.sessionUpdate)).toEqual([
      "user_message_chunk",
      "agent_message_chunk",
      "tool_call",
      "tool_call",
      "tool_call",
      "agent_message_chunk",
    ]);
    expect(updates[0]).toEqual({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "list files" } });
    expect(updates[2]).toMatchObject({
      toolCallId: "c1",
      status: "completed",
      title: "Run: ls",
      kind: "execute",
      rawInput: { command: "ls" },
      content: [{ type: "content", content: { type: "text", text: "a\nb" } }],
    });
    expect(updates[3]).toMatchObject({ toolCallId: "c2", status: "failed" });
    // a call without a result (a log cut off mid-turn) is failed, never left pending
    expect(updates[4]).toMatchObject({ toolCallId: "c3", status: "failed" });
    expect(JSON.stringify(updates[4])).toContain("interrupted");
  });
  test("nothing but those update kinds is replayed", () => {
    for (const u of conversationToUpdates(items, tools, "/proj")) {
      expect(["user_message_chunk", "agent_message_chunk", "tool_call"]).toContain(u.sessionUpdate);
    }
  });
});
