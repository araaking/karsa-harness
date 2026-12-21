// The ACP server logic against a fake SessionHost (no Karsa session behind it).

import { describe, expect, test } from "bun:test";
import {
  createAcpServer,
  DEFAULT_PAGE_SIZE,
  sessionNotFound,
  type AcpServer,
  type HostSession,
  type OpenParams,
  type SessionHost,
  type SessionSummary,
} from "../../src/acp";
import type { AgentListener, ConversationItem, PromptResult } from "../../src/core";
import { AcpPeer, tick, until } from "./helpers";

class FakeAgent {
  listeners = new Set<AgentListener>();
  prompts: string[] = [];
  aborted = 0;
  cost: number | undefined = undefined;
  lastCallUsage = undefined;
  /** What `prompt` does; default: answer end_turn at once. */
  behaviour: (text: string, agent: FakeAgent) => Promise<PromptResult> = async () => ({ stopReason: "end_turn" });
  subscribe(l: AgentListener) {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }
  abort() {
    this.aborted++;
    this.onAbort?.();
  }
  onAbort?: () => void;
  prompt(text: string) {
    this.prompts.push(text);
    return this.behaviour(text, this);
  }
  async emit(event: Parameters<AgentListener>[0]) {
    for (const l of [...this.listeners]) await l(event);
  }
}

class FakeHost implements SessionHost {
  sessions: { session: HostSession; agent: FakeAgent; params: OpenParams }[] = [];
  closeLog: string[] = [];
  closeDelayMs = 0;
  stored = new Map<string, ConversationItem[]>();
  delete?: (sessionId: string) => Promise<void>;
  listCalls: { cwd?: string; offset: number; limit: number }[] = [];
  all: SessionSummary[] = [];
  private n = 0;

  private make(id: string, params: OpenParams): HostSession {
    const agent = new FakeAgent();
    const host = this;
    const session: HostSession = {
      id,
      agent,
      tools: [],
      contextWindow: undefined,
      // A capable host: modes/models switching exists (the server advertises blocks only then).
      setMode(mode) {
        session.mode = mode;
      },
      setModel(modelId) {
        session.model = modelId;
      },
      async close() {
        host.closeLog.push(`start:${id}`);
        await tick(host.closeDelayMs);
        host.closeLog.push(`end:${id}`);
      },
    };
    this.sessions.push({ session, agent, params });
    return session;
  }
  async create(params: OpenParams) {
    return this.make(`s${++this.n}`, params);
  }
  async open(sessionId: string, params: OpenParams) {
    const conversation = this.stored.get(sessionId);
    if (!conversation) throw sessionNotFound(sessionId);
    return { session: this.make(sessionId, params), conversation };
  }
  async readConversation(sessionId: string) {
    const c = this.stored.get(sessionId);
    if (!c) throw sessionNotFound(sessionId);
    return c;
  }
  async list(p: { cwd?: string; offset: number; limit: number }) {
    this.listCalls.push(p);
    const rows = this.all.filter((s) => p.cwd === undefined || s.cwd === p.cwd);
    return { sessions: rows.slice(p.offset, p.offset + p.limit), hasMore: rows.length > p.offset + p.limit };
  }
}

const CWD = process.platform === "win32" ? "C:\\work" : "/work";

function boot(host = new FakeHost(), over: { redact?: (s: string) => string; pageSize?: number; maxImageBytes?: number } = {}) {
  const peer = new AcpPeer();
  const lines = (async function* () {
    for await (const chunk of peer.stdin) {
      for (const l of String(chunk).split("\n")) if (l !== "") yield l;
    }
  })();
  const diagnostics: string[] = [];
  const server: AcpServer = createAcpServer({
    lines,
    write: (l) => void peer.stdout.write(`${l}\n`),
    host,
    agentInfo: { name: "karsa", title: "Karsa", version: "9.9.9" },
    onDiagnostic: (m) => diagnostics.push(m),
    ...over,
  });
  const done = server.run();
  return { peer, host, server, done, diagnostics };
}

async function ready(over: Parameters<typeof boot>[1] = {}, host = new FakeHost()) {
  const b = boot(host, over);
  await b.peer.call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true } });
  return b;
}

