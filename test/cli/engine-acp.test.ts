// The "acp" engine, "Claude (ACP)": a session whose work is done by an external ACP agent (here the fake).
// Karsa drives it as a client, mirrors the conversation into its own log, answers its permission
// questions, and lends its memory tools and MCP servers through its own MCP server.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { createWebServer } from "../../src/cli/frontends/web/web";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { writeEstopState } from "../../src/cli/store/estop-store";
import { listStoredSessions, formatListedSession } from "../../src/cli/store/session-list";
import { loadSessionForResume } from "../../src/cli/store/session-store";
import { replaySession, type AgentEvent, type Message } from "../../src/core";
import { textChunk, type FakeStep } from "../support/fake-acp-agent";
import { acpFixture, PRESET_ARGS, type AcpFixture } from "./acp-engine-support";
import { KEY_NAME, KEY_VALUE, scriptedStdin, waitFor } from "./helpers";
import { alive, openHost, sessionLogText, type OpenHost } from "./engine-support";

let fx: AcpFixture;
beforeEach(async () => {
  fx = await acpFixture();
});
afterEach(async () => {
  await fx.cleanup();
});

const textOf = (m: Message): string => m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
const ALL = { resume: true, load: true, close: true, authStatus: true, mcpHttp: true };
const requests = (method: string) => fx.received().filter((m) => m.method === method);
const MODEL_OPTION = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "haiku", name: "Haiku" },
  ],
};

const bashAsk = (id: string, command: string, result = "a.txt"): FakeStep => ({
  permission: {
    toolCall: { toolCallId: id, title: command, kind: "execute", rawInput: { command }, _meta: { claudeCode: { toolName: "Bash" } } },
    allowed: [
      { update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", content: [{ type: "content", content: { type: "text", text: result } }] } },
    ],
    rejected: [{ update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "failed" } }],
  },
});

async function resume(from: OpenHost): Promise<OpenHost> {
  const stored = await loadSessionForResume(fx.sb.home, fx.sb.cwd, from.host.session.sessionId);
  return openHost(fx.harness(), { session: { resume: stored } });
}

function entries(host: OpenHost): { type: string; data: any }[] {
  const parsed = replaySession(sessionLogText(host.host));
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.replay.messages).toEqual([...host.host.session.agent.messages]);
  return parsed.log.entries as { type: string; data: any }[];
}

