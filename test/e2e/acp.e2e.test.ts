// End-to-end for v0.3: the REAL `karsa acp` as a subprocess, an ACP client on its stdin/stdout, and the
// scripted fake of the OpenAI streaming endpoint as the model. Memory is off (provider "none").
// Proves: a whole turn with a permission round trip, stdout carries nothing but JSON-RPC (also with a
// background review, warnings and a broken config), end of input exits 0 and leaves no process behind.

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AcpProcClient } from "./acp-client";
import { startKarsa, type KarsaProcess } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, type Fixture } from "./support";
import type { ScriptedResponse } from "./fake-openai";
import { unframe } from "../support/mcp-frame";
import { serverState, STATEFUL_SERVER } from "../support/mcp-state";

const TIMEOUT = 90_000;
const FAKE_MCP = join(import.meta.dir, "..", "mcp", "fake-server.ts");

let fx: Fixture | undefined;
let live: { proc: KarsaProcess; client: AcpProcClient }[] = [];
afterEach(async () => {
  for (const l of live) {
    l.client.close();
    l.proc.kill();
  }
  live = [];
  await fx?.cleanup();
  fx = undefined;
});

function spawn(f: Fixture, env: Record<string, string> = { [KEY_NAME]: KEY_VALUE }) {
  const proc = startKarsa(["acp"], { karsaHome: f.home, cwd: f.proj, memory: "none", env, timeoutMs: 80_000 });
  const client = new AcpProcClient(proc);
  live.push({ proc, client });
  return { proc, client };
}

