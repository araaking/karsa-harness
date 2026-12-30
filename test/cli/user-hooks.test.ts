// F2-08: the user's lifecycle hooks (`[[hooks]]`).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { createUserHooksRunner } from "../../src/cli/session/user-hooks";
import type { UserHookConfig } from "../../src/config";
import type { ToolResult } from "../../src/core";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { liveBashGroups } from "../../src/shared/live-groups";
import { isPidAlive } from "../../src/shared/process-tree";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { writePid } from "../support/platform";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let warnings: string[];
beforeEach(async () => {
  sb = await makeSandbox();
  warnings = [];
});
afterEach(async () => {
  await sb.cleanup();
});

const signal = new AbortController().signal;
type Hook = Partial<UserHookConfig> & { command: string[] };
const hook = (h: Hook): UserHookConfig => ({ event: "pre_tool", timeoutS: 10, failClosed: false, rewake: false, ...h });
const sh = (script: string) => ["sh", "-c", script];
const runner = (hooks: Hook[], extra: Partial<Parameters<typeof createUserHooksRunner>[0]> = {}) =>
  createUserHooksRunner({ hooks: hooks.map(hook), cwd: sb.cwd, baseEnv: { PATH: process.env.PATH }, onWarning: (m) => warnings.push(m), ...extra });
const call = (args: unknown = {}) => ({ id: "c1", name: "bash", args });
const result = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
const textOf = (r: ToolResult) => r.content.map((c) => (c.type === "text" ? c.text : "")).join("");

const FAILURES: [string, string[]][] = [
  ["exit 1", sh("exit 1")],
  ["exit 1 with output", sh("echo Traceback >&2; exit 1")],
  ["a program that does not exist", ["/no/such/hook-program"]],
  ["killed by a signal", sh("kill -9 $$")],
];

