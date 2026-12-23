import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryProvider } from "../../src/memory";
import { createGenericMcpMemoryProvider, splitCommandLine } from "../../src/memory/mcp-provider";
import type { MemoryProvider } from "../../src/memory";
import { alive, serverState, STATEFUL_SERVER, until, type ServerState } from "../support/mcp-state";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-memory-server.ts");
const SETTINGS = { command: "bun", args: ["run", FIXTURE], context_tool: "brief" };

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function tempCwd(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "karsa-genmem-"));
  return dir;
}

describe("generic MCP memory provider", () => {
  test("the registry knows it as \"mcp\"", () => {
    const p: MemoryProvider = createMemoryProvider("mcp", SETTINGS);
    expect(p.name).toBe("mcp");
  });

  test("start exposes the server tools (minus the context tool) with annotations mapped", async () => {
    const cwd = await tempCwd();
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    const session = await provider.start({ cwd, sessionId: "s1" });
    try {
      expect(session.tools.map((t) => t.name)).toEqual(["memory__recall", "memory__remember", "memory__wipe"]);
      expect(session.tools[0]!.readOnly).toBe(true);
      expect(session.tools[2]!.irreversible).toBe(true);
      expect(session.label).toContain("bun");
      const recall = await session.tools[0]!.execute("c1", { q: "deploy" });
      expect(JSON.stringify(recall.content)).toContain("found: deploy");
      const remembered = await session.tools[1]!.execute("c2", { text: "fridays" });
      expect(JSON.stringify(remembered.content)).toContain("saved: fridays");
      const brief = await session.contextProvider!.blocks();
      expect(brief).toEqual(["<memory-context>\nFACTS: deploy is on fridays\n</memory-context>"]);
    } finally {
      await session.stop();
    }
  });

  test("tools/list is followed across pages", async () => {
    const cwd = await tempCwd();
    const provider = createGenericMcpMemoryProvider({ ...SETTINGS, args: [...SETTINGS.args, "--paginate"] });
    const session = await provider.start({ cwd, sessionId: "s1" });
    try {
      expect(session.tools.map((t) => t.name)).toEqual(["memory__recall", "memory__remember", "memory__wipe"]);
    } finally {
      await session.stop();
    }
  });

  test("annotations: no destructiveHint means irreversible unless the tool is read-only", async () => {
    const cwd = await tempCwd();
    const session = await createGenericMcpMemoryProvider(SETTINGS).start({ cwd, sessionId: "s1" });
    try {
      const [recall, remember, wipe] = session.tools;
      expect(recall!.readOnly).toBe(true);
      expect(recall!.irreversible).toBeUndefined();
      expect(remember!.readOnly).toBeUndefined();
      expect(remember!.irreversible).toBe(true);
      expect(wipe!.irreversible).toBe(true);
    } finally {
      await session.stop();
    }
  });

  test("the server's child env has no API keys or tokens of Karsa, but does have the configured env", async () => {
    const cwd = await tempCwd();
    const old = { ...process.env };
    process.env.KARSA_PROBE_API_KEY = "sk-not-real";
    process.env.KARSA_PROBE_DATABASE_URL = "postgres://nope";
    process.env.KARSA_PROBE_PLAIN = "visible";
    try {
      const probe = ["--probe", "KARSA_PROBE_API_KEY", "--probe", "KARSA_PROBE_DATABASE_URL", "--probe", "KARSA_PROBE_PLAIN", "--probe", "OPERATOR_TOKEN"];
      const provider = createGenericMcpMemoryProvider({
        ...SETTINGS,
        args: [...SETTINGS.args, ...probe],
        env: { OPERATOR_TOKEN: "chosen-by-operator" },
      });
      const session = await provider.start({ cwd, sessionId: "s1" });
      try {
        const [block] = await session.contextProvider!.blocks();
        expect(block).toContain("KARSA_PROBE_API_KEY=<unset>");
        expect(block).toContain("KARSA_PROBE_DATABASE_URL=<unset>");
        expect(block).toContain("KARSA_PROBE_PLAIN=visible");
        expect(block).toContain("OPERATOR_TOKEN=chosen-by-operator");
      } finally {
        await session.stop();
      }
    } finally {
      for (const k of ["KARSA_PROBE_API_KEY", "KARSA_PROBE_DATABASE_URL", "KARSA_PROBE_PLAIN"]) {
        if (old[k] === undefined) delete process.env[k];
      }
    }
  });

  test("a custom tool_prefix renames the tools", async () => {
    const cwd = await tempCwd();
    const provider = createGenericMcpMemoryProvider({ ...SETTINGS, tool_prefix: "brain" });
    const session = await provider.start({ cwd, sessionId: "s1" });
    try {
      expect(session.tools[0]!.name).toBe("brain__recall");
    } finally {
      await session.stop();
    }
  });

  // A folder the user has not trusted must not be where the server starts (a bun-based one would run
  // its bunfig.toml preload).
  test.each([
    ["untrusted folder", false, undefined, "neutral"],
    ["trusted folder", true, undefined, "project"],
    ['cwd = "project" in an untrusted folder', false, "project", "project"],
    ['cwd = "home" in a trusted folder', true, "home", "neutral"],
  ] as const)("where the server starts: %s", async (_name, trusted, setting, expected) => {
    const cwd = realpathSync(await tempCwd());
    const neutralDir = join(cwd, "karsa-home", "mcp-cwd");
    const provider = createGenericMcpMemoryProvider({
      ...SETTINGS,
      args: [...SETTINGS.args, "--probe-cwd"],
      ...(setting !== undefined ? { cwd: setting } : {}),
    });
    const where = expected === "project" ? cwd : neutralDir;
    const session = await provider.start({ cwd, sessionId: "s1", folders: { trusted, neutralDir } });
    try {
      expect((await session.contextProvider!.blocks())[0]).toContain(`cwd=${where}\n`);
    } finally {
      await session.stop();
    }
    // `karsa doctor` and `karsa setup` start it too.
    const at = { cwd, folders: { trusted, neutralDir } };
    expect((await provider.doctor(at))[0]!.status).toBe("pass");
    expect(existsSync(neutralDir)).toBe(expected === "neutral");
    const said: string[] = [];
    await provider.setup(
      { info: (m) => said.push(m), confirm: async () => true, input: async (_q, def) => def ?? "" },
      { yes: true, cwd, options: {}, folders: at.folders },
    );
    expect(said.join("\n")).toContain("Connected to the memory server");
  });

  test("doctor connects and lists what it found", async () => {
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    const checks = await provider.doctor();
    expect(checks[0]!.status).toBe("pass");
    expect(checks[0]!.detail).toContain("4 tool(s)");
    expect(checks[1]).toMatchObject({ name: "memory context tool", status: "pass" });
  });

  test("doctor fails clearly without a command, and start rejects an unknown binary", async () => {
    const noCmd = createGenericMcpMemoryProvider({});
    const checks = await noCmd.doctor();
    expect(checks[0]).toMatchObject({ status: "fail" });
    expect(checks[0]!.detail).toContain("[memory.mcp]");

    const cwd = await tempCwd();
    const broken = createGenericMcpMemoryProvider({ command: "definitely-not-a-real-binary-karsa-xyz" });
    await expect(broken.start({ cwd, sessionId: "s1" })).rejects.toThrow();
  });

  test("setup with a given command connects and reports the tools", async () => {
    const infos: string[] = [];
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    await provider.setup(
      {
        info: (m) => infos.push(m),
        confirm: async () => true,
        input: async () => "",
      },
      { yes: true, cwd: await tempCwd(), options: {} },
    );
    expect(infos.join("\n")).toContain("4 tool(s)");
  });

  test("setup without a command asks for one, shows the config to keep, and refuses an empty answer", async () => {
    const infos: string[] = [];
    const io = (answer: string) => ({ info: (m: string) => void infos.push(m), confirm: async () => true, input: async () => answer });
    const provider = createGenericMcpMemoryProvider({});
    await provider.setup(io(`bun run ${JSON.stringify(FIXTURE)}`), { yes: false, cwd: await tempCwd(), options: {} });
    expect(infos.join("\n")).toContain('command = "bun"');
    expect(infos.join("\n")).toContain("tool(s)");
    await expect(createGenericMcpMemoryProvider({}).setup(io("  "), { yes: false, cwd: await tempCwd(), options: {} })).rejects.toThrow("No command given");
    await expect(createGenericMcpMemoryProvider({}).setup(io("x"), { yes: true, cwd: await tempCwd(), options: {} })).rejects.toThrow("No command given");
  });

  test("splitCommandLine handles quoting", () => {
    expect(splitCommandLine(`my server --token "a b" 'c d'`)).toEqual(["my", "server", "--token", "a b", "c d"]);
    expect(splitCommandLine("")).toEqual([]);
  });
});

