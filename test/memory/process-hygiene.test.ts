import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { openStdioMcp } from "../../src/memory/stdio-mcp";
import { buildChildEnv, MAX_CLI_STREAM_BYTES, runCli } from "../../src/memory/ingatan/cli-runner";
import { isPidAlive as isAlive, terminateTree } from "../../src/shared/process-tree";
import { createIngatanProvider } from "../../src/memory/ingatan/provider";
import type { CliRunner } from "../../src/memory/ingatan/cli-runner";
import type { McpConnection } from "../../src/memory/ingatan/mcp";
import { launcherTree, type LauncherTree } from "../support/launcher-tree";

const posix = process.platform !== "win32";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitDead(pid: number, ms = 4000): Promise<boolean> {
  const t = Date.now();
  while (isAlive(pid)) {
    if (Date.now() - t > ms) return false;
    await sleep(40);
  }
  return true;
}

const saved: Record<string, string | undefined> = {};
function setEnv(name: string, value: string): void {
  if (!(name in saved)) saved[name] = process.env[name];
  process.env[name] = value;
}
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete saved[k];
  }
});

describe("buildChildEnv (the ingatan child)", () => {
  test("API keys and other secrets of Karsa itself are not inherited; INGATAN_* and ordinary variables are", () => {
    setEnv("OPENAI_API_KEY", "sk-test-not-real");
    setEnv("KARSA_WEB_TOKEN", "web");
    setEnv("DATABASE_URL", "postgres://x");
    setEnv("INGATAN_HOME", "/tmp/ing-home");
    setEnv("INGATAN_API_KEY", "ing-own-key");
    const env = buildChildEnv(undefined);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.KARSA_WEB_TOKEN).toBeUndefined();
    expect(env.DATABASE_URL).toBeUndefined();
    expect(env.INGATAN_HOME).toBe("/tmp/ing-home");
    expect(env.INGATAN_API_KEY).toBe("ing-own-key");
    // Windows spells it `Path`.
    expect(Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1]).toBe(process.env.PATH!);
    expect(env.INGATAN_AGENT).toBe("karsa");
  });

  test("variables the operator sets in the settings env are passed even when they look secret", () => {
    const env = buildChildEnv({ EMBEDDING_API_KEY: "chosen-on-purpose" });
    expect(env.EMBEDDING_API_KEY).toBe("chosen-on-purpose");
  });
});

describe("runCli bounds", () => {
  test("stdout and stderr are capped; the child is still reaped", async () => {
    const r = await runCli(process.execPath, ["-e", `
      const chunk = "x".repeat(65536);
      for (let i = 0; i < 160; i++) { process.stdout.write(chunk); process.stderr.write(chunk); }
    `], { cwd: process.cwd(), timeoutMs: 20_000 });
    expect(r.code).toBe(0);
    expect(r.stdout.length).toBeLessThan(MAX_CLI_STREAM_BYTES + 200);
    expect(r.stdout).toContain("[output truncated");
    expect(r.stderr).toContain("[output truncated");
  }, 30_000);

  test("small output is returned whole", async () => {
    const r = await runCli(process.execPath, ["-e", "console.log('hi')"], { cwd: process.cwd() });
    expect(r).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
  });

  test.skipIf(!posix)("a timeout kills the whole tree, not just the launcher", async () => {
    const r = await runCli("sh", ["-c", "sleep 60 & echo $!; wait"], { cwd: process.cwd(), timeoutMs: 600 });
    expect(r.code).toBeNull();
    expect(r.stderr).toContain("timed out");
    const pid = Number(r.stdout.trim());
    expect(pid).toBeGreaterThan(1);
    expect(await waitDead(pid)).toBe(true);
  }, 15_000);
});

describe("openStdioMcp leaves no process behind (BUG-53)", () => {
  let tree: LauncherTree | undefined;
  const launch = async (mode: "serves" | "mute", startTimeoutMs: number) => {
    tree = await launcherTree(join(import.meta.dir, "fixtures", "fake-memory-server.ts"));
    return openStdioMcp({
      command: "sh",
      args: tree.args(mode),
      cwd: tree.dir,
      env: { PATH: process.env.PATH! },
      startTimeoutMs,
    });
  };
  afterEach(async () => {
    await tree?.cleanup();
    tree = undefined;
  });

  test.skipIf(!posix)("close() ends the launcher, its background child and the grandchild", async () => {
    const mcp = await launch("serves", 15_000);
    const pids = await tree!.started();
    expect(pids.filter(isAlive)).toHaveLength(3);
    await mcp.close();
    for (const pid of pids) expect(await waitDead(pid, 1000)).toBe(true);
  }, 20_000);

  test.skipIf(!posix)("a server that never answers the handshake leaves nothing behind either", async () => {
    // The client gives up and closes the transport by itself.
    await expect(launch("mute", 1500)).rejects.toThrow();
    expect(tree!.pids()).toHaveLength(3);
    for (const pid of tree!.pids()) expect(await waitDead(pid, 1000)).toBe(true);
  }, 20_000);
});

describe("terminateTree", () => {
  test.skipIf(!posix)("escalates to SIGKILL for a process that ignores SIGTERM", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn("sh", ["-c", "trap '' TERM; while true; do sleep 1; done"], { stdio: "ignore" });
    const pid = child.pid!;
    await sleep(150);
    await terminateTree(pid, 300);
    expect(await waitDead(pid)).toBe(true);
  }, 15_000);
});

describe("episode capture is serialised per session", () => {
  test("two quick turns never run two captures at once, and keep their order", async () => {
    let running = 0;
    let maxRunning = 0;
    const order: string[] = [];
    const runner: CliRunner = async (_cmd, args, opts) => {
      if (args[0] === "episode" && args[1] === "capture" && args[2] === "--help") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "episode") {
        running++;
        maxRunning = Math.max(maxRunning, running);
        order.push(JSON.parse(opts.stdin ?? "{}").user_text);
        await sleep(60);
        running--;
        return { code: 0, stdout: JSON.stringify({ captured: true }), stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const conn: McpConnection = {
      tools: [{ name: "brief", description: "", inputSchema: {} }],
      async callTool() {
        return { texts: ["# Ingatan brief: a / karsa"], isError: false };
      },
      async close() {},
    };
    const provider = createIngatanProvider({}, { runner, connect: async () => conn });
    const session = await provider.start({ cwd: process.cwd(), sessionId: "s1" });
    const snap = (n: number) => ({ userText: `turn ${n}`, assistantText: "ok", sessionId: "s1", stopReason: "end_turn" as const });
    await session.onTurnEnd(snap(1) as never);
    await session.onTurnEnd(snap(2) as never);
    await session.onTurnEnd(snap(3) as never);
    await session.stop();
    expect(order).toEqual(["turn 1", "turn 2", "turn 3"]);
    expect(maxRunning).toBe(1);
  }, 15_000);
});
