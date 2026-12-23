// The ACP client (Karsa drives an external agent), against the scripted fake agent over in-memory lines.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { AcpAuthRequiredError, createAcpClient, type AcpClient, type AcpClientOptions, type McpServerSpec } from "../../src/acp";
import type { AgentEvent, PermissionRequest } from "../../src/core";
import { runFakeAcpAgent, textChunk, type FakeAcpScript, type FakeAgent } from "../support/fake-acp-agent";
import { lineQueue, tick, until, type Msg } from "./helpers";
import { clientSchemaProblems, validate } from "./schema";

const CWD = "/work/project";

interface Harness {
  client: AcpClient;
  agent: FakeAgent;
  events: AgentEvent[];
  /** Messages the client wrote, parsed. */
  written: Msg[];
  asks: PermissionRequest[];
  noise: string[];
  diagnostics: string[];
  /** The agent's stdout ends, as when its process dies. */
  kill(): void;
  /** Schema problems of everything the client wrote. */
  problems(): string[];
}

function harness(script: FakeAcpScript = {}, over: Partial<AcpClientOptions> = {}): Harness {
  const toClient = lineQueue();
  const toAgent = lineQueue();
  const written: Msg[] = [];
  const fromAgent: Msg[] = [];
  const events: AgentEvent[] = [];
  const asks: PermissionRequest[] = [];
  const noise: string[] = [];
  const diagnostics: string[] = [];
  const agent = runFakeAcpAgent(script, {
    lines: toAgent.lines,
    write: (line) => {
      try {
        fromAgent.push(JSON.parse(line));
      } catch {
        // noise
      }
      toClient.push(line);
    },
    exit: () => toClient.end(),
  });
  const client = createAcpClient({
    lines: toClient.lines,
    write: (line) => {
      written.push(JSON.parse(line));
      toAgent.push(line);
    },
    clientInfo: { name: "karsa", title: "Karsa", version: "0.0.0" },
    onEvent: (event) => void events.push(event),
    ask: async (req) => {
      asks.push(req);
      return { outcome: "selected", optionId: "allow" };
    },
    onNoise: (line) => noise.push(line),
    onDiagnostic: (m) => diagnostics.push(m),
    ...over,
  });
  const problems = (): string[] => {
    const methods = new Map<number | string, string>();
    for (const m of fromAgent) if (m.method !== undefined && m.id !== undefined && m.id !== null) methods.set(m.id, m.method);
    return clientSchemaProblems(written, methods);
  };
  return { client, agent, events, written, asks, noise, diagnostics, kill: () => toClient.end(), problems };
}

const sent = (h: Harness, method: string): Msg[] => h.written.filter((m) => m.method === method);
const methods = (h: Harness): string[] => h.written.flatMap((m) => (m.method !== undefined ? [m.method] : []));
const types = (events: AgentEvent[]): string[] => events.map((e) => e.type);

async function opened(h: Harness, sessionId?: string) {
  await h.client.initialize();
  return h.client.openSession({ cwd: CWD, ...(sessionId !== undefined ? { sessionId } : {}) });
}

/** Every key anywhere in a JSON value. */
function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (typeof value === "object" && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}