describe("pre_tool", () => {
  test("exit 2 denies, with the reason, whatever fail_closed says", async () => {
    for (const failClosed of [false, true]) {
      const denied = await runner([{ command: sh("echo not on fridays; exit 2"), failClosed }]).preTool(call(), signal);
      expect(denied).toContain("not on fridays");
    }
  });

  test("a failing hook allows when fail_closed = false, and says so", async () => {
    for (const [name, command] of FAILURES) {
      warnings = [];
      expect([name, await runner([{ command }]).preTool(call(), signal)]).toEqual([name, undefined]);
      expect(warnings.join()).toContain("failed");
    }
  });

  test("a failing hook denies when fail_closed = true", async () => {
    for (const [name, command] of FAILURES) {
      const denied = await runner([{ command, failClosed: true }]).preTool(call(), signal);
      expect([name, denied?.includes("fail_closed")]).toEqual([name, true]);
    }
  });

  test("a timeout ends the whole process group, SIGTERM-proof children included", async () => {
    const command = sh(`trap '' TERM; sleep 30 & ${writePid("$!", "child.pid")}; wait`);
    const t0 = Date.now();
    const denied = await runner([{ command, timeoutS: 1, failClosed: true }]).preTool(call(), signal);
    expect(Date.now() - t0).toBeLessThan(6000);
    expect(denied).toContain("timed out");
    const pid = Number(await readFile(join(sb.cwd, "child.pid"), "utf8"));
    await Bun.sleep(100);
    expect(isPidAlive(pid)).toBe(false);
    expect(await runner([{ command: sh("sleep 30"), timeoutS: 1 }]).preTool(call(), signal)).toBeUndefined();
  }, 20_000);

  test("a cancelled hook never lets the call through", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    expect(await runner([{ command: sh("sleep 30") }]).preTool(call(), ac.signal)).toContain("cancelled");
  });

  test("what a finished hook leaves running is not put on the exit kill list", async () => {
    const before = liveBashGroups.size;
    await runner([{ command: sh(`sleep 5 >/dev/null 2>&1 & ${writePid("$!", "daemon.pid")}`) }]).preTool(call(), signal);
    expect(liveBashGroups.size).toBe(before);
    process.kill(Number(await readFile(join(sb.cwd, "daemon.pid"), "utf8")), "SIGKILL");
  });

  test("a background child holding the output does not hold the call up", async () => {
    const t0 = Date.now();
    await runner([{ command: sh("sleep 3 & echo ok") }]).preTool(call(), signal);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("a long payload is marked as cut in the environment and complete on stdin", async () => {
    const command = sh('printf %s "$KARSA_HOOK_PAYLOAD" > env.json; printf %s "$KARSA_HOOK_PAYLOAD_TRUNCATED" > cut.txt; cat > stdin.json');
    const long = "x".repeat(20_000) + "\nTAIL-OF-THE-ARGUMENT";
    await runner([{ command }]).preTool(call({ command: long }), signal);
    const env = await readFile(join(sb.cwd, "env.json"), "utf8");
    expect(env.length).toBeLessThanOrEqual(8192);
    expect(JSON.parse(env)).toMatchObject({ tool: "bash", truncated: true });
    expect(await readFile(join(sb.cwd, "cut.txt"), "utf8")).toBe("1");
    expect(JSON.parse(await readFile(join(sb.cwd, "stdin.json"), "utf8"))).toEqual({ tool: "bash", args: { command: long } });

    await runner([{ command }]).preTool(call({ command: "short" }), signal);
    expect(JSON.parse(await readFile(join(sb.cwd, "env.json"), "utf8"))).toEqual({ tool: "bash", args: { command: "short" } });
    expect(await readFile(join(sb.cwd, "cut.txt"), "utf8")).toBe("");
  });

  test("exit 0 never grants: a call that asks is still asked (denied headless)", async () => {
    const hooks = runner([{ command: sh("exit 0") }]);
    const gate = createGate({
      cwd: sb.cwd, mode: "unattended", rules: [], allow: [], allowAll: false, store: createMemoryRuleStore(),
      irreversibleTools: new Set(), defaultAllowTools: new Set(), knownTools: new Set(["bash"]), preToolHook: hooks.preTool,
    })!;
    const decision = await gate(
      { id: "c1", name: "bash", args: {}, describe: { action: "bash", resource: "make deploy", summary: "run" } },
      signal,
    );
    expect(decision).toMatchObject({ decision: "deny", source: "unattended" });
  });
});

describe("post_tool, stop, session_start", () => {
  test("post_tool: exit 2 marks the result, a failure only with fail_closed", async () => {
    const reported = await runner([{ event: "post_tool", command: sh("echo lint broke; exit 2") }]).postTool(call(), result("ok"));
    expect(reported.isError).toBe(true);
    expect(textOf(reported)).toContain("lint broke");
    const open = await runner([{ event: "post_tool", command: sh("exit 1") }]).postTool(call(), result("ok"));
    expect(open).toEqual(result("ok"));
    expect(warnings.join()).toContain("failed");
    const closed = await runner([{ event: "post_tool", command: sh("exit 1"), failClosed: true }]).postTool(call(), result("ok"));
    expect(closed.isError).toBe(true);
  });

  test("stop: rewake on a failed check, not on a hook that could not finish", async () => {
    const info = { nudges: 0, toolCallsSinceNudge: 0 };
    const stop = (h: Hook) => runner([{ event: "stop", ...h }]).stop(info);
    expect(await stop({ command: sh("echo tests fail; exit 1"), rewake: true })).toContain("tests fail");
    expect(await stop({ command: sh("exit 1") })).toBeUndefined();
    expect(await stop({ command: ["/no/such/hook-program"], rewake: true })).toBeUndefined();
    expect(await stop({ command: ["/no/such/hook-program"], rewake: true, failClosed: true })).toBeDefined();
  });

  test("rewake goes through the stop gate and stays limited", async () => {
    await writeTestConfig(sb, { extra: '[stop_gate]\nmax_nudges = 1\n[[hooks]]\nevent = "stop"\ncommand = ["false"]\nrewake = true\n' });
    const h = makeHarness(sb, { turns: [textReply("done"), textReply("done again"), textReply("never")] });
    expect(await runCli(["run", "-p", "go"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(2);
    expect(JSON.stringify(h.llm.requests[1]!.messages.at(-1))).toContain("stop hook");
  });

  test("hooks come from the user config only, and run with the agent-shell marker", async () => {
    const project = '[[hooks]]\nevent = "session_start"\ncommand = ["touch", "project-hook-ran"]\n';
    for (const dir of [".karsa", ".agents"]) {
      await mkdir(join(sb.cwd, dir), { recursive: true });
      await writeFile(join(sb.cwd, dir, "config.toml"), project);
    }
    await writeTestConfig(sb, {
      extra: '[[hooks]]\nevent = "session_start"\ncommand = ["sh", "-c", "printf %s $KARSA_AGENT_SHELL > user-hook-ran"]\n',
    });
    const h = makeHarness(sb, { turns: [textReply("done")] });
    expect(await runCli(["run", "-p", "go"], h.deps)).toBe(0);
    expect(await readFile(join(sb.cwd, "user-hook-ran"), "utf8")).toBe("1");
    expect(existsSync(join(sb.cwd, "project-hook-ran"))).toBe(false);
  });

  test("a denying hook stops the call in a session", async () => {
    await writeTestConfig(sb, { extra: '[[hooks]]\nevent = "pre_tool"\nmatch = "bash"\ncommand = ["sh", "-c", "exit 2"]\n' });
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "bash", args: { command: "echo x > ran.txt" } }]), textReply("done")],
    });
    await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    expect(existsSync(join(sb.cwd, "ran.txt"))).toBe(false);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("Blocked by user pre_tool hook");
  });

  test("an emergency stop keeps hooks from starting", async () => {
    const touch = (name: string) => ({ command: ["touch", name] });
    const hooks = runner(
      [{ ...touch("pre") }, { event: "post_tool", ...touch("post") }, { event: "stop", ...touch("stop") }, { event: "session_start", ...touch("start") }],
      { halted: () => "Emergency stop is active" },
    );
    expect(await hooks.preTool(call(), signal)).toContain("Emergency stop");
    await hooks.postTool(call(), result("ok"));
    await hooks.stop({ nudges: 0, toolCallsSinceNudge: 0 });
    await hooks.sessionStart();
    for (const name of ["pre", "post", "stop", "start"]) expect(existsSync(join(sb.cwd, name))).toBe(false);
  });
});
