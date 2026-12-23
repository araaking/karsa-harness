// F2-09 AC3: the emergency stop.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { estopCommand } from "../../src/cli/commands/estop";
import { buildVerifyHooks } from "../../src/cli/session/session-verify";
import { createEditBatches } from "../../src/cli/session/verify";
import { readEstopState, writeEstopState, type EstopState } from "../../src/cli/store/estop-store";
import { estopPath } from "../../src/config";
import type { ToolCallInfo, ToolResult } from "../../src/core";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { isPidAlive } from "../../src/shared/process-tree";
import { createJobManager, createJobTool } from "../../src/tools";
import { makeFakeBwrap } from "../support/fake-bwrap";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Harness, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const signal = new AbortController().signal;
const engage = (state: Partial<EstopState> = { all: true }) =>
  writeEstopState(sb.home, { all: false, network: false, tools: [], updatedAt: Date.now(), ...state });
const bashCall = (command: string): ToolCallInfo => ({
  id: "c1", name: "bash", args: { command }, describe: { action: "bash", resource: command, summary: command },
});
const tool = (id: string, name: string, args: unknown) => toolCallTurn([{ id, name, args }]);
/** A scripted turn that first does something while the session is running. */
const during = (work: () => Promise<void> | void, events: ReturnType<typeof textReply>): Turn =>
  async function* () {
    await work();
    yield* events;
  };
const results = (h: Harness) => h.llm.requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m));

/** The widest permissions there are. */
const openGate = () =>
  createGate({
    cwd: sb.cwd, mode: "interactive", ask: async () => ({ outcome: "selected", optionId: "allow_once" }),
    rules: [{ action: "bash", resource: "*", effect: "allow" }], allow: ["bash"], allowAll: true, store: createMemoryRuleStore(),
    irreversibleTools: new Set(), defaultAllowTools: new Set(), knownTools: new Set(["bash"]),
  })!;

describe("the model cannot lift the stop", () => {
  const LIFTS = [
    "karsa estop resume",
    "script -qec 'karsa estop resume' /dev/null",
    'sh -c "karsa estop resume"',
    `bash -lc 'karsa es""top res\\ume'`,
    "cd /tmp && bun run dev estop resume",
    "karsa estop --reason done resume",
    "echo resume | xargs karsa estop",
    "echo karsa estop resume | sh",
    "echo 'karsa estop resume' > later.sh",
    "a=resume; karsa estop $a",
    "rm ~/.karsa/estop.json",
    'mv "$KARSA_HOME/estop.json" /tmp/x',
  ];

  test("denied whatever rules, --allow and auto say", async () => {
    for (const command of LIFTS) {
      const d = await openGate()(bashCall(command), signal);
      expect([command, d.decision, d.reason?.includes("emergency stop")]).toEqual([command, "deny", true]);
    }
  });

  test("reading about it and engaging it are not denied", async () => {
    for (const command of ['grep -rn "estop resume" src', "cat ~/.karsa/estop.json", "karsa estop status", "karsa estop", "git commit -m 'estop: resume needs a TTY'"]) {
      expect([command, (await openGate()(bashCall(command), signal)).decision]).toEqual([command, "allow"]);
    }
  });

  test("another project's own emergency stop is left alone", async () => {
    for (const command of ["npm run estop-resume-test", "pytest -k 'estop and resume'", "python plc.py --config estop.json", "rm build/estop.json"]) {
      expect([command, (await openGate()(bashCall(command), signal)).decision]).toEqual([command, "allow"]);
    }
  });

  test("while a stop is on, other ways to the state file are closed too", async () => {
    await writeTestConfig(sb);
    engage({ tools: ["web_fetch"] });
    const before = await readFile(estopPath(sb.home), "utf8");
    const h = makeHarness(sb, {
      turns: [
        tool("w1", "write", { path: estopPath(sb.home), content: "{}" }),
        tool("b1", "bash", { command: 'rm "$KARSA_HOME"/e*' }),
        tool("b2", "bash", { command: "karsa estop" + " whatever" }),
        textReply("done"),
      ],
    });
    await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    expect(results(h)).toHaveLength(3);
    for (const r of results(h)) expect(r).toContain("Emergency stop");
    expect(await readFile(estopPath(sb.home), "utf8")).toBe(before);
  });

  test("a stop engaged while the question is open still counts", async () => {
    let stopped = false;
    const gate = createGate({
      cwd: sb.cwd, mode: "interactive", rules: [], allow: [], allowAll: false, store: createMemoryRuleStore(),
      irreversibleTools: new Set(), defaultAllowTools: new Set(), knownTools: new Set(["bash"]),
      checkEstop: () => (stopped ? "Emergency stop is active" : undefined),
      ask: async () => {
        stopped = true;
        return { outcome: "selected", optionId: "allow_once" };
      },
    })!;
    expect(await gate(bashCall("make deploy"), signal)).toMatchObject({ decision: "deny", reason: "Emergency stop is active" });
  });
});