describe("acp engine: a turn", () => {
  test("the preset command runs the agent; permission goes through Karsa; the log replays to the live messages", async () => {
    // `command` stays "npx" (the fake is first on PATH), `args` stays the preset.
    await fx.cleanup();
    fx = await acpFixture({ extra: '[engine]\nkind = "acp"\n' });
    fx.script({ capabilities: ALL, prompts: [[{ update: textChunk("Listing.", "m1") }, bashAsk("t1", "ls"), { update: textChunk("Done.", "m2") }]] });
    const h = fx.harness({ [KEY_NAME]: undefined });
    const { host, asked, warnings } = await openHost(h);
    const events: AgentEvent[] = [];
    host.session.agent.subscribe((e) => void events.push(e));

    expect(await host.prompt("list the files")).toEqual({ stopReason: "end_turn" });
    expect(host.session.engine).toMatchObject({ kind: "acp", label: "Claude (ACP)", externalId: "fake-session-1" });
    expect(host.session.native).toBeUndefined();
    expect(h.llmCalls).toEqual([]);
    expect(fx.argv()).toEqual([PRESET_ARGS.join(" ")]);
    expect(asked.map((r) => [r.tool, r.summary])).toEqual([["Bash", "ls"]]);
    expect(asked[0]!.options.map((o) => o.id)).toEqual(["allow", "reject", "never"]);
    expect(warnings.filter((w) => w.includes("runs your own Claude agent"))).toHaveLength(1);

    expect(events.filter((e) => e.type === "turn_start")).toHaveLength(2);
    expect(events.filter((e) => e.type === "turn_end")).toHaveLength(2);
    expect(events.filter((e) => e.type === "agent_start")).toHaveLength(1);
    expect(events.filter((e) => e.type === "tool_execution_end")).toHaveLength(1);
    const deltas = events.flatMap((e) => (e.type === "message_update" && e.delta.type === "text_delta" ? [e.delta.text] : [])).join("");
    expect(deltas).toBe("Listing.Done.");
    expect(host.session.agent.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);

    expect(entries({ host, asked, warnings }).map((e) => e.type)).toEqual([
      "user/message",
      "engine/rebind",
      "assistant/message",
      "tool/call",
      "permission/decision",
      "tool/result",
      "assistant/message",
      "engine/result",
      "turn/end",
    ]);
    await host.close();

    const init = requests("initialize")[0]!.params;
    expect(init.clientCapabilities).toEqual({ fs: { readTextFile: false, writeTextFile: false }, terminal: false });
    expect(requests("authenticate")).toEqual([]);
    const sent = JSON.stringify(fx.received().filter((m) => m.method !== undefined));
    expect(sent).not.toContain("systemPrompt");
    expect(sent).not.toContain("_meta");
    const servers = requests("session/new")[0]!.params.mcpServers;
    expect(servers).toEqual([{ type: "http", name: "karsa", url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//), headers: [{ name: "authorization", value: expect.stringMatching(/^Bearer /) }] }]);
    expect(requests("session/new")[0]!.params.cwd).toBe(fx.sb.cwd);
  }, 30_000);

  test("a rejection reaches the agent as its one-time option; unattended denies without asking", async () => {
    fx.script({ prompts: [[bashAsk("t1", "ls"), { update: textChunk("ok") }]] });
    const h = fx.harness();
    const { host } = await openHost(h, {
      ask: async (req) => ({ outcome: "selected", optionId: req.options.find((o) => o.kind === "reject_once")!.id }),
    });
    await host.prompt("go");
    await host.close();
    const answer = fx.received().find((m) => m.result?.outcome)!;
    expect(answer.result.outcome).toEqual({ outcome: "selected", optionId: "reject" });

    const run = fx.harness();
    expect(await runCli(["run", "-p", "list"], run.deps)).toBe(0);
    expect(run.err.text()).toContain("Denied Bash: ls");
  }, 30_000);

  test("an agent without HTTP MCP support gets no server, and it is said once", async () => {
    fx.script({ capabilities: {} });
    const { host, warnings } = await openHost(fx.harness());
    await host.prompt("one");
    await host.prompt("two");
    await host.close();
    expect(requests("session/new").map((m) => m.params.mcpServers)).toEqual([[]]);
    expect(warnings.filter((w) => /HTTP MCP/.test(w))).toHaveLength(1);
  }, 30_000);

  test("not logged in: auth/status or -32000 says how to log in; Karsa never signs in", async () => {
    fx.script({ capabilities: { authStatus: true }, authState: "unauthenticated" });
    const first = await openHost(fx.harness());
    const result = await first.host.prompt("hi");
    expect(result.stopReason).toBe("error");
    expect(result.error).toContain("claude auth login");
    expect(requests("session/new")).toEqual([]);
    await first.host.close();

    fx.script({ authRequired: ["session/new"] });
    const second = await openHost(fx.harness());
    expect((await second.host.prompt("hi")).error).toContain("claude auth login");
    await second.host.close();
    expect(requests("authenticate")).toEqual([]);
    expect(requests("session/prompt")).toEqual([]);
  }, 30_000);

  test("a command that is not there, and an agent that dies, are errors with its stderr", async () => {
    await fx.cleanup();
    fx = await acpFixture({ extra: '[engine]\nkind = "acp"\n[engine.acp]\ncommand = "/nonexistent/agent"\n' });
    const first = await openHost(fx.harness());
    const missing = await first.host.prompt("hi");
    expect(missing.stopReason).toBe("error");
    expect(missing.error).toContain("/nonexistent/agent");
    await first.host.close();

    await fx.cleanup();
    fx = await acpFixture({ script: { prompts: [[{ update: textChunk("partial") }, { exit: 3 }]] } });
    const second = await openHost(fx.harness());
    const died = await second.host.prompt("hi");
    expect(died.stopReason).toBe("error");
    expect(died.error).toMatch(/stopped \(exit 3\)/);
    // What it said is kept.
    expect(second.host.session.agent.messages.map(textOf)).toEqual(["hi", "partial"]);
    await second.host.close();
  }, 30_000);

  test("the child gets no secrets and no Claude credentials; use_api_key passes the Anthropic key only", async () => {
    const secrets = { ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CODE_OAUTH_TOKEN: "oauth", CLAUDECODE: "1", SOME_SECRET: "s", MY_PLAIN_VAR: "kept" };
    const first = await openHost(fx.harness(secrets));
    await first.host.prompt("go");
    await first.host.close();
    const env = fx.childEnv();
    for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDECODE", "SOME_SECRET", KEY_NAME, "KARSA_TRUST_PROJECT"]) {
      expect(env[name]).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toContain(KEY_VALUE);
    expect(env.MY_PLAIN_VAR).toBe("kept");
    expect(env.KARSA_AGENT_SHELL).toBe("1");

    await fx.cleanup();
    fx = await acpFixture({ acp: "use_api_key = true\n" });
    const second = await openHost(fx.harness(secrets));
    await second.host.prompt("go");
    await second.host.close();
    expect(fx.childEnv().ANTHROPIC_API_KEY).toBe("sk-ant-x");
    expect(fx.childEnv().CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  }, 30_000);
});

describe("acp engine: no standing grants", () => {
  const answers = () => fx.received().flatMap((m) => (m.result?.outcome ? [m.result.outcome] : []));
  const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" }, _meta: { claudeCode: { toolName: "Bash" } } };
  const onlyAlways = [
    { optionId: "always", name: "Always allow this command", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ];

  test("allow_always is never offered while the agent offers allow_once", async () => {
    fx.script({ prompts: [[bashAsk("t1", "ls")]] });
    // Answering with the hidden option's id approves nothing: the call is rejected once.
    const { host, asked, warnings } = await openHost(fx.harness(), { answer: () => "always" });
    await host.prompt("go");
    await host.close();
    expect(asked[0]!.options.map((o) => [o.id, o.kind])).toEqual([
      ["allow", "allow_once"],
      ["reject", "reject_once"],
      ["never", "reject_once"],
    ]);
    expect(answers()).toEqual([{ outcome: "selected", optionId: "reject" }]);
    expect(warnings.join("\n")).not.toContain("bypass Karsa");
  }, 30_000);

  test("with no allow_once, the user's allow is the agent's allow_always as a last resort, and it is said", async () => {
    fx.script({ prompts: [[{ permission: { toolCall: call, options: onlyAlways } }]] });
    const { host, asked, warnings } = await openHost(fx.harness(), { answer: (req) => req.options[0]!.id });
    await host.prompt("go");
    await host.close();
    expect(asked[0]!.options).toEqual([
      { id: "always", name: "Allow (the agent will not ask again)", kind: "allow_once" },
      { id: "reject", name: "Reject", kind: "reject_once" },
    ]);
    expect(answers()).toEqual([{ outcome: "selected", optionId: "always" }]);
    const notices = warnings.filter((w) => w.includes("bypass Karsa"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).not.toContain("\n");
  }, 30_000);

  test("a rejection there grants nothing and says nothing", async () => {
    fx.script({ prompts: [[{ permission: { toolCall: call, options: onlyAlways } }]] });
    const { host, warnings } = await openHost(fx.harness(), { answer: () => "reject" });
    await host.prompt("go");
    await host.close();
    expect(answers()).toEqual([{ outcome: "selected", optionId: "reject" }]);
    expect(warnings.join("\n")).not.toContain("bypass Karsa");
  }, 30_000);
});

describe("acp engine: resume", () => {
  test("session/resume when offered", async () => {
    fx.script({ capabilities: ALL, prompts: [[{ update: textChunk("first answer") }]] });
    const first = await openHost(fx.harness());
    await first.host.prompt("one");
    await first.host.close();

    fx.script({ capabilities: ALL, prompts: [[{ update: textChunk("second answer") }]] });
    const second = await resume(first);
    expect(await second.host.prompt("two")).toEqual({ stopReason: "end_turn" });
    expect(requests("session/resume").map((m) => m.params.sessionId)).toEqual(["fake-session-1"]);
    expect(requests("session/load")).toEqual([]);
    expect(requests("session/new")).toHaveLength(1);
    expect(second.host.session.agent.messages.map(textOf)).toEqual(["one", "first answer", "two", "second answer"]);
    expect(entries(second).filter((e) => e.type === "engine/rebind")).toHaveLength(1);
    await second.host.close();
  }, 30_000);

  test("else session/load, whose replay is not shown or logged again", async () => {
    fx.script({ capabilities: { load: true }, prompts: [[{ update: textChunk("first answer") }]] });
    const first = await openHost(fx.harness());
    await first.host.prompt("one");
    await first.host.close();

    fx.script({ capabilities: { load: true }, replay: [textChunk("OLD HISTORY")], prompts: [[{ update: textChunk("second answer") }]] });
    const second = await resume(first);
    const events: AgentEvent[] = [];
    second.host.session.agent.subscribe((e) => void events.push(e));
    await second.host.prompt("two");
    expect(requests("session/load").map((m) => m.params.sessionId)).toEqual(["fake-session-1"]);
    expect(requests("session/new")).toHaveLength(1);
    expect(JSON.stringify(events)).not.toContain("OLD HISTORY");
    expect(sessionLogText(second.host)).not.toContain("OLD HISTORY");
    expect(second.host.session.agent.messages.map(textOf)).toEqual(["one", "first answer", "two", "second answer"]);
    await second.host.close();
  }, 30_000);

  test.each([
    ["the agent can neither resume nor load", {}],
    ["the agent no longer has the session", { capabilities: { resume: true }, knownSessions: [] }],
  ])("else session/new, and it says so: %s", async (_what, script) => {
    fx.script({ capabilities: { resume: true } });
    const first = await openHost(fx.harness());
    await first.host.prompt("one");
    await first.host.close();

    fx.script({ sessionId: "fake-session-2", ...script });
    const second = await resume(first);
    expect(await second.host.prompt("two")).toEqual({ stopReason: "end_turn" });
    expect(second.host.session.engine.externalId).toBe("fake-session-2");
    expect(second.warnings.join("\n")).toContain("does not see the earlier turns");
    expect(entries(second).filter((e) => e.type === "engine/rebind").map((e) => e.data.externalId)).toEqual(["fake-session-1", "fake-session-2"]);
    await second.host.close();

    // The next resume goes to the new one.
    fx.script({ capabilities: { resume: true } });
    const third = await resume(second);
    expect(third.host.session.engine.externalId).toBe("fake-session-2");
    await third.host.prompt("three");
    expect(requests("session/resume").at(-1)!.params.sessionId).toBe("fake-session-2");
    await third.host.close();
  }, 30_000);

  test("sessions list shows the engine; resuming with another --engine is refused", async () => {
    const first = await openHost(fx.harness());
    await first.host.prompt("find the zebra");
    await first.host.close();
    const page = await listStoredSessions(fx.sb.home, { cwd: fx.sb.cwd, offset: 0, limit: 10 });
    expect(formatListedSession(page.sessions[0]!)).toContain("[acp]");
    const run = fx.harness();
    expect(await runCli(["run", "--engine", "claude-cli", "--resume", first.host.session.sessionId, "-p", "two"], run.deps)).toBe(1);
    expect(run.err.text()).toContain("Claude (ACP)");
  }, 30_000);
});

describe("acp engine: model", () => {
  test("/model uses the agent's model option; before the agent runs it is applied at the first prompt", async () => {
    fx.script({ configOptions: [structuredClone(MODEL_OPTION)] });
    const { host, warnings } = await openHost(fx.harness());
    expect((await host.dispatchLine("/model haiku")) as object).toMatchObject({ kind: "output" });
    await host.prompt("go");
    expect(requests("session/set_config_option").map((m) => m.params)).toEqual([{ sessionId: "fake-session-1", configId: "model", value: "haiku" }]);
    expect(host.session.agent.model).toBe("haiku");
    const bad = (await host.dispatchLine("/model opus")) as { output: string };
    expect(bad.output).toContain("does not offer");
    expect(warnings.join("\n")).not.toContain("does not offer");
    await host.close();
  }, 30_000);

  test("/model is Karsa's here; the other slash commands are the agent's", async () => {
    const { host } = await openHost(fx.harness());
    expect(host.commands.list().map((c) => c.name)).toContain("model");
    for (const line of ["/compact", "/context", "/my-skill go"]) expect((await host.dispatchLine(line)).kind).toBe("unknown");
    expect(((await host.dispatchLine("/plan")) as { output: string }).output).toContain("Not available with Claude (ACP)");
    await host.close();
  }, 30_000);
});

describe("acp engine: processes and the emergency stop", () => {
  const tree = () => [...fx.pids(), ...fx.children()];

  test("abort cancels, ends the whole process tree, and the next prompt resumes", async () => {
    fx.script({ capabilities: ALL, prompts: [[{ update: textChunk("working ") }, { waitForCancel: true }]] });
    const { host } = await openHost(fx.harness());
    const running = host.prompt("go");
    await waitFor(() => requests("session/prompt").length === 1, "the prompt");
    await new Promise((r) => setTimeout(r, 100));
    host.session.agent.abort();
    expect(await running).toMatchObject({ stopReason: "cancelled" });
    expect(requests("session/cancel")).toHaveLength(1);
    const before = tree();
    await waitFor(() => before.every((pid) => !alive(pid)), "the tree to end", 8000);

    fx.script({ capabilities: ALL, prompts: [[{ update: textChunk("back") }]] });
    expect(await host.prompt("again")).toEqual({ stopReason: "end_turn" });
    expect(requests("session/resume")).toHaveLength(1);
    await host.close();
  }, 30_000);

  test("an agent that ignores the cancel is ended all the same", async () => {
    fx.script({ prompts: [[{ update: textChunk("working ") }, { hang: true }]] });
    const { host } = await openHost(fx.harness());
    const running = host.prompt("go");
    await waitFor(() => requests("session/prompt").length === 1, "the prompt");
    host.session.agent.abort();
    expect(await running).toMatchObject({ stopReason: "cancelled" });
    const before = tree();
    await waitFor(() => before.every((pid) => !alive(pid)), "the tree to end", 8000);
    await host.close();
  }, 30_000);

  test("close sends session/close when offered and ends the process and what it started", async () => {
    fx.script({ capabilities: ALL });
    const { host } = await openHost(fx.harness());
    await host.prompt("go");
    expect(tree().every(alive)).toBe(true);
    await host.close();
    expect(requests("session/close").map((m) => m.params.sessionId)).toEqual(["fake-session-1"]);
    await waitFor(() => tree().every((pid) => !alive(pid)), "the tree to end", 8000);
  }, 30_000);

  test("estop: all refuses new prompts; network denies a shell call the agent does not name", async () => {
    writeEstopState(fx.sb.home, { all: true, network: false, tools: [], updatedAt: 1 });
    const stopped = await openHost(fx.harness());
    expect((await stopped.host.prompt("go")).error).toContain("Emergency stop");
    expect(fx.pids()).toEqual([]);
    await stopped.host.close();

    writeEstopState(fx.sb.home, { all: false, network: true, tools: [], updatedAt: 1 });
    const unnamed = { toolCallId: "t9", title: "Run a command", kind: "execute", rawInput: { command: "curl example.invalid" } };
    fx.script({ prompts: [[{ permission: { toolCall: unnamed } }]] });
    const { host, asked } = await openHost(fx.harness());
    await host.prompt("go");
    expect(asked).toEqual([]);
    expect(fx.received().find((m) => m.result?.outcome)!.result.outcome).toEqual({ outcome: "selected", optionId: "reject" });
    await host.close();
  }, 30_000);

  test("catastrophic commands are refused without asking", async () => {
    fx.script({ prompts: [[bashAsk("t1", "rm -rf /")]] });
    const { host, asked } = await openHost(fx.harness());
    await host.prompt("go");
    expect(asked).toEqual([]);
    expect(fx.received().find((m) => m.result?.outcome)!.result.outcome).toEqual({ outcome: "selected", optionId: "reject" });
    await host.close();
  }, 30_000);
});

describe("acp engine: refusals", () => {
  test("an untrusted folder is refused before anything starts", async () => {
    await expect(openHost(fx.harness({ KARSA_TRUST_PROJECT: undefined }))).rejects.toThrow(/trust/);
    expect(fx.argv()).toEqual([]);
  });

  test("shared use of the owner's login is refused: a shared session, serve and a multi-user bot", async () => {
    const h = fx.harness();
    await expect(openHost(h, { session: { shared: "more than one Telegram user may talk to this bot" } })).rejects.toThrow(/\[engine\.acp\] use_api_key/);
    const loaded = await loadCliConfig(h.deps);
    expect(() => createWebServer({ deps: h.deps, loaded, host: "0.0.0.0", token: "0123456789abcdef" })).toThrow(/use_api_key/);
    await createWebServer({ deps: h.deps, loaded, host: "127.0.0.1", port: 0 }).close();
    expect(fx.argv()).toEqual([]);

    await fx.cleanup();
    const toml = (more: string) => `[engine]\nkind = "acp"\n[engine.acp]\n${more}[telegram]\nallowed_chat_ids = [1, 2]\n`;
    fx = await acpFixture({ extra: toml("") });
    const bot = fx.harness({ TELEGRAM_BOT_TOKEN: "123:abc" });
    expect(await runCli(["telegram"], bot.deps)).toBe(1);
    expect(bot.err.text()).toContain("use_api_key");
  }, 30_000);

  test("use_api_key in a shared setting needs a key handed to the agent", async () => {
    await fx.cleanup();
    fx = await acpFixture({ acp: "use_api_key = true\n" });
    const without = await openHost(fx.harness({ ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined }), {
      session: { shared: "the web UI listens on 0.0.0.0" },
    });
    expect((await without.host.prompt("hi")).error).toContain("ANTHROPIC_API_KEY");
    expect(fx.argv()).toEqual([]);
    await without.host.close();
    const keyed = await openHost(fx.harness({ ANTHROPIC_API_KEY: "sk-ant-x" }), { session: { shared: "the web UI listens on 0.0.0.0" } });
    expect(await keyed.host.prompt("hi")).toEqual({ stopReason: "end_turn" });
    await keyed.host.close();
  }, 30_000);

  test("the label comes from [engine.acp] name; doctor shows it with the notice", async () => {
    await fx.cleanup();
    fx = await acpFixture({ acp: 'name = "My agent"\n' });
    const { host } = await openHost(fx.harness());
    expect(host.session.engine.label).toBe("My agent");
    expect(((await host.dispatchLine("/plan")) as { output: string }).output).toContain("Not available with My agent");
    await host.close();
    const doctor = fx.harness();
    await runCli(["doctor"], doctor.deps);
    expect(doctor.out.text()).toContain("My agent");
    expect(doctor.out.text()).toContain("runs your own Claude agent");
  }, 30_000);

  test("chat shows the label and sends the rest to the agent", async () => {
    fx.script({ prompts: [[{ update: textChunk("hi there") }], [{ update: textChunk("context report") }]] });
    const h = fx.harness();
    h.deps.stdin = scriptedStdin(["hello", "/context", "/exit"]);
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Claude (ACP)");
    expect(h.out.text()).toContain("context report");
    expect(requests("session/prompt").map((m) => m.params.prompt[0].text)).toEqual(["hello", "/context"]);
    expect(h.llmCalls).toEqual([]);
    expect(existsSync(join(fx.sb.home, "engine-notices.json"))).toBe(true);
    expect(readFileSync(join(fx.sb.home, "engine-notices.json"), "utf8")).toContain('"acp"');
  }, 30_000);
});