describe("server: initialize", () => {
  test("records the client's capabilities and answers with ours; agentInfo is passed through", async () => {
    const b = boot();
    expect(b.server.clientCapabilities).toBeUndefined();
    const res = await b.peer.call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true }, clientInfo: { name: "x", version: "1" } });
    expect(res.agentInfo).toEqual({ name: "karsa", title: "Karsa", version: "9.9.9" });
    expect(b.server.clientCapabilities).toEqual({ fs: { readTextFile: true }, terminal: true });
    b.peer.end();
    await b.done;
  });

  test("capabilities that are absent or not objects are treated as none", async () => {
    const b = boot();
    await b.peer.call("initialize", { protocolVersion: 1, clientCapabilities: [1] });
    expect(b.server.clientCapabilities).toEqual({});
    b.peer.end();
    await b.done;
  });

  test("session methods before initialize are -32600 and do not reach the host", async () => {
    const b = boot();
    for (const method of ["session/new", "session/prompt", "session/list", "session/close", "whatever"]) {
      expect((await b.peer.request(method, {})).error!.code).toBe(-32600);
    }
    expect(b.host.sessions).toEqual([]);
    b.peer.end();
    await b.done;
  });
});

describe("server: sessions", () => {
  test("session/new gives the host the cwd and the parsed MCP servers; the id comes from the host", async () => {
    const b = await ready();
    const res = await b.peer.call("session/new", {
      cwd: CWD,
      mcpServers: [
        { name: "a", command: "x", args: [], env: [] },
        { type: "sse", name: "b", url: "http://x", headers: [] },
      ],
      _meta: { anything: 1 },
      unknownField: true,
    });
    expect(res).toEqual({
      sessionId: "s1",
      modes: {
        availableModes: [
          { id: "minimal", name: "Minimal (read-only)" },
          { id: "standard", name: "Standard" },
          { id: "parallel", name: "Parallel" },
        ],
        currentModeId: "standard",
      },
      configOptions: [
        {
          id: "mode",
          name: "Mode",
          type: "enum",
          currentValue: "standard",
          options: [
            { value: "minimal", name: "Minimal (read-only)" },
            { value: "standard", name: "Standard" },
            { value: "parallel", name: "Parallel" },
          ],
        },
        {
          id: "thinking",
          name: "Show thinking",
          type: "enum",
          currentValue: "off",
          options: [
            { value: "off", name: "Off" },
            { value: "on", name: "On" },
          ],
        },
      ],
    });
    expect(b.host.sessions[0]!.params.cwd).toBe(CWD);
    expect(b.host.sessions[0]!.params.mcpServers).toEqual([
      { kind: "stdio", name: "a", command: "x", args: [], env: {} },
      { kind: "sse", name: "b", url: "http://x", headers: {} },
    ]);
    b.peer.end();
    await b.done;
  });

  test("a host failure becomes -32603 with its message, and nothing is registered", async () => {
    const host = new FakeHost();
    host.create = async () => {
      throw new Error("could not start");
    };
    const b = await ready({}, host);
    const res = await b.peer.request("session/new", { cwd: CWD, mcpServers: [] });
    expect(res.error).toMatchObject({ code: -32603, message: "could not start" });
    expect((await b.peer.request("session/prompt", { sessionId: "s1", prompt: [{ type: "text", text: "x" }] })).error!.code).toBe(-32002);
    b.peer.end();
    await b.done;
  });

  test("load replays through the host's conversation and answers {} after the updates; resume sends none", async () => {
    const host = new FakeHost();
    host.stored.set("old", [
      { kind: "user", text: "hi" },
      { kind: "assistant_text", text: "hello" },
    ]);
    const b = await ready({}, host);
    const loaded = await b.peer.call("session/load", { sessionId: "old", cwd: CWD, mcpServers: [] });
    expect(loaded.modes.currentModeId).toBe("standard");
    expect(b.peer.updates("old").map((u) => u.sessionUpdate)).toEqual(["user_message_chunk", "agent_message_chunk"]);
    host.stored.set("older", [{ kind: "user", text: "x" }]);
    const resumed = await b.peer.call("session/resume", { sessionId: "older", cwd: CWD, mcpServers: [] });
    expect(resumed.modes.currentModeId).toBe("standard");
    expect(b.peer.updates("older")).toEqual([]);
    b.peer.end();
    await b.done;
  });

  test("an already open session is reused: not opened twice; different cwd -32602; busy -32600", async () => {
    const host = new FakeHost();
    host.stored.set("old", [{ kind: "user", text: "hi" }]);
    const b = await ready({}, host);
    await b.peer.call("session/resume", { sessionId: "old", cwd: CWD, mcpServers: [] });
    const again = await b.peer.call("session/resume", { sessionId: "old", cwd: CWD, mcpServers: [] });
    expect(again.modes.currentModeId).toBe("standard");
    expect(host.sessions).toHaveLength(1);
    expect((await b.peer.request("session/resume", { sessionId: "old", cwd: `${CWD}2`, mcpServers: [] })).error!.code).toBe(-32602);

    const agent = host.sessions[0]!.agent;
    let finish!: () => void;
    agent.behaviour = () => new Promise((r) => (finish = () => r({ stopReason: "cancelled" })));
    agent.onAbort = () => finish();
    void b.peer.request("session/prompt", { sessionId: "old", prompt: [{ type: "text", text: "go" }] });
    await until(() => agent.prompts.length === 1, "prompt started");
    expect((await b.peer.request("session/load", { sessionId: "old", cwd: CWD, mcpServers: [] })).error!.code).toBe(-32600);
    b.peer.notify("session/cancel", { sessionId: "old" });
    await until(() => agent.aborted === 1, "the abort");
    b.peer.end();
    await b.done;
  });

  test("two loads of the same unopened session at once: the second is refused", async () => {
    const host = new FakeHost();
    host.stored.set("old", []);
    const open = host.open.bind(host);
    host.open = async (id, p) => {
      await tick(30);
      return open(id, p);
    };
    const b = await ready({}, host);
    const first = b.peer.request("session/resume", { sessionId: "old", cwd: CWD, mcpServers: [] });
    const second = await b.peer.request("session/resume", { sessionId: "old", cwd: CWD, mcpServers: [] });
    expect(second.error!.code).toBe(-32600);
    expect((await first).result.modes.currentModeId).toBe("standard");
    expect(host.sessions).toHaveLength(1);
    b.peer.end();
    await b.done;
  });
});

