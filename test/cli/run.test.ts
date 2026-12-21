import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { ShellNotFoundError, resolveShell } from "../../src/tools";
import {
  KEY_NAME,
  KEY_VALUE,
  fakeMemory,
  makeHarness,
  makeSandbox,
  sessionFolder,
  waitFor,
  writeTestConfig,
  type Sandbox,
} from "./helpers";
import {
  errorTurn,
  maxTokensTurn,
  refusalTurn,
  textReply,
  toolCallTurn,
  waitUntilAborted,
} from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

async function readLog(path: string): Promise<{ type: string; seq?: number; data?: Record<string, unknown>; version?: number }[]> {
  const text = await Bun.file(path).text();
  return text
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
}

describe("karsa run -p", () => {
  test("prints the final text to stdout, progress to stderr, and exits 0", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: [textReply("Hello there")] });
    const code = await runCli(["run", "-p", "say hi"], h.deps);
    expect(code).toBe(0);
    expect(h.out.text()).toBe("Hello there\n");
    expect(h.err.text()).toContain("1 model call");
    expect(h.err.text()).toContain("context 10 / 100,000");
    expect(h.err.text()).toContain("cost unknown");
    expect(h.err.text()).not.toContain("Hello there");
    // No colour codes when the output is not a TTY.
    expect(h.err.text()).not.toContain("\x1b[");
    expect(h.out.text()).not.toContain("\x1b[");
  });

  test("a tool call is shown on stderr as '> tool: summary' and the answer still goes to stdout", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "c1", name: "read", args: { path: "note.txt" } }]),
        textReply("It says hello."),
      ],
    });
    await Bun.write(join(sb.cwd, "note.txt"), "hello\n");
    const code = await runCli(["run", "-p", "read the note"], h.deps);
    expect(code).toBe(0);
    expect(h.out.text()).toBe("It says hello.\n");
    expect(h.err.text()).toMatch(/^> read: .*note\.txt/m);
    expect(h.err.text()).toMatch(/^ {2}ok \(/m);
    expect(h.err.text()).toContain("2 model calls");
  });

  test("--json writes only AgentEvent JSON lines to stdout, ending with agent_end", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "read", args: { path: "note.txt" } }]), textReply("done")],
    });
    await Bun.write(join(sb.cwd, "note.txt"), "hello\n");
    const code = await runCli(["run", "-p", "go", "--json"], h.deps);
    expect(code).toBe(0);
    const lines = h.out.text().split("\n");
    expect(lines.at(-1)).toBe("");
    const events = lines.slice(0, -1).map((l) => JSON.parse(l) as { type: string; stopReason?: string });
    expect(events.length).toBeGreaterThan(5);
    expect(events[0]!.type).toBe("agent_start");
    const last = events.at(-1)!;
    expect(last.type).toBe("agent_end");
    expect(last.stopReason).toBe("end_turn");
    const types = new Set(events.map((e) => e.type));
    for (const t of ["turn_start", "message_update", "tool_execution_start", "tool_execution_end", "turn_end"]) {
      expect(types.has(t)).toBe(true);
    }
    // Human progress is on stderr, not mixed into stdout.
    expect(h.err.text()).toContain("> read");
  });

  test("exit code 1 for every stop reason other than end_turn, with a plain explanation", async () => {
    const cases: { turns: Parameters<typeof makeHarness>[1]; say: RegExp }[] = [
      { turns: { turns: [maxTokensTurn({ text: "partial" })] }, say: /output limit/ },
      { turns: { turns: [refusalTurn("nope")] }, say: /refused/ },
      { turns: { turns: [errorTurn("upstream 500")] }, say: /request failed: .*upstream 500/ },
    ];
    for (const c of cases) {
      await writeTestConfig(sb);
      const h = makeHarness(sb, c.turns);
      expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
      expect(h.err.text()).toMatch(c.say);
    }
  });

  test("the step limit stops the run with exit 1 and names max_turns", async () => {
    await writeTestConfig(sb, { extra: "" });
    await Bun.write(join(sb.home, "config.toml"), (await Bun.file(join(sb.home, "config.toml")).text()) + "\n[limits]\nmax_turns = 1\n");
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "read", args: { path: "a.txt" } }]), textReply("never")],
    });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("step limit of 1 model calls");
    expect(h.err.text()).toContain("limits.max_turns");
  });

  test("Ctrl+C aborts the run: stop reason cancelled, exit 1", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: [waitUntilAborted([{ type: "text_delta", text: "thinking" }])] });
    const done = runCli(["run", "-p", "x", "--json"], h.deps);
    await waitFor(() => h.out.text().includes("message_update"), "the stream to start");
    h.interrupt();
    expect(await done).toBe(1);
    const events = h.out.text().trim().split("\n").map((l) => JSON.parse(l) as { type: string; stopReason?: string });
    expect(events.at(-1)).toMatchObject({ type: "agent_end", stopReason: "cancelled" });
    expect(h.err.text()).toContain("Cancelled");
  });

  test("unattended: a call that needs approval is denied; --allow <tool> lets it run", async () => {
    await writeTestConfig(sb);
    const call = { id: "w1", name: "write", args: { path: "out.txt", content: "hi" } };

    const denied = makeHarness(sb, { turns: [toolCallTurn([call]), textReply("could not write")] });
    expect(await runCli(["run", "-p", "write it"], denied.deps)).toBe(0);
    expect(await Bun.file(join(sb.cwd, "out.txt")).exists()).toBe(false);
    expect(denied.err.text()).toMatch(/^ {2}denied: /m);
    expect(denied.llm.calls).toBe(2);
    const log = await readLog(join(sessionFolder(sb), "session.jsonl"));
    const decision = log.find((e) => e.type === "permission/decision");
    expect(decision?.data).toMatchObject({ name: "write", decision: "deny", source: "unattended" });

    const allowed = makeHarness(sb, { turns: [toolCallTurn([call]), textReply("written")] });
    expect(await runCli(["run", "-p", "write it", "--allow", "write"], allowed.deps)).toBe(0);
    expect(await Bun.file(join(sb.cwd, "out.txt")).text()).toBe("hi");
    expect(allowed.err.text()).not.toContain("denied");
  });

  test("the denied result is what the model sees", async () => {
    await writeTestConfig(sb);
    const turns = [
      toolCallTurn([{ id: "w1", name: "write", args: { path: "o.txt", content: "x" } }]),
      textReply("ok"),
    ];
    const h = makeHarness(sb, { turns });
    await runCli(["run", "-p", "w"], h.deps);
    const toolMsg = h.llm.requests[1]!.messages.find((m) => m.role === "tool")!;
    expect(toolMsg.role === "tool" && toolMsg.isError).toBe(true);
    expect(JSON.stringify(toolMsg.content)).toContain("Permission denied");
  });

  test("--allow-all allows write but not an irreversible memory tool", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, {
      memory: mem,
      turns: [
        toolCallTurn([
          { id: "a", name: "write", args: { path: "o.txt", content: "x" } },
          { id: "b", name: "fake_forget", args: {} },
          { id: "c", name: "fake_note", args: { text: "t" } },
        ]),
        textReply("done"),
      ],
    });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
    expect(await Bun.file(join(sb.cwd, "o.txt")).exists()).toBe(true);
    expect(mem.calls.forgetArgs).toEqual([]);
    expect(mem.calls.noteArgs).toEqual([{ text: "t" }]);
    expect(h.err.text()).toMatch(/denied/);
  });

  test("--allow with a tool name also reaches an irreversible tool", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, {
      memory: mem,
      turns: [toolCallTurn([{ id: "b", name: "fake_forget", args: {} }]), textReply("done")],
    });
    expect(await runCli(["run", "-p", "go", "--allow", "fake_forget"], h.deps)).toBe(0);
    expect(mem.calls.forgetArgs).toHaveLength(1);
  });

  test("the session log and the outputs folder land under the temp home", async () => {
    let shell: string;
    try {
      shell = resolveShell();
    } catch (e) {
      if (e instanceof ShellNotFoundError) return; // no bash on this machine: nothing to run
      throw e;
    }
    await writeTestConfig(sb, { extra: "" });
    await Bun.write(join(sb.home, "config.toml"), (await Bun.file(join(sb.home, "config.toml")).text()) + `\n[bash]\nshell = ${JSON.stringify(shell)}\n`);
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "call1", name: "bash", args: { command: "echo hi" } }]), textReply("done")],
    });
    expect(await runCli(["run", "-p", "go", "--allow", "echo"], h.deps)).toBe(0);
    const dir = sessionFolder(sb);
    const log = await readLog(join(dir, "session.jsonl"));
    expect(log[0]).toMatchObject({ type: "session", version: 1, id: "sess0001", model: "fake-model", cwd: sb.cwd });
    expect(log.slice(1).map((e) => e.seq)).toEqual(log.slice(1).map((_, i) => i + 1));
    const outputs = await readdir(join(dir, "outputs"));
    expect(outputs.length).toBe(1);
    // Everything is under the sandbox home.
    expect(dir.startsWith(sb.home)).toBe(true);
    expect(h.err.text()).toMatch(/^> bash: Run: echo hi/m);
  });

  test.skipIf(process.platform === "win32")("a background child started by bash is killed when the session stops", async () => {
    let shell: string;
    try {
      shell = resolveShell();
    } catch (e) {
      if (e instanceof ShellNotFoundError) return;
      throw e;
    }
    await writeTestConfig(sb, { extra: "" });
    await Bun.write(join(sb.home, "config.toml"), (await Bun.file(join(sb.home, "config.toml")).text()) + `\n[bash]\nshell = ${JSON.stringify(shell)}\n`);
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "call1", name: "bash", args: { command: "sleep 30 & echo pid=$!" } }]), textReply("done")],
    });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0); // a compound command: no prefix allow covers it
    const req = h.llm.requests[1]!;
    const pid = Number(/pid=(\d+)/.exec(JSON.stringify(req.messages))?.[1]);
    expect(pid).toBeGreaterThan(1);
    // `karsa run` stopped its session on the way out: the `sleep 30` group is gone, not left running.
    let dead = false;
    for (let i = 0; i < 40 && !dead; i++) {
      try {
        process.kill(pid, 0);
        await Bun.sleep(50);
      } catch {
        dead = true;
      }
    }
    expect(dead).toBe(true);
  }, 15000);

  test("the session's file-state store refuses overwriting an existing file the model has not read", async () => {
    await writeTestConfig(sb);
    await Bun.write(join(sb.cwd, "keep.txt"), "the user's text\n");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "w1", name: "write", args: { path: "keep.txt", content: "clobbered\n" } }]), textReply("done")],
    });
    expect(await runCli(["run", "-p", "go", "--allow", "write"], h.deps)).toBe(0);
    expect(await Bun.file(join(sb.cwd, "keep.txt")).text()).toBe("the user's text\n");
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toMatch(/read it first|has not been read|read the file/i);
  });

  test("--model overrides the config", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    await runCli(["run", "-p", "x", "--model", "other-model"], h.deps);
    const llm = h.llm;
    expect(llm.requests[0]!.model).toBe("other-model");
    // The model is unknown to the price table: the cost is unknown, not zero.
    expect(h.err.text()).toContain("cost unknown");
  });

  test("pricing overrides from the config reach the cost shown and logged", async () => {
    await writeTestConfig(sb, { extra: "" });
    await Bun.write(
      join(sb.home, "config.toml"),
      (await Bun.file(join(sb.home, "config.toml")).text()) + `\n[pricing."fake-model"]\ninput = 1\noutput = 2\n`,
    );
    const h = makeHarness(sb, {
      turns: [textReply("ok", { usage: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 } })],
    });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text()).toContain("cost $3.0000");
    const log = await readLog(join(sessionFolder(sb), "session.jsonl"));
    expect(log.find((e) => e.type === "assistant/message")?.data?.cost).toBe(3);
  });

  test("a cost limit from the config stops the run with a plain sentence", async () => {
    await writeTestConfig(sb, { extra: "" });
    await Bun.write(
      join(sb.home, "config.toml"),
      (await Bun.file(join(sb.home, "config.toml")).text()) + `\n[limits]\nmax_cost_usd = 1\n[pricing."fake-model"]\ninput = 1\noutput = 2\n`,
    );
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 };
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "read", args: { path: "a.txt" } }], { usage }), textReply("never")],
    });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("cost limit of $1");
  });

  test("the context-limit guard stops with 'start a new session'", async () => {
    await writeTestConfig(sb, { contextWindow: 100 });
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "c1", name: "read", args: { path: "a.txt" } }], {
          usage: { input: 95, output: 5, cacheRead: 0, cacheWrite: 0 },
        }),
        textReply("never"),
      ],
    });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("context window is nearly full");
    expect(h.err.text()).toContain("new session");
  });

  test("an unknown context window is a warning, not a failure", async () => {
    await writeTestConfig(sb, { contextWindow: null });
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text()).toContain("warning: The context window of model \"fake-model\" is unknown");
    expect(h.err.text()).toContain("context 10 / unknown");
  });

  test("the config's LLM options are handed to the client factory", async () => {
    await writeTestConfig(sb, {
      llmExtra: 'max_tokens_param = "max_completion_tokens"\nmax_tokens = 777\nauto_cache = false\n',
    });
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    await runCli(["run", "-p", "x"], h.deps);
    expect(h.llmCalls).toHaveLength(1);
    expect(h.llmCalls[0]!.llm).toMatchObject({
      provider: "openai-compat",
      baseUrl: "http://localhost:1/v1",
      maxTokensParam: "max_completion_tokens",
      maxTokens: 777,
      autoCache: false,
    });
    expect(h.llmCalls[0]!.apiKey).toBe(KEY_VALUE);
    const llm = h.llm;
    expect(llm.requests[0]!.maxTokens).toBe(777);
  });

  test("an empty api_key_env needs no variable and passes an empty key", async () => {
    await writeTestConfig(sb, { keyEnv: "" });
    const h = makeHarness(sb, { turns: [textReply("ok")], env: { [KEY_NAME]: undefined } });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.llmCalls[0]!.apiKey).toBe("");
  });
});