describe("acp client: handshake", () => {
  test("initialize offers no fs and no terminal, and nothing else", async () => {
    const h = harness({ capabilities: { resume: true, close: true } });
    const info = await h.client.initialize();
    expect(sent(h, "initialize")[0]!.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: "karsa", title: "Karsa", version: "0.0.0" },
    });
    expect(info).toMatchObject({
      protocolVersion: 1,
      name: "fake-acp-agent",
      capabilities: { loadSession: false, resumeSession: true, closeSession: true, authStatus: false, mcpHttp: false },
      authMethods: [{ id: "fake-login", name: "Fake login" }],
    });
    expect(h.client.agent).toEqual(info);
    expect(h.problems()).toEqual([]);
  });

  test("another protocol version is refused", async () => {
    const h = harness({ protocolVersion: 2 });
    await expect(h.client.initialize()).rejects.toThrow(/protocol version 2/);
  });

  test("a session cannot be opened before initialize", async () => {
    const h = harness();
    await expect(h.client.openSession({ cwd: CWD })).rejects.toThrow(/initialize/);
  });

  test("auth/status is asked only when the agent offers it", async () => {
    const without = harness();
    await without.client.initialize();
    expect(await without.client.authStatus()).toBeUndefined();
    expect(sent(without, "auth/status")).toEqual([]);

    const h = harness({ capabilities: { authStatus: true }, authState: "unauthenticated" });
    await h.client.initialize();
    expect(await h.client.authStatus()).toEqual({
      state: "unauthenticated",
      accounts: [{ label: "Fake account", active: true }],
    });
    expect(h.problems()).toEqual([]);
  });

  test("an unknown auth state is unknown", async () => {
    const h = harness({ capabilities: { authStatus: true }, authState: "_later" });
    await h.client.initialize();
    expect((await h.client.authStatus())?.state).toBe("unknown");
  });
});

describe("acp client: opening a session", () => {
  test("without a stored id it is session/new", async () => {
    const h = harness({ capabilities: { resume: true, load: true } });
    const s = await opened(h);
    expect(s).toEqual({ sessionId: "fake-session-1", via: "new", skippedMcpServers: [] });
    expect(sent(h, "session/new")[0]!.params).toEqual({ cwd: CWD, mcpServers: [] });
    expect(h.client.sessionId).toBe("fake-session-1");
  });

  test("resume comes before load", async () => {
    const h = harness({ capabilities: { resume: true, load: true } });
    expect(await opened(h, "old")).toEqual({ sessionId: "old", via: "resume", skippedMcpServers: [] });
    expect(methods(h)).toEqual(["initialize", "session/resume"]);
    expect(sent(h, "session/resume")[0]!.params).toEqual({ sessionId: "old", cwd: CWD, mcpServers: [] });
    expect(h.problems()).toEqual([]);
  });

  test("load when resume is not offered, its replay muted until the response", async () => {
    const plans: unknown[] = [];
    const script: FakeAcpScript = {
      capabilities: { load: true },
      replay: [
        { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } },
        textChunk("old answer"),
        { sessionUpdate: "tool_call", toolCallId: "t-old", title: "Read", status: "completed" },
        { sessionUpdate: "plan", entries: [{ content: "old", priority: "low", status: "pending" }] },
        { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", description: "Compact" }] },
      ],
      afterOpen: [{ sessionUpdate: "usage_update", used: 100, size: 200_000 }],
      prompts: [[{ update: textChunk("new answer") }]],
    };
    const h = harness(script, { onPlan: (entries) => plans.push(entries) });
    expect(await opened(h, "old")).toEqual({ sessionId: "old", via: "load", skippedMcpServers: [] });
    expect(sent(h, "session/load")[0]!.params).toEqual({ sessionId: "old", cwd: CWD, mcpServers: [] });
    await until(() => h.client.usage !== undefined, "usage after the response");
    expect(h.events).toEqual([]);
    expect(plans).toEqual([]);
    // state is not history: the command list from the replay is kept
    expect(h.client.commands).toEqual([{ name: "compact", description: "Compact" }]);
    expect(h.client.usage).toEqual({ used: 100, size: 200_000 });

    await h.client.prompt("go");
    const text = h.events.flatMap((e) => (e.type === "message_update" && e.delta.type === "text_delta" ? [e.delta.text] : []));
    expect(text).toEqual(["new answer"]);
    expect(h.problems()).toEqual([]);
  });

  test("neither resume nor load: session/new and a rebind", async () => {
    const h = harness();
    const s = await opened(h, "old");
    expect(s).toMatchObject({ sessionId: "fake-session-1", via: "new", rebound: { from: "old" } });
    expect(s.rebound!.reason).toMatch(/neither resume nor load/);
    expect(methods(h)).toEqual(["initialize", "session/new"]);
  });

  test("a session the agent no longer has: session/new and a rebind", async () => {
    for (const capabilities of [{ resume: true }, { load: true }]) {
      const h = harness({ capabilities, knownSessions: [] });
      const s = await opened(h, "gone");
      expect(s).toMatchObject({ via: "new", sessionId: "fake-session-1", rebound: { from: "gone" } });
      expect(s.rebound!.reason).toMatch(/Session not found/);
      // the muting of a failed load is over
      await h.client.prompt("hi");
      expect(types(h.events)).toContain("message_update");
    }
  });

  test("another resume failure is reported, not replaced by a new session", async () => {
    const h = harness({ capabilities: { resume: true }, authRequired: ["session/resume"] });
    await h.client.initialize();
    await expect(h.client.openSession({ cwd: CWD, sessionId: "old" })).rejects.toBeInstanceOf(AcpAuthRequiredError);
    expect(sent(h, "session/new")).toEqual([]);
  });

  test("a relative folder is refused", async () => {
    const h = harness();
    await h.client.initialize();
    await expect(h.client.openSession({ cwd: "project" })).rejects.toThrow(/absolute/);
  });

  test("MCP servers: stdio always, HTTP and SSE only when the agent can", async () => {
    const servers: McpServerSpec[] = [
      { kind: "http", name: "karsa", url: "http://127.0.0.1:1/x", headers: { Authorization: "Bearer t" } },
      { kind: "sse", name: "events", url: "http://127.0.0.1:1/s", headers: {} },
      { kind: "stdio", name: "local", command: "srv", args: ["--a"], env: { A: "1" } },
    ];
    const no = harness();
    await no.client.initialize();
    const s = await no.client.openSession({ cwd: CWD, mcpServers: servers });
    expect(s.skippedMcpServers).toEqual(["karsa", "events"]);
    expect(sent(no, "session/new")[0]!.params.mcpServers).toEqual([
      { name: "local", command: "srv", args: ["--a"], env: [{ name: "A", value: "1" }] },
    ]);
    expect(no.problems()).toEqual([]);

    const yes = harness({ capabilities: { mcpHttp: true, mcpSse: true, resume: true } });
    await yes.client.initialize();
    const r = await yes.client.openSession({ cwd: CWD, sessionId: "old", mcpServers: servers });
    expect(r.skippedMcpServers).toEqual([]);
    expect(sent(yes, "session/resume")[0]!.params.mcpServers).toEqual([
      { type: "http", name: "karsa", url: "http://127.0.0.1:1/x", headers: [{ name: "Authorization", value: "Bearer t" }] },
      { type: "sse", name: "events", url: "http://127.0.0.1:1/s", headers: [] },
      { name: "local", command: "srv", args: ["--a"], env: [{ name: "A", value: "1" }] },
    ]);
    expect(yes.problems()).toEqual([]);
  });
});