const init = (c: AcpProcClient) => c.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
const allowOnce = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("e2e v0.3: karsa acp", () => {
  test(
    "1. a whole turn: initialize, session/new, prompt with a `write` permission round trip, end_turn, EOF exits 0; stdout is only JSON-RPC",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_w1", name: "write", args: { path: "hello.txt", content: "Halo dunia, kopi é 日本語\n" } }] },
        { text: "I wrote hello.txt." },
      ]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      client.handlers["session/request_permission"] = allowOnce;

      const hello = await init(client);
      expect(hello.protocolVersion).toBe(1);
      expect(hello.agentInfo.name).toBe("karsa");
      const { sessionId } = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      expect(typeof sessionId).toBe("string");

      const res = await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "tulis hello.txt, ya — açaí 日本語" }] });
      expect(res.result).toEqual({ stopReason: "end_turn" });
      expect(readFileSync(join(fx.proj, "hello.txt"), "utf8")).toBe("Halo dunia, kopi é 日本語\n");

      const q = client.messages.find((m) => m.method === "session/request_permission")!;
      expect(q.params.toolCall).toMatchObject({ toolCallId: "call_w1", kind: "edit" });
      expect(q.params.options.map((o: any) => o.optionId)).toEqual(["allow_once", "allow_always", "allow_session", "reject_once"]);
      const statuses = client.updates().filter((u) => u.toolCallId === "call_w1").map((u) => u.status ?? "-");
      expect(statuses).toEqual(["pending", "-", "in_progress", "completed"]);
      expect(client.updates().map((u) => u.sessionUpdate)).toContain("agent_message_chunk");
      expect(client.updates().map((u) => u.sessionUpdate)).toContain("usage_update");
      // the request to the model carried the tool result, and non-ASCII text survived stdin and stdout
      expect(fx.fake.requests).toHaveLength(2);
      expect(JSON.stringify(fx.fake.requests[0]!.body.messages)).toContain("açaí 日本語");
      expect(JSON.stringify(client.messages)).toContain("kopi é 日本語");

      proc.endInput();
      expect(await proc.exited).toBe(0);
      client.close();
      // every line of stdout was a valid JSON-RPC message, and the key never appeared anywhere
      expect(client.badLines).toEqual([]);
      expect(proc.stdoutLines.length).toBeGreaterThan(5);
      expect(proc.stdoutLines.join("\n")).not.toContain(KEY_VALUE);
      expect(proc.stderr()).not.toContain(KEY_VALUE);
    },
    TIMEOUT,
  );

  test(
    "2. a rejected permission leaves the file unwritten; the model is told",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_w1", name: "write", args: { path: "no.txt", content: "x" } }] },
        { text: "Understood, I will not write it." },
      ]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      client.handlers["session/request_permission"] = () => ({ outcome: { outcome: "selected", optionId: "reject_once" } });
      await init(client);
      const { sessionId } = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      expect((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "write no.txt" }] })).result).toEqual({ stopReason: "end_turn" });
      expect(existsSync(join(fx.proj, "no.txt"))).toBe(false);
      expect(client.updates().filter((u) => u.toolCallId === "call_w1").map((u) => u.status ?? "-")).toEqual(["pending", "-", "failed"]);
      const toolMsg = fx.fake.requests[1]!.body.messages.find((m) => m.role === "tool");
      expect(toolMsg?.content).toContain("rejected");
      proc.endInput();
      expect(await proc.exited).toBe(0);
      expect(client.badLines).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "3. an MCP server from the client works, and nothing of it survives the end of input",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_m1", name: "mcp__fake__who", args: {} }] },
        { text: "It ran." },
      ]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      client.handlers["session/request_permission"] = allowOnce;
      await init(client);
      const { sessionId } = await client.call("session/new", {
        cwd: fx.proj,
        mcpServers: [{ name: "fake", command: process.execPath, args: [FAKE_MCP], env: [] }],
      });
      expect((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "who are you" }] })).result).toEqual({ stopReason: "end_turn" });
      expect(fx.fake.requests[0]!.body.tools!.map((t) => t.function.name)).toContain("mcp__fake__who");
      const done = client.updates().find((u) => u.toolCallId === "call_m1" && u.status === "completed")!;
      const pid = JSON.parse(unframe(done.content[0].content.text)).pid as number;
      expect(alive(pid)).toBe(true);

      proc.endInput();
      expect(await proc.exited).toBe(0);
      expect(client.badLines).toEqual([]);
      // the MCP server is gone (poll briefly: the process table can lag a moment)
      const start = Date.now();
      while (alive(pid) && Date.now() - start < 8000) await new Promise((r) => setTimeout(r, 50));
      expect(alive(pid)).toBe(false);
    },
    TIMEOUT,
  );

  test(
    "an MCP server that is restarted mid-session: stdout stays JSON-RPC only, and its resources still work (F1-19)",
    async () => {
      fx = makeFixture([
        { toolCalls: [{ id: "call_c1", name: "mcp__fake__crash", args: {} }] },
        { toolCalls: [{ id: "call_r1", name: "mcp_resource_list", args: {} }] },
        { text: "Done." },
      ]);
      fx.writeConfig("none");
      // The restarted server no longer advertises resources, which the MCP SDK logs at debug level.
      const state = await serverState();
      const { proc, client } = spawn(fx);
      client.handlers["session/request_permission"] = allowOnce;
      try {
        await init(client);
        const { sessionId } = await client.call("session/new", {
          cwd: fx.proj,
          mcpServers: [{ name: "fake", command: process.execPath, args: [STATEFUL_SERVER, state.dir, "--resources", "--caps-once"], env: [] }],
        });
        expect((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "crash it" }] })).result).toEqual({ stopReason: "end_turn" });
        expect(state.pids()).toHaveLength(2);
        expect(client.updates().find((u) => u.toolCallId === "call_r1" && u.status === "completed")).toBeDefined();
        proc.endInput();
        expect(await proc.exited).toBe(0);
        // Every line of stdout parsed as a JSON-RPC message.
        expect(client.badLines).toEqual([]);
        expect(state.pids().filter(alive)).toEqual([]);
      } finally {
        await state.cleanup();
      }
    },
    TIMEOUT,
  );

  test(
    "4. cancel during a model call that never answers: cancelled, and end of input still exits 0 quickly",
    async () => {
      fx = makeFixture([{ hang: true }]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      await init(client);
      const { sessionId } = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      const p = client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hang" }] });
      await proc.waitFor(() => fx!.fake.requests.length === 1, "the model request");
      client.notify("session/cancel", { sessionId });
      expect((await p).result).toEqual({ stopReason: "cancelled" });

      proc.endInput();
      expect(await proc.exited).toBe(0);
      expect(client.badLines).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "4b. end of input while a prompt is running cancels it, answers it, and exits 0",
    async () => {
      fx = makeFixture([{ hang: true }]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      await init(client);
      const { sessionId } = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      void client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hang" }] });
      await proc.waitFor(() => fx!.fake.requests.length === 1, "the model request");
      proc.endInput();
      expect(await proc.exited).toBe(0);
      client.close();
      expect(client.messages.some((m) => m.result?.stopReason === "cancelled")).toBe(true);
      expect(client.badLines).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "5. the background review at close runs; its notice and the wait message go to stderr, never stdout; the process exits 0",
    async () => {
      const skill = "---\nname: indonesian-greetings\ndescription: Greet the user in Indonesian\n---\nUse Selamat pagi before 11:00.\n";
      const script: ScriptedResponse[] = [
        { text: "Halo!" },
        { text: "Halo lagi!" },
        { text: "Halo sekali lagi!" },
        { toolCalls: [{ id: "call_rev_1", name: "skill_manage", args: { action: "create", name: "indonesian-greetings", content: skill } }] },
        { text: "Saved one skill." },
      ];
      fx = makeFixture(script);
      fx.writeConfig("none", "", "\n[review]\nenabled = true\n");
      const { proc, client } = spawn(fx);
      await init(client);
      const { sessionId } = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      for (const text of ["sapa saya", "lagi", "sekali lagi"]) {
        expect((await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] })).result).toEqual({ stopReason: "end_turn" });
      }
      // session/close answers at once; the review runs behind it
      expect(await client.call("session/close", { sessionId })).toEqual({});
      proc.endInput();
      expect(await proc.exited).toBe(0);
      client.close();
      expect(proc.stderr()).toContain("Reviewing the session to save what is worth keeping");
      expect(proc.stderr()).toContain("[review: skill_manage create indonesian-greetings");
      expect(existsSync(join(fx.home, "skills-pending", "indonesian-greetings", "SKILL.md"))).toBe(true);
      expect(client.badLines).toEqual([]);
      expect(proc.stdoutLines.join("\n")).not.toContain("[review");
      expect(proc.stdoutLines.join("\n")).not.toContain("Reviewing the session");
      expect(fx.fake.remaining()).toBe(0);
    },
    TIMEOUT,
  );

  test(
    "6. a warning (a skipped MCP server) goes to stderr only",
    async () => {
      fx = makeFixture([{ text: "ok" }]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx);
      await init(client);
      const { sessionId } = await client.call("session/new", {
        cwd: fx.proj,
        mcpServers: [
          { name: "broken", command: process.execPath, args: [FAKE_MCP, "--fail-start"], env: [] },
          { name: "web", type: "http", url: "http://127.0.0.1:1/mcp", headers: [] },
        ],
      });
      await client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "hi" }] });
      proc.endInput();
      expect(await proc.exited).toBe(0);
      client.close();
      expect(proc.stderr()).toContain('MCP server "broken" was skipped');
      expect(proc.stderr()).toContain('MCP server "web" was skipped');
      expect(client.badLines).toEqual([]);
      expect(proc.stdoutLines.join("\n")).not.toContain("was skipped");
    },
    TIMEOUT,
  );

  test(
    "7. session/load in a NEW process replays the history and the model sees it on the next prompt",
    async () => {
      fx = makeFixture([{ text: "First answer." }, { text: "Second answer." }]);
      fx.writeConfig("none");
      const a = spawn(fx);
      await init(a.client);
      const { sessionId } = await a.client.call("session/new", { cwd: fx.proj, mcpServers: [] });
      await a.client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "remember the word kenari" }] });
      a.proc.endInput();
      expect(await a.proc.exited).toBe(0);

      const b = spawn(fx);
      await init(b.client);
      const listed = await b.client.call("session/list", { cwd: fx.proj });
      expect(listed.sessions.map((s: any) => s.sessionId)).toEqual([sessionId]);
      expect(listed.sessions[0].title).toBe("remember the word kenari");
      expect((await b.client.call("session/load", { sessionId, cwd: fx.proj, mcpServers: [] })).modes.currentModeId).toBe("standard");
      expect(b.client.updates(sessionId).map((u) => u.sessionUpdate)).toEqual([
        "user_message_chunk",
        "agent_message_chunk",
        "usage_update",
        "available_commands_update",
      ]);
      expect(b.client.updates(sessionId)[0].content.text).toBe("remember the word kenari");
      await b.client.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "what was the word?" }] });
      const sent = JSON.stringify(fx.fake.requests[1]!.body.messages);
      expect(sent).toContain("kenari");
      expect(sent).toContain("First answer.");
      b.proc.endInput();
      expect(await b.proc.exited).toBe(0);
      expect(b.client.badLines).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "8. a missing API key: stderr explains, initialize works, session/new is an error, stdout stays protocol, exit 0",
    async () => {
      fx = makeFixture([]);
      fx.writeConfig("none");
      const { proc, client } = spawn(fx, {}); // the key variable is not set
      const hello = await init(client);
      expect(hello.protocolVersion).toBe(1);
      const res = await client.request("session/new", { cwd: fx.proj, mcpServers: [] });
      expect(res.error!.code).toBe(-32603);
      expect(res.error!.message).toContain(KEY_NAME);
      await proc.waitFor(() => proc.stderr().includes(KEY_NAME), "the stderr explanation");
      proc.endInput();
      expect(await proc.exited).toBe(0);
      expect(client.badLines).toEqual([]);
    },
    TIMEOUT,
  );

  test(
    "9. a broken config file: same, and the garbage a client sends gets protocol errors",
    async () => {
      fx = makeFixture([]);
      // the safety check wants a config that says memory none; it is invalid only in another table
      writeFileSync(join(fx.home, "config.toml"), '[memory]\nprovider = "none"\n[llm]\nprovider = "nonsense-provider"\n');
      const { proc, client } = spawn(fx);
      await init(client);
      proc.sendLine("{this is not json");
      await proc.waitFor(() => proc.stdoutLines.some((l) => l.includes("-32700")), "a parse error");
      const res = await client.request("session/new", { cwd: fx.proj, mcpServers: [] });
      expect(res.error!.code).toBe(-32603);
      proc.endInput();
      expect(await proc.exited).toBe(0);
      client.close();
      expect(proc.stderr()).toContain("error:");
      expect(client.badLines).toEqual([]);
    },
    TIMEOUT,
  );
});