describe("karsa run: errors", () => {
  test("a missing config is a clear 'run karsa setup' error", async () => {
    const h = makeHarness(sb, { turns: [] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("karsa setup");
    expect(h.out.text()).toBe("");
  });

  test("a missing API key variable names the variable", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: [textReply("never")], env: { [KEY_NAME]: undefined } });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain(`${KEY_NAME} is not set`);
    expect(h.llmCalls).toHaveLength(0);
  });

  test("the key value never appears in stdout, stderr, the log, or the saved files", async () => {
    await writeTestConfig(sb);
    await Bun.write(join(sb.cwd, "a.txt"), "plain");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "read", args: { path: "a.txt" } }]), textReply("done")],
    });
    expect(await runCli(["run", "-p", "x", "--json"], h.deps)).toBe(0);
    expect(h.out.text()).not.toContain(KEY_VALUE);
    expect(h.err.text()).not.toContain(KEY_VALUE);
    const files: string[] = [];
    for (const entry of await readdir(sb.home, { recursive: true })) files.push(entry);
    for (const f of files) {
      const p = join(sb.home, f);
      if (!(await Bun.file(p).exists())) continue; // directory
      expect(await Bun.file(p).text()).not.toContain(KEY_VALUE);
    }
  });

  test("--prompt is required, and bad flags are usage errors", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb);
    expect(await runCli(["run"], h.deps)).toBe(2);
    expect(h.err.text()).toContain("karsa run needs a prompt");
    const h2 = makeHarness(sb);
    expect(await runCli(["run", "-p", "x", "--nope"], h2.deps)).toBe(2);
    expect(h2.err.text()).toContain("karsa run --help");
  });

  test("an unknown memory provider in the config is an error, not a crash", async () => {
    await writeTestConfig(sb, { memory: "bogus" });
    const h = makeHarness(sb, { turns: [textReply("never")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("bogus");
  });
});

describe("karsa run: memory provider wiring", () => {
  test("its tools, guidance, context and hooks are wired; stop is called once", async () => {
    await writeTestConfig(sb, { memory: "fake", extra: "[memory.fake]\ncolor = \"blue\"\n" });
    const mem = fakeMemory();
    const h = makeHarness(sb, {
      memory: mem,
      turns: [toolCallTurn([{ id: "n1", name: "fake_note", args: { text: "remember me" } }]), textReply("saved")],
    });
    expect(await runCli(["run", "-p", "save a note"], h.deps)).toBe(0);

    // start() got the project folder and the session id.
    expect(mem.calls.start).toHaveLength(1);
    expect(mem.calls.start[0]).toMatchObject({ cwd: sb.cwd, sessionId: "sess0001" });
    // Tools exposed to the model, the guidance in the system prompt, the context in the first user message.
    const first = h.llm.requests[0]!;
    expect(first.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "fake_note", "fake_forget", "skill_view", "skills_list", "skill_manage", "subagent"]);
    expect(first.system).toContain("FAKE-MEMORY-GUIDANCE");
    const userTexts = first.messages[0]!.content.map((c) => (c.type === "text" ? c.text : ""));
    expect(userTexts[0]).toContain("<environment>");
    expect(userTexts.some((t) => t.includes("<fake-context>"))).toBe(true);
    expect(userTexts.at(-1)).toBe("save a note");
    // The memory tool is allowed by default (it is not irreversible), even unattended.
    expect(mem.calls.noteArgs).toEqual([{ text: "remember me" }]);
    // onTurnEnd got the snapshot of the whole prompt; stop was called.
    expect(mem.calls.turnEnds).toHaveLength(1);
    expect(mem.calls.turnEnds[0]).toMatchObject({
      sessionId: "sess0001",
      userText: "save a note",
      assistantText: "saved",
      stopReason: "end_turn",
    });
    expect(mem.calls.stops).toBe(1);
    // The label appears in the status line.
    expect(h.err.text()).toContain("fake: demo");
  });

  test("stop is called even when the run fails", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, { memory: mem, turns: [errorTurn("boom")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(1);
    expect(mem.calls.stops).toBe(1);
    expect(mem.calls.turnEnds[0]?.stopReason).toBe("error");
  });

  test("a failed memory start is a warning on stderr and the run still completes", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory({ failStart: true });
    const h = makeHarness(sb, { memory: mem, turns: [textReply("still works")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.out.text()).toBe("still works\n");
    expect(h.err.text()).toContain("warning:");
    expect(h.err.text()).toContain("could not start");
    expect(h.err.text()).toContain("memory server would not start");
    const llm = h.llm;
    expect(llm.requests[0]!.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "skill_view", "skills_list", "skill_manage", "subagent"]);
  });

  test("the none provider needs no wiring and adds no memory tools", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    await runCli(["run", "-p", "x"], h.deps);
    const llm = h.llm;
    expect(llm.requests[0]!.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "skill_view", "skills_list", "skill_manage", "subagent"]);
  });
});