describe("server: prompt", () => {
  test("the image size limit comes from the wiring (provider), default the strictest", async () => {
    const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(6 * 1024 * 1024)]).toString("base64");
    const prompt = [{ type: "text", text: "look" }, { type: "image", data: big, mimeType: "image/png" }];
    const strict = await ready();
    const s1 = await strict.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const refused = await strict.peer.request("session/prompt", { sessionId: s1.sessionId, prompt });
    expect(refused.error?.message).toMatch(/limit is 5\.0 MB/);
    strict.peer.end();
    await strict.done;

    const roomy = await ready({ maxImageBytes: 20 * 1024 * 1024 });
    const s2 = await roomy.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const accepted = await roomy.peer.request("session/prompt", { sessionId: s2.sessionId, prompt });
    expect(accepted.error).toBeUndefined();
    expect(accepted.result).toEqual({ stopReason: "end_turn" });
    roomy.peer.end();
    await roomy.done;
  });

  test("the prompt text reaches the agent; the answer is the stop reason; extra fields are ignored", async () => {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const agent = b.host.sessions[0]!.agent;
    agent.behaviour = async () => ({ stopReason: "max_turn_requests", detail: "max_cost" });
    const res = await b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "do it", _meta: { x: 1 } }], _meta: { traceparent: "t" }, extra: 1 });
    expect(res.result).toEqual({ stopReason: "max_turn_requests" });
    expect(agent.prompts).toEqual(["do it"]);
    b.peer.end();
    await b.done;
  });

  test("an error stop reason is -32603 with the redacted text; a throw is too, unless it came from a cancel", async () => {
    const b = await ready({ redact: (s) => s.replace("SECRET", "***") });
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const agent = b.host.sessions[0]!.agent;
    const ask = () => b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });

    agent.behaviour = async () => ({ stopReason: "error", error: "bad key SECRET" });
    expect((await ask()).error).toMatchObject({ code: -32603, message: "bad key ***" });
    agent.behaviour = async () => {
      throw new Error("kaboom SECRET");
    };
    expect((await ask()).error).toMatchObject({ code: -32603, message: "kaboom ***" });
    agent.behaviour = async () => ({ stopReason: "error" });
    expect((await ask()).error!.message).toBe("The model call failed.");

    // a failure caused by our own abort is a cancellation
    let fail!: (r: PromptResult) => void;
    agent.behaviour = () => new Promise((r) => (fail = r));
    agent.onAbort = () => fail({ stopReason: "error", error: "aborted: network down" });
    const p = ask();
    await until(() => agent.prompts.length === 4, "fourth prompt");
    b.peer.notify("session/cancel", { sessionId });
    expect((await p).result).toEqual({ stopReason: "cancelled" });

    agent.onAbort = undefined;
    let rejectIt!: (e: Error) => void;
    agent.behaviour = () => new Promise((_r, rej) => (rejectIt = rej));
    agent.onAbort = () => rejectIt(new Error("AbortError"));
    const p2 = ask();
    await until(() => agent.prompts.length === 5, "fifth prompt");
    b.peer.notify("session/cancel", { sessionId });
    expect((await p2).result).toEqual({ stopReason: "cancelled" });
    b.peer.end();
    await b.done;
  });

  test("session/cancel sent as a request is answered {}", async () => {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    expect(await b.peer.call("session/cancel", { sessionId })).toEqual({});
    b.peer.end();
    await b.done;
  });

  test("unknown notifications (including extension ones) are ignored without a reply", async () => {
    const b = await ready();
    b.peer.notify("_vendor/anything", { a: 1 });
    b.peer.notify("session/surprise", {});
    await tick(30);
    expect(b.peer.messages.filter((m) => m.id === undefined && m.method === undefined)).toEqual([]);
    expect(b.peer.messages.filter((m) => m.error)).toEqual([]);
    b.peer.end();
    await b.done;
  });
});