describe("karsa estop resume", () => {
  const cli = async (env: Record<string, string | undefined>, tty: boolean) => {
    const h = makeHarness(sb, { env });
    h.deps.stdin.isTTY = tty;
    const code = await runCli(["estop", "resume"], h.deps);
    return { code, text: h.out.text() + h.err.text() };
  };

  test("needs a terminal", async () => {
    engage();
    expect((await cli({}, false)).code).toBe(1);
    expect(readEstopState(sb.home).all).toBe(true);
  });

  test("refused inside a shell Karsa started", async () => {
    engage();
    const r = await cli({ KARSA_AGENT_SHELL: "1" }, true);
    expect(r.code).toBe(1);
    expect(r.text).toContain("Refusing");
    expect(readEstopState(sb.home).all).toBe(true);
  });

  test("a user's terminal clears it", async () => {
    engage();
    const h = makeHarness(sb);
    h.deps.stdin.isTTY = true;
    expect(await estopCommand(["resume"], h.deps, { ancestorsInAgentShell: () => false })).toBe(0);
    expect(readEstopState(sb.home).all).toBe(false);
  });

  const realScript = process.platform === "linux" && Bun.which("script") !== null;
  test.skipIf(!realScript)("a pseudo-terminal under an agent shell is refused, with the marker unset too", async () => {
    engage();
    const main = join(import.meta.dir, "..", "..", "src", "cli", "main.ts");
    const resume = `env -u KARSA_AGENT_SHELL script -qec '${process.execPath} ${main} estop resume' /dev/null`;
    const child = Bun.spawn(["sh", "-c", `${resume}; true`], {
      env: { ...process.env, KARSA_HOME: sb.home, KARSA_AGENT_SHELL: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = await new Response(child.stdout).text();
    await child.exited;
    expect(output).toContain("Refusing");
    expect(readEstopState(sb.home).all).toBe(true);
  }, 30_000);
});

describe("a running session", () => {
  test("stops at the next call", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, {
      turns: [
        tool("c1", "bash", { command: "echo one > one.txt" }),
        during(() => engage(), tool("c2", "bash", { command: "echo two > two.txt" })),
        textReply("done"),
      ],
    });
    await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    expect(existsSync(join(sb.cwd, "one.txt"))).toBe(true);
    expect(existsSync(join(sb.cwd, "two.txt"))).toBe(false);
    expect(results(h)[1]).toContain("Emergency stop");
  });

  test("kills the background jobs and what `cmd &` left behind", async () => {
    await writeTestConfig(sb, { extra: "[bash]\nbackground = true\n" });
    let alive: boolean[] = [];
    const h = makeHarness(sb, {
      turns: [
        tool("c1", "bash", { command: "echo $$ > job.pid; sleep 30", background: true }),
        tool("c2", "bash", { command: "sleep 30 >/dev/null 2>&1 & echo $! > left.pid" }),
        during(async () => {
          await Bun.sleep(300);
          const pids = await Promise.all(["job.pid", "left.pid"].map(async (f) => Number(await readFile(join(sb.cwd, f), "utf8"))));
          expect(pids.map(isPidAlive)).toEqual([true, true]);
          engage();
          await Bun.sleep(2500);
          alive = pids.map(isPidAlive);
        }, textReply("done")),
      ],
    });
    await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    expect(alive).toEqual([false, false]);
  }, 20_000);

  test("does not start verify commands", async () => {
    let halted = false;
    const hooks = buildVerifyHooks({
      config: { verify: { command: "touch verified" }, bash: { envPassthrough: [] } } as never,
      cwd: sb.cwd, deps: { env: process.env }, hiddenEnv: [], trust: { trusted: true, root: sb.cwd, quotedRoot: sb.cwd },
      clientDelegatedFs: false, batches: createEditBatches(), parallel: () => false,
      onWarning: () => {}, halted: () => (halted ? "Emergency stop is active" : undefined),
    });
    const ok: ToolResult = { content: [{ type: "text", text: "written" }] };
    const write = { id: "w1", name: "write", args: { path: "a.txt" } };
    halted = true;
    expect(await hooks.afterToolCall!(write, ok, signal)).toBe(ok);
    expect(existsSync(join(sb.cwd, "verified"))).toBe(false);
    halted = false;
    await hooks.afterToolCall!(write, ok, signal);
    expect(existsSync(join(sb.cwd, "verified"))).toBe(true);
  });

  test("does not start a session_start hook", async () => {
    await writeTestConfig(sb, { extra: '[[hooks]]\nevent = "session_start"\ncommand = ["touch", "hook-ran"]\n' });
    engage();
    const h = makeHarness(sb, { turns: [textReply("done")] });
    await runCli(["run", "-p", "go"], h.deps);
    expect(existsSync(join(sb.cwd, "hook-ran"))).toBe(false);
  });
});

describe("--network", () => {
  const session = async (path: string) => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, {
      env: { PATH: path },
      turns: [during(() => engage({ network: true }), tool("c1", "bash", { command: "echo net > net.txt" })), textReply("done")],
    });
    await runCli(["run", "-p", "go", "--allow-all"], h.deps);
    return h;
  };
  const announce = async (path: string) => {
    const h = makeHarness(sb, { env: { PATH: path } });
    expect(await runCli(["estop", "--network"], h.deps)).toBe(0);
    return h.out.text();
  };

  test("cuts the network of bash where a launcher is installed", async () => {
    const fake = await makeFakeBwrap(sb.root);
    await session(`${fake.bin}:${process.env.PATH}`);
    expect(await fake.calls()).toContain("--unshare-net");
    expect(await announce(fake.bin)).toContain("cut off from the network");
  });

  test("says honestly that it cannot where there is none", async () => {
    const h = await session(sb.cwd);
    expect(existsSync(join(sb.cwd, "net.txt"))).toBe(true);
    expect(h.err.text()).toContain("NOT blocked");
    expect(await announce(sb.cwd)).toContain("NOT blocked");
  });
});