describe("generic MCP memory provider: a lost server is restarted (F1-19)", () => {
  let state: ServerState | undefined;
  afterEach(async () => {
    await state?.cleanup();
    state = undefined;
  });

  async function start(flags: string[] = []) {
    state = await serverState();
    const provider = createGenericMcpMemoryProvider({ command: process.execPath, args: [STATEFUL_SERVER, state.dir, ...flags] });
    const session = await provider.start({ cwd: state.dir, sessionId: "s1" });
    const run = (name: string) => session.tools.find((t) => t.name === `memory__${name}`)!.execute("c", {});
    return { state, session, run };
  }

  test("after the server dies the next call works on a new process; a write under it is not repeated", async () => {
    const { state, session, run } = await start();
    try {
      await state.kill();
      expect(JSON.stringify(await run("append"))).toContain("appended");
      expect(state.pids()).toHaveLength(2);

      const died = await run("append_crash");
      expect(died.isError).toBe(true);
      expect(JSON.stringify(died.content)).toContain("not retried");
      expect(state.executed()).toBe(2);
      expect(JSON.stringify(await run("echo"))).toContain("echo:");
      expect(state.pids()).toHaveLength(3);
    } finally {
      await session.stop();
    }
  });

  test('an error reply that says "connection closed" does not restart the server (#30)', async () => {
    const { state, session, run } = await start();
    try {
      expect((await run("dberr")).isError).toBe(true);
      expect(state.pids()).toHaveLength(1);
    } finally {
      await session.stop();
    }
  });

  test("stop() while a restart is in flight leaves no server behind", async () => {
    const { state, session, run } = await start(["--slow-restart"]);
    const call = run("crash");
    expect(await until(() => state.pids().length === 2)).toBe(true);
    await session.stop();
    await call;
    expect(state.pids().filter(alive)).toEqual([]);
    expect(state.pids()).toHaveLength(2);
  });
});