describe("server: list", () => {
  const sessions = (n: number): SessionSummary[] =>
    Array.from({ length: n }, (_, i) => ({ sessionId: `id${i}`, cwd: CWD, title: `t${i}`, updatedAt: new Date(1_700_000_000_000 - i * 1000).toISOString() }));

  test("pages of the configured size with an opaque cursor, until nextCursor is absent", async () => {
    const host = new FakeHost();
    host.all = sessions(7);
    const b = await ready({ pageSize: 3 }, host);
    const p1 = await b.peer.call("session/list", {});
    expect(p1.sessions.map((s: any) => s.sessionId)).toEqual(["id0", "id1", "id2"]);
    expect(typeof p1.nextCursor).toBe("string");
    const p2 = await b.peer.call("session/list", { cursor: p1.nextCursor });
    expect(p2.sessions.map((s: any) => s.sessionId)).toEqual(["id3", "id4", "id5"]);
    const p3 = await b.peer.call("session/list", { cursor: p2.nextCursor });
    expect(p3.sessions.map((s: any) => s.sessionId)).toEqual(["id6"]);
    expect(p3.nextCursor).toBeUndefined();
    expect("nextCursor" in p3).toBe(false);
    expect(host.listCalls.map((c) => [c.offset, c.limit])).toEqual([[0, 3], [3, 3], [6, 3]]);
    b.peer.end();
    await b.done;
  });

  test("the default page size is DEFAULT_PAGE_SIZE; cwd is passed through; a bad cursor is -32602", async () => {
    const host = new FakeHost();
    host.all = sessions(DEFAULT_PAGE_SIZE + 2);
    const b = await ready({}, host);
    const first = await b.peer.call("session/list", { cwd: CWD });
    expect(first.sessions).toHaveLength(DEFAULT_PAGE_SIZE);
    expect(first.nextCursor).toBeDefined();
    expect(host.listCalls[0]).toEqual({ cwd: CWD, offset: 0, limit: DEFAULT_PAGE_SIZE });
    expect((await b.peer.request("session/list", { cursor: "not-a-cursor" })).error!.code).toBe(-32602);
    expect((await b.peer.request("session/list", { cursor: 5 })).error!.code).toBe(-32602);
    b.peer.end();
    await b.done;
  });
});