describe("acp client: a prompt", () => {
  const script: FakeAcpScript = {
    prompts: [
      [
        { update: textChunk("Let me ", "m1") },
        { update: textChunk("look.", "m1") },
        { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "ls", name: "Bash", kind: "execute", status: "pending", rawInput: { command: "ls" } } },
        {
          permission: {
            toolCall: { toolCallId: "t1" },
            allowed: [
              { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } },
              { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a.ts" } }] } },
            ],
          },
        },
        { update: textChunk("Done.", "m2") },
      ],
    ],
  };

  test("turns, tools, permission and the end, in the order core uses", async () => {
    const decisions: unknown[] = [];
    const h = harness(script, { onDecision: (d) => decisions.push(d) });
    await opened(h);
    expect(await h.client.prompt("list the files")).toEqual({ stopReason: "end_turn" });
    expect(types(h.events)).toEqual([
      "agent_start",
      "message_start",
      "message_end",
      "turn_start",
      "message_start",
      "message_update",
      "message_update",
      "message_update",
      "message_update",
      "tool_execution_start",
      "tool_execution_update",
      "tool_execution_end",
      "message_end",
      "message_start",
      "message_end",
      "turn_end",
      "turn_start",
      "message_start",
      "message_update",
      "message_end",
      "turn_end",
      "agent_end",
    ]);
    expect(h.events.at(-1)).toEqual({ type: "agent_end", stopReason: "end_turn" });
    expect(h.asks).toHaveLength(1);
    expect(h.asks[0]).toMatchObject({ toolCallId: "t1", tool: "Bash", summary: "ls" });
    expect(h.agent.answers).toEqual([
      { method: "session/request_permission", result: { outcome: { outcome: "selected", optionId: "allow" } } },
    ]);
    expect(decisions).toEqual([{ toolCallId: "t1", name: "Bash", decision: "allow", source: "user" }]);
    expect(sent(h, "session/prompt")[0]!.params).toEqual({
      sessionId: "fake-session-1",
      prompt: [{ type: "text", text: "list the files" }],
    });
    expect(h.problems()).toEqual([]);
  });

  test("a permission request for a call not yet announced announces it first", async () => {
    let seenAtAsk: string[] = [];
    const h: Harness = harness(
      { prompts: [[{ permission: { toolCall: { toolCallId: "p1", title: "rm x", kind: "execute", rawInput: { command: "rm x" } } } }]] },
      {
        ask: async () => {
          seenAtAsk = types(h.events);
          return { outcome: "cancelled" };
        },
      },
    );
    await opened(h);
    await h.client.prompt("x");
    expect(seenAtAsk.at(-1)).toBe("tool_execution_start");
    // and it is closed when the prompt ends
    expect(h.events.find((e) => e.type === "tool_execution_end")).toMatchObject({ toolCallId: "p1", isError: true });
  });

  test("an image goes only to an agent that accepts images", async () => {
    const image = { type: "image" as const, data: "iVBORw0KGgo=", mediaType: "image/png" };
    const h = harness({ capabilities: { image: true } });
    await opened(h);
    await h.client.prompt([{ type: "text", text: "what is this" }, image]);
    expect(sent(h, "session/prompt")[0]!.params.prompt).toEqual([
      { type: "text", text: "what is this" },
      { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
    ]);
    expect(h.problems()).toEqual([]);

    const no = harness();
    await opened(no);
    const result = await no.client.prompt([image]);
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/does not accept images/);
    expect(sent(no, "session/prompt")).toEqual([]);
    expect(types(no.events)).toContain("agent_end");
  });

  test("an agent error is an error result; authentication is a typed error", async () => {
    const failing = harness({ prompts: [[{ error: { code: -32603, message: "model overloaded" } }]] });
    await opened(failing);
    expect(await failing.client.prompt("hi")).toEqual({ stopReason: "error", error: "model overloaded" });
    expect(failing.events.at(-1)).toEqual({ type: "agent_end", stopReason: "error", error: "model overloaded" });

    const h = harness({ authRequired: ["session/prompt"] });
    await opened(h);
    const err = await h.client.prompt("hi").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AcpAuthRequiredError);
    expect((err as AcpAuthRequiredError).authMethods).toEqual([{ id: "fake-login", name: "Fake login" }]);
    expect(h.events.at(-1)).toMatchObject({ type: "agent_end", stopReason: "error", detail: "auth_required" });
  });

  test("session/new that needs a login is the same typed error", async () => {
    const h = harness({ authRequired: ["session/new"] });
    await h.client.initialize();
    await expect(h.client.openSession({ cwd: CWD })).rejects.toBeInstanceOf(AcpAuthRequiredError);
  });

  test("an unknown stop reason is an error", async () => {
    const h = harness({ prompts: [[{ stop: "bored" }]] });
    await opened(h);
    expect((await h.client.prompt("hi")).stopReason).toBe("error");
  });

  test("the agent dying ends the prompt with an error", async () => {
    const h = harness({ prompts: [[{ update: textChunk("partial") }, { exit: 1 }]] });
    await opened(h);
    const result = await h.client.prompt("hi");
    expect(result.stopReason).toBe("error");
    expect(result.error).toMatch(/closed/);
    expect(h.events.at(-1)).toMatchObject({ type: "agent_end", stopReason: "error" });
    await h.client.closed;
  });

  test("one prompt at a time, and none without a session", async () => {
    const h = harness({ prompts: [[{ waitForCancel: true }]] });
    await h.client.initialize();
    await expect(h.client.prompt("early")).rejects.toThrow(/session/);
    await h.client.openSession({ cwd: CWD });
    const first = h.client.prompt("one");
    await expect(h.client.prompt("two")).rejects.toThrow(/already/);
    h.client.cancel();
    await first;
  });
});