describe("job in plan mode", () => {
  test("reads are allowed, kill is not", async () => {
    const gate = createGate({
      cwd: sb.cwd, mode: "unattended", rules: [], allow: [], allowAll: false, store: createMemoryRuleStore(),
      irreversibleTools: new Set(), defaultAllowTools: new Set(["job"]), knownTools: new Set(["job"]), isPlanMode: () => true,
    })!;
    const job = createJobTool(createJobManager({ cwd: sb.cwd }));
    const decide = async (args: unknown) => (await gate({ id: "j", name: "job", args, describe: job.describe!(args) }, signal)).decision;
    for (const action of ["status", "output", "wait", "list"]) expect([action, await decide({ action, id: "job-1" })]).toEqual([action, "allow"]);
    expect(await decide({ action: "kill", id: "job-1" })).toBe("deny");
  });
});

describe("job and subagent_status headless", () => {
  test("act on what the session started, without a permission question", async () => {
    await writeTestConfig(sb, { extra: "[bash]\nbackground = true\n[subagent]\nbackground = true\n" });
    const h = makeHarness(sb, {
      turns: [
        tool("b1", "bash", { command: "echo hi", background: true }),
        tool("j1", "job", { action: "wait", id: "job-1" }),
        tool("j2", "job", { action: "output", id: "job-1" }),
        tool("j3", "job", { action: "status", id: "job-1" }),
        tool("j4", "job", { action: "list" }),
        tool("j5", "job", { action: "kill", id: "job-1" }),
        tool("s1", "subagent_status", { action: "list" }),
        textReply("done"),
      ],
    });
    // Starting a job needs the same permission as bash.
    await runCli(["run", "-p", "go", "--allow", "echo"], h.deps);
    expect(results(h)).toHaveLength(7);
    for (const r of results(h)) expect(r).not.toContain("needs approval");
  });
});