describe("server: closing", () => {
  test("session/close answers before the host has finished closing, and is idempotent", async () => {
    const host = new FakeHost();
    host.closeDelayMs = 80;
    const b = await ready({}, host);
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    expect(await b.peer.call("session/close", { sessionId })).toEqual({});
    expect(host.closeLog).toEqual(["start:s1"].slice(0, host.closeLog.length)); // started at most, not ended
    expect(host.closeLog).not.toContain("end:s1");
    expect(await b.peer.call("session/close", { sessionId })).toEqual({});
    b.peer.end();
    await b.done;
    expect(host.closeLog).toEqual(["start:s1", "end:s1"]); // closed once, and the run waited for it
  });

  test("a close waits for the running prompt to finish before the host closes", async () => {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const agent = b.host.sessions[0]!.agent;
    let finish!: () => void;
    agent.behaviour = () => new Promise((r) => (finish = () => r({ stopReason: "cancelled" })));
    const p = b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });
    await until(() => agent.prompts.length === 1, "prompt started");
    await b.peer.call("session/close", { sessionId });
    expect(agent.aborted).toBe(1);
    await tick(30);
    expect(b.host.closeLog).toEqual([]);
    finish();
    expect((await p).result).toEqual({ stopReason: "cancelled" });
    await until(() => b.host.closeLog.includes("end:s1"), "host close");
    b.peer.end();
    await b.done;
  });

  test("when the input ends, every session is closed IN PARALLEL and the run waits for all of them", async () => {
    const host = new FakeHost();
    host.closeDelayMs = 60;
    const b = await ready({}, host);
    for (let i = 0; i < 3; i++) await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    b.peer.end();
    await b.done;
    // all three started before the first one ended
    const firstEnd = host.closeLog.findIndex((l) => l.startsWith("end:"));
    expect(host.closeLog.slice(0, firstEnd).filter((l) => l.startsWith("start:"))).toHaveLength(3);
    expect(host.closeLog.filter((l) => l.startsWith("end:"))).toHaveLength(3);
  });

  test("a host close that throws is only a diagnostic", async () => {
    const host = new FakeHost();
    const b = await ready({}, host);
    await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    host.sessions[0]!.session.close = async () => {
      throw new Error("close failed");
    };
    b.peer.end();
    await b.done;
    expect(b.diagnostics.some((d) => d.includes("close failed"))).toBe(true);
  });

  test("a prompt still running when the input ends is cancelled and answered before the run ends", async () => {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const agent = b.host.sessions[0]!.agent;
    let finish!: () => void;
    agent.behaviour = () => new Promise((r) => (finish = () => r({ stopReason: "cancelled" })));
    agent.onAbort = () => finish();
    void b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] });
    await until(() => agent.prompts.length === 1, "prompt started");
    b.peer.end();
    await b.done;
    expect(agent.aborted).toBe(1);
    expect(b.peer.messages.some((m) => m.result?.stopReason === "cancelled")).toBe(true);
  });
});

describe("server: mode, model, config options, delete, authenticate", () => {
  async function withCapableSession() {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const session = b.host.sessions[0]!.session;
    const calls: string[] = [];
    session.mode = "standard";
    session.model = "model-a";
    session.availableModels = [{ modelId: "model-a" }, { modelId: "model-b", name: "Model B" }];
    session.setMode = (m) => {
      calls.push(`mode:${m}`);
      session.mode = m;
    };
    session.setModel = (m) => {
      calls.push(`model:${m}`);
      session.model = m;
    };
    session.setShowThinking = (on) => {
      calls.push(`thinking:${on ? "on" : "off"}`);
    };
    return { b, sessionId, calls };
  }

  test("authenticate is a no-op success (no auth methods advertised)", async () => {
    const b = await ready();
    expect(await b.peer.call("authenticate", {})).toEqual({});
    b.peer.end();
    await b.done;
  });

  test("session/set_mode applies and notifies current_mode_update; unknown modes are -32602", async () => {
    const { b, sessionId, calls } = await withCapableSession();
    expect(await b.peer.call("session/set_mode", { sessionId, modeId: "parallel" })).toEqual({});
    expect(calls).toEqual(["mode:parallel"]);
    expect(b.peer.updates(sessionId).at(-1)).toMatchObject({ sessionUpdate: "current_mode_update", currentModeId: "parallel" });
    expect((await b.peer.request("session/set_mode", { sessionId, modeId: "turbo" })).error!.code).toBe(-32602);
    expect((await b.peer.request("session/set_mode", { modeId: "minimal" })).error!.code).toBe(-32602);
    b.peer.end();
    await b.done;
  });

  test("session/set_model applies and notifies; an unavailable model is -32602", async () => {
    const { b, sessionId, calls } = await withCapableSession();
    expect(await b.peer.call("session/set_model", { sessionId, modelId: "model-b" })).toEqual({});
    expect(calls).toEqual(["model:model-b"]);
    expect(b.peer.updates(sessionId).at(-1)).toMatchObject({ sessionUpdate: "current_model_update", currentModelId: "model-b" });
    expect((await b.peer.request("session/set_model", { sessionId, modelId: "nope" })).error!.code).toBe(-32602);
    b.peer.end();
    await b.done;
  });

  test("set_config_option routes mode/model/thinking and answers the updated options", async () => {
    const { b, sessionId, calls } = await withCapableSession();
    const res = await b.peer.call("session/set_config_option", { sessionId, configId: "thinking", value: "on" });
    expect(calls).toEqual(["thinking:on"]);
    const thinking = res.configOptions.find((o: { id: string }) => o.id === "thinking");
    expect(thinking.currentValue).toBe("on");
    const byMode = await b.peer.call("session/set_config_option", { sessionId, configId: "mode", value: "minimal" });
    expect(calls).toContain("mode:minimal");
    expect(byMode.configOptions.find((o: { id: string }) => o.id === "mode").currentValue).toBe("minimal");
    expect((await b.peer.request("session/set_config_option", { sessionId, configId: "nope", value: "x" })).error!.code).toBe(-32602);
    expect((await b.peer.request("session/set_config_option", { sessionId, configId: "thinking", value: "yes" })).error!.code).toBe(-32602);
    b.peer.end();
    await b.done;
  });

  test("session/delete closes the session and calls the host delete; unknown ids go to the host", async () => {
    const { b, sessionId } = await withCapableSession();
    const deleted: string[] = [];
    b.host.delete = async (id) => {
      deleted.push(id);
    };
    expect(await b.peer.call("session/delete", { sessionId })).toEqual({});
    expect(deleted).toEqual([sessionId]);
    expect(b.host.closeLog).toContain(`start:${sessionId}`);
    expect((await b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "x" }] })).error!.code).toBe(-32002);
    // Not open: the host decides (here: accepts anything).
    expect(await b.peer.call("session/delete", { sessionId: "ghost" })).toEqual({});
    expect(deleted).toEqual([sessionId, "ghost"]);
    b.peer.end();
    await b.done;
  });

  test("delete without host support is -32601", async () => {
    const b = await ready();
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    expect((await b.peer.request("session/delete", { sessionId })).error!.code).toBe(-32601);
    b.peer.end();
    await b.done;
  });
});