describe("acp client: cancel", () => {
  test("session/cancel, cancelled result, unfinished calls closed", async () => {
    const h = harness({
      prompts: [
        [
          { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "sleep", kind: "execute", status: "in_progress" } },
          { waitForCancel: true },
        ],
      ],
    });
    await opened(h);
    const running = h.client.prompt("sleep");
    await until(() => types(h.events).includes("tool_execution_start"), "tool start");
    h.client.cancel();
    expect(await running).toEqual({ stopReason: "cancelled" });
    expect(sent(h, "session/cancel")[0]!.params).toEqual({ sessionId: "fake-session-1" });
    const end = h.events.find((e) => e.type === "tool_execution_end");
    expect(end).toMatchObject({ toolCallId: "t1", isError: true });
    expect(h.events.at(-1)).toEqual({ type: "agent_end", stopReason: "cancelled" });
    expect(h.problems()).toEqual([]);
  });

  test("a pending permission question is answered cancelled, and the ask is aborted", async () => {
    let asked: AbortSignal | undefined;
    const h = harness(
      { prompts: [[{ permission: { toolCall: { toolCallId: "t1", title: "x" } } }, { waitForCancel: true }]] },
      {
        ask: (_req, signal) => {
          asked = signal;
          return new Promise(() => {});
        },
      },
    );
    await opened(h);
    const running = h.client.prompt("x");
    await until(() => asked !== undefined, "ask");
    h.client.cancel();
    expect(await running).toEqual({ stopReason: "cancelled" });
    expect(asked!.aborted).toBe(true);
    expect(h.agent.answers).toEqual([{ method: "session/request_permission", result: { outcome: { outcome: "cancelled" } } }]);
    // the notification goes first, so the agent knows why
    const order = h.written.map((m) => m.method ?? "response");
    expect(order.indexOf("session/cancel")).toBeLessThan(order.lastIndexOf("response"));
  });

  test("a question that arrives after the cancel is not asked", async () => {
    const h = harness({
      prompts: [[{ waitForCancel: true }]],
    });
    await opened(h);
    const running = h.client.prompt("x");
    await tick();
    h.client.cancel();
    // the agent asks anyway, after the cancel was sent
    const answer = await h.agent.connection.request("session/request_permission", {
      sessionId: "fake-session-1",
      toolCall: { toolCallId: "late" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(answer).toEqual({ outcome: { outcome: "cancelled" } });
    expect(h.asks).toEqual([]);
    await running;
  });

  test("a question for another session is not asked", async () => {
    const h = harness();
    await opened(h);
    const answer = await h.agent.connection.request("session/request_permission", {
      sessionId: "someone-else",
      toolCall: { toolCallId: "t" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(answer).toEqual({ outcome: { outcome: "cancelled" } });
    expect(h.asks).toEqual([]);
  });

  test("the estop check denies without asking", async () => {
    const decisions: unknown[] = [];
    const h = harness(
      { prompts: [[{ permission: { toolCall: { toolCallId: "t1", title: "curl x", name: "Bash", kind: "execute" } } }]] },
      {
        estop: (call) => (call.name === "Bash" ? "Emergency stop (network) is active." : undefined),
        onDecision: (d) => decisions.push(d),
      },
    );
    await opened(h);
    await h.client.prompt("x");
    expect(h.asks).toEqual([]);
    expect(h.agent.answers).toEqual([
      { method: "session/request_permission", result: { outcome: { outcome: "selected", optionId: "reject" } } },
    ]);
    expect(decisions).toEqual([
      { toolCallId: "t1", name: "Bash", decision: "deny", source: "rule", reason: "Emergency stop (network) is active." },
    ]);
  });

  test("cancel without a prompt sends nothing", async () => {
    const h = harness();
    await opened(h);
    h.client.cancel();
    await tick();
    expect(sent(h, "session/cancel")).toEqual([]);
  });
});

describe("acp client: what the agent may ask for", () => {
  test("fs, terminal and elicitation requests get MethodNotFound", async () => {
    const h = harness({
      prompts: [
        [
          { request: { method: "fs/read_text_file", params: { path: "/etc/passwd" } } },
          { request: { method: "fs/write_text_file", params: { path: "/tmp/x", content: "y" } } },
          { request: { method: "terminal/create", params: { command: "sh" } } },
          { request: { method: "elicitation/create", params: { mode: "form", message: "?" } } },
          { request: { method: "made/up" } },
        ],
      ],
    });
    await opened(h);
    await h.client.prompt("x");
    expect(h.agent.answers.map((a) => [a.method, a.error?.code])).toEqual([
      ["fs/read_text_file", -32601],
      ["fs/write_text_file", -32601],
      ["terminal/create", -32601],
      ["elicitation/create", -32601],
      ["made/up", -32601],
    ]);
    expect(h.problems()).toEqual([]);
  });

  test("lines that are not protocol are kept apart and never answered", async () => {
    const h = harness({ noise: ["npm warn exec The following package was not found", "{not json", '{"level":"info"}'] });
    await opened(h);
    await h.client.prompt("hi");
    expect(h.noise).toEqual(["npm warn exec The following package was not found", "{not json", '{"level":"info"}']);
    expect(h.written.filter((m) => m.error !== undefined)).toEqual([]);
  });

  test("updates of another session are ignored", async () => {
    const h = harness();
    await opened(h);
    await h.agent.connection.notify("session/update", {
      sessionId: "other",
      update: { sessionUpdate: "usage_update", used: 1, size: 2 },
    });
    await h.agent.connection.notify("auth/status_update", { state: "authenticated" });
    await tick();
    expect(h.client.usage).toBeUndefined();
    expect(h.written.filter((m) => m.error !== undefined)).toEqual([]);
  });
});

describe("acp client: options and close", () => {
  const model = {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "a",
    options: [
      { value: "a", name: "A" },
      { value: "b", name: "B" },
    ],
  };

  test("set_config_option only for an option the agent offers", async () => {
    const h = harness({ configOptions: [structuredClone(model)] });
    await opened(h);
    expect(h.client.configOptions).toEqual([{ id: "model", name: "Model", category: "model", currentValue: "a", options: model.options }]);
    await expect(h.client.setConfigOption("effort", "high")).rejects.toThrow(/does not offer/);
    await expect(h.client.setConfigOption("model", "z")).rejects.toThrow(/does not offer/);
    expect(sent(h, "session/set_config_option")).toEqual([]);
    const after = await h.client.setConfigOption("model", "b");
    expect(after[0]!.currentValue).toBe("b");
    expect(h.client.configOptions[0]!.currentValue).toBe("b");
    expect(sent(h, "session/set_config_option")[0]!.params).toEqual({ sessionId: "fake-session-1", configId: "model", value: "b" });
    expect(h.problems()).toEqual([]);
  });

  test("close asks only an agent that offers session/close", async () => {
    const without = harness();
    await opened(without);
    await without.client.close();
    expect(sent(without, "session/close")).toEqual([]);

    const h = harness({ capabilities: { close: true } });
    await opened(h);
    await h.client.close();
    expect(sent(h, "session/close")[0]!.params).toEqual({ sessionId: "fake-session-1" });
    expect(h.client.sessionId).toBeUndefined();
    await h.client.close();
    expect(sent(h, "session/close")).toHaveLength(1);
    expect(h.problems()).toEqual([]);
  });

  test("close answers an open question as cancelled, and a reopened session starts clean", async () => {
    let asked: AbortSignal | undefined;
    const h = harness(
      { capabilities: { close: true }, afterOpen: [] },
      {
        ask: (_req, signal) => {
          asked = signal;
          return new Promise(() => {});
        },
      },
    );
    await opened(h);
    await h.agent.connection.notify("session/update", {
      sessionId: "fake-session-1",
      update: { sessionUpdate: "usage_update", used: 1, size: 2 },
    });
    // a question outside any prompt
    const answer = h.agent.connection.request("session/request_permission", {
      sessionId: "fake-session-1",
      toolCall: { toolCallId: "bg" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    });
    await until(() => asked !== undefined && h.client.usage !== undefined, "ask");
    await h.client.close();
    expect(await answer).toEqual({ outcome: { outcome: "cancelled" } });
    expect(asked!.aborted).toBe(true);
    await h.client.openSession({ cwd: CWD });
    expect(h.client.usage).toBeUndefined();
  });

  test("close after the agent died does not fail", async () => {
    const h = harness({ capabilities: { close: true } });
    await opened(h);
    h.kill();
    await h.client.closed;
    await h.client.close();
  });

  test("an aborted initialize is cancelled", async () => {
    const h = harness();
    await expect(h.client.initialize(AbortSignal.abort())).rejects.toThrow(/cancelled/);
  });
});

describe("acp client: guardrails", () => {
  test("no systemPrompt, no _meta, no authenticate, in anything it sends", async () => {
    const h = harness({
      capabilities: { resume: true, close: true, authStatus: true },
      configOptions: [
        { id: "model", name: "Model", type: "select", currentValue: "a", options: [{ value: "a", name: "A" }] },
      ],
      prompts: [
        [
          { update: { sessionUpdate: "tool_call", toolCallId: "t", title: "x", _meta: { claudeCode: { toolName: "Bash" } } } },
          { permission: { toolCall: { toolCallId: "t", _meta: { secret: 1 } } } },
        ],
      ],
    });
    await h.client.initialize();
    await h.client.authStatus();
    await h.client.openSession({ cwd: CWD });
    await h.client.prompt("hi");
    await h.client.setConfigOption("model", "a");
    await h.client.close();
    await h.client.openSession({ cwd: CWD, sessionId: "old" });
    for (const msg of h.written) {
      expect([...keysOf(msg)].filter((k) => k === "_meta" || k === "systemPrompt")).toEqual([]);
      expect(msg.method).not.toBe("authenticate");
    }
    expect(h.problems()).toEqual([]);
    const source = await Bun.file(join(import.meta.dir, "../../src/acp/client.ts")).text();
    expect(source).not.toMatch(/["']authenticate["']/);
  });

  test("the schema check is not vacuous", () => {
    expect(validate("InitializeRequest", {})).not.toEqual([]);
    expect(validate("RequestPermissionResponse", { outcome: { outcome: "selected" } })).not.toEqual([]);
    expect(validate("NewSessionRequest", { cwd: "/x", mcpServers: [{ type: "http", name: "a" }] })).not.toEqual([]);
  });

  test("the Claude ACP package is only ever named with its pinned version, and is not a dependency", async () => {
    const root = join(import.meta.dir, "../..");
    const pkg = (await Bun.file(join(root, "package.json")).json()) as Record<string, Record<string, string> | undefined>;
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      expect(Object.keys(pkg[field] ?? {}).filter((n) => n.includes("claude-agent-acp"))).toEqual([]);
    }
    for await (const file of new Bun.Glob("src/**/*.ts").scan({ cwd: root })) {
      const source = await Bun.file(join(root, file)).text();
      for (const match of source.matchAll(/claude-agent-acp(@[\w.-]+)?/g)) expect(match[1]).toBe("@0.119.2");
    }
  });
});