describe("server: a close that is still running", () => {
  test("session/load of the same id waits for it", async () => {
    const host = new FakeHost();
    host.closeDelayMs = 80;
    host.stored.set("old", []);
    const b = await ready({}, host);
    await b.peer.call("session/load", { sessionId: "old", cwd: CWD, mcpServers: [] });
    await b.peer.call("session/close", { sessionId: "old" });
    await b.peer.call("session/load", { sessionId: "old", cwd: CWD, mcpServers: [] });
    expect(host.closeLog).toEqual(["start:old", "end:old"]);
    expect(host.sessions).toHaveLength(2);
    b.peer.end();
    await b.done;
  });
});

describe("server: list with unreadable logs", () => {
  test("the cursor moves by the page size, so nothing is listed twice", async () => {
    const host = new FakeHost();
    // The second entry of the first page cannot be read, so the host leaves it out.
    const rows = ["a", "b", "c", "d"].map((sessionId) => ({ sessionId, cwd: CWD }));
    host.list = async (p) => ({
      sessions: rows.slice(p.offset, p.offset + p.limit).filter((s) => s.sessionId !== "b"),
      hasMore: rows.length > p.offset + p.limit,
    });
    const b = await ready({ pageSize: 2 }, host);
    const p1 = await b.peer.call("session/list", {});
    const p2 = await b.peer.call("session/list", { cursor: p1.nextCursor });
    expect([...p1.sessions, ...p2.sessions].map((s: any) => s.sessionId)).toEqual(["a", "c", "d"]);
    expect(p2.nextCursor).toBeUndefined();
    b.peer.end();
    await b.done;
  });
});

describe("server: cancel while a slash command expands", () => {
  test("the prompt ends as cancelled and never reaches the model", async () => {
    const host = new FakeHost();
    const b = await ready({}, host);
    const { sessionId } = await b.peer.call("session/new", { cwd: CWD, mcpServers: [] });
    const { session, agent } = host.sessions[0]!;
    let finish!: () => void;
    let expanding = false;
    session.dispatchLine = async () => {
      expanding = true;
      await new Promise<void>((r) => (finish = r));
      return { kind: "prompt", text: "expanded" };
    };
    const reply = b.peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "/review" }] });
    await until(() => expanding, "the command to expand");
    b.peer.notify("session/cancel", { sessionId });
    await until(() => agent.aborted > 0, "the cancel");
    finish();
    expect((await reply).result).toEqual({ stopReason: "cancelled" });
    expect(agent.prompts).toEqual([]);
    b.peer.end();
    await b.done;
  });
});
