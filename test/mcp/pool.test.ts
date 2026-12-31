// Sessions of one process that use one MCP server together (audit PERF-07).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connectMcpServers, type ConnectOptions, type McpServerPool, type McpStdioServer } from "../../src/mcp";
import { createMcpPool, POOL_IDLE_MS } from "../../src/mcp/pool";
import { parseConfig } from "../../src/config";
import { loadConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { makeSandbox, writeTestConfig } from "../cli/helpers";
import { startWeb, webHeaders } from "../cli/web-support";
import { alive, serverState, STATEFUL_SERVER, until, type ServerState } from "../support/mcp-state";

function clock() {
  const armed = new Map<object, () => void>();
  return {
    after(ms: number, fn: () => void) {
      expect(ms).toBe(POOL_IDLE_MS);
      const key = {};
      armed.set(key, fn);
      return () => void armed.delete(key);
    },
    get waiting() {
      return armed.size;
    },
    tick() {
      for (const [key, fn] of [...armed]) armed.delete(key), fn();
    },
  };
}

describe("the pool", () => {
  const connection = (name: string, log: string[]) => ({ name, gone: false, spent() { return this.gone; }, close: async () => void log.push(`close ${name}`) });

  test("one start for all who ask at once; closed a while after the last one left, and not when another came", async () => {
    const [log, time] = [[] as string[], clock()];
    const pool = createMcpPool<ReturnType<typeof connection>>({ after: time.after, onWarning: () => {} });
    const start = async () => (log.push("start"), connection("a", log));
    const [one, two] = await Promise.all([pool.acquire("k", start), pool.acquire("k", start)]);
    expect(one.connection).toBe(two.connection);
    await one.release();
    await one.release(); // twice is once
    expect(time.waiting).toBe(0);
    await two.release();
    expect(time.waiting).toBe(1);
    const three = await pool.acquire("k", start);
    expect(time.waiting).toBe(0);
    await three.release();
    time.tick();
    await Bun.sleep(0);
    expect(log).toEqual(["start", "close a"]);
    await (await pool.acquire("k", start)).release();
    expect(log.filter((l) => l === "start")).toHaveLength(2);
  });

  test("another key is another connection; a failed start fails for its waiters and is tried again by the next", async () => {
    const [log, time] = [[] as string[], clock()];
    const pool = createMcpPool<ReturnType<typeof connection>>({ after: time.after, onWarning: () => {} });
    const [a, b] = await Promise.all([pool.acquire("a", async () => connection("a", log)), pool.acquire("b", async () => connection("b", log))]);
    expect(a.connection).not.toBe(b.connection);
    let starts = 0;
    const broken = async () => {
      starts++;
      throw new Error("no such program");
    };
    const failed = await Promise.allSettled([pool.acquire("c", broken), pool.acquire("c", broken)]);
    expect([failed.map((f) => f.status), starts]).toEqual([["rejected", "rejected"], 1]);
    expect((await pool.acquire("c", async () => connection("c", log))).connection.name).toBe("c");
  });

  test("one that is gone for good is replaced for new sessions, and closed by the last that had it", async () => {
    const [log, time] = [[] as string[], clock()];
    const pool = createMcpPool<ReturnType<typeof connection>>({ after: time.after, onWarning: () => {} });
    const old = await pool.acquire("k", async () => connection("old", log));
    old.connection.gone = true;
    const fresh = await pool.acquire("k", async () => connection("new", log));
    expect(fresh.connection.name).toBe("new");
    await old.release();
    expect(log).toEqual(["close old"]); // at once: nobody will ask for it again
    expect(time.waiting).toBe(0);
  });

  test("closeAll closes what is used, idle or still starting, and nothing starts after it", async () => {
    const [log, time] = [[] as string[], clock()];
    const pool = createMcpPool<ReturnType<typeof connection>>({ after: time.after, onWarning: () => {} });
    const used = await pool.acquire("used", async () => connection("used", log));
    await (await pool.acquire("idle", async () => connection("idle", log))).release();
    const starting = pool.acquire("slow", async () => (await Bun.sleep(20), connection("slow", log)));
    await pool.closeAll();
    expect(log.sort()).toEqual(["close idle", "close slow", "close used"]);
    expect(time.waiting).toBe(0);
    await used.release();
    await (await starting).release();
    expect(log).toHaveLength(3);
    await expect(pool.acquire("x", async () => connection("x", log))).rejects.toThrow("being stopped");
  });
});

describe("connectMcpServers with a pool", () => {
  let state: ServerState;
  let time: ReturnType<typeof clock>;
  let pool: McpServerPool;
  let warnings: string[];
  beforeEach(async () => {
    state = await serverState();
    time = clock();
    warnings = [];
    pool = createMcpPool({ after: time.after, onWarning: (m) => warnings.push(m) });
  });
  afterEach(async () => {
    await pool.closeAll();
    await state.cleanup();
  });

  const server = (over: Partial<McpStdioServer> = {}): McpStdioServer => ({ name: "s", command: process.execPath, args: [STATEFUL_SERVER, state.dir], env: {}, shared: true, trusted: true, ...over });
  const connect = (s: McpStdioServer, over: Partial<ConnectOptions> = {}) =>
    connectMcpServers([s], { cwd: state.dir, env: process.env, onWarning: () => {}, frameResults: false, pool, reconnect: { backoffMs: 1 }, ...over });
  const call = async (mcp: Awaited<ReturnType<typeof connect>>, name: string, args = {}) => {
    const r = await mcp.tools.find((t) => t.name === `mcp__s__${name}`)!.execute("1", args, new AbortController().signal);
    return r.content.map((c) => ("text" in c ? c.text : "")).join("");
  };

  test("two sessions use one process, each with its own tools and limits; it ends after the last one left", async () => {
    const [a, b] = await Promise.all([connect(server(), { capText: (t) => `A ${t}` }), connect(server(), { capText: (t) => `B ${t}` })]);
    expect(state.pids()).toHaveLength(1);
    expect(await call(a, "echo", { text: "x" })).toStartWith("A echo: x");
    await a.stop();
    expect(await call(b, "echo", { text: "y" })).toStartWith("B echo: y");
    await b.stop();
    expect(alive(state.pids()[0]!)).toBe(true); // the next session need not wait for a start
    time.tick();
    expect(await until(() => !alive(state.pids()[0]!))).toBe(true);
  });

  test("another folder, environment, argument or trust is another process, and so is a server that is not shared", async () => {
    const sessions = await Promise.all([
      connect(server()),
      connect(server(), { cwd: process.cwd() }),
      connect(server(), { env: { ...process.env, OTHER: "1" } }),
      connect(server({ env: { TOKEN: "x" } })),
      connect(server({ trusted: false })),
      connect(server({ shared: false })),
      connect(server(), { pool: undefined as never }),
    ]);
    expect(new Set(state.pids()).size).toBe(7);
    await Promise.all(sessions.map((s) => s.stop()));
    expect(time.waiting).toBe(5);
  });

  test("a server that died is restarted once for all; a call that may have run is not repeated", async () => {
    const [a, b] = await Promise.all([connect(server()), connect(server())]);
    await state.kill();
    const answers = await Promise.all([call(a, "echo", { text: "a" }), call(b, "echo", { text: "b" })]);
    expect(answers).toEqual([expect.stringContaining("echo: a"), expect.stringContaining("echo: b")]);
    expect(state.pids()).toHaveLength(2);
    expect(await call(a, "append_crash")).toContain("NOT re-executed");
    expect(state.executed()).toBe(1);
    expect(await call(b, "echo", { text: "c" })).toContain("echo: c");
    await Promise.all([a.stop(), b.stop()]);
  });

  test("one that has no restart left is not given to new sessions", async () => {
    const a = await connect(server(), { reconnect: { max: 0 } });
    await state.kill();
    expect(await call(a, "echo")).toContain("not restarted any more");
    const b = await connect(server(), { reconnect: { max: 0 } });
    expect(await call(b, "echo", { text: "new" })).toContain("echo: new");
    expect(state.pids()).toHaveLength(2);
    await Promise.all([a.stop(), b.stop()]);
  });
});

describe("shared = true", () => {
  test("is read for command and url servers, and must be a boolean", async () => {
    const parse = (extra: string) => parseConfig(`[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "http://localhost:1/v1"\n[memory]\nprovider = "none"\n${extra}`, { defaultMemoryProvider: "none" });
    const config = parse('[mcp.servers.a]\ncommand = "x"\nshared = true\n[mcp.servers.b]\nurl = "https://b.test"\nshared = true\n[mcp.servers.c]\ncommand = "y"\n');
    const inputs = await loadConfiguredMcpServers({ config, cwd: "/nowhere", trust: { trusted: true, root: "/", quotedRoot: "/" }, onWarning: () => {} });
    expect(inputs.map((s) => [s.name, s.shared])).toEqual([["a", true], ["b", true], ["c", undefined]]);
    expect(() => parse('[mcp.servers.a]\ncommand = "x"\nshared = "yes"\n')).toThrow("shared");
  });

  test("karsa serve: sessions of one folder use one process, and closing the server ends it", async () => {
    const state = await serverState();
    const sb = await makeSandbox();
    const entry = (name: string, shared: boolean) =>
      `[mcp.servers.${name}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([STATEFUL_SERVER, state.dir])}\nshared = ${shared}\n`;
    await writeTestConfig(sb, { extra: entry("both", true) });
    const web = await startWeb(sb);
    try {
      const open = async () => {
        const res = await fetch(`${web.base}/api/sessions`, { method: "POST", headers: webHeaders(web.server.token), body: JSON.stringify({ cwd: sb.cwd }) });
        expect(res.status).toBe(200);
      };
      await Promise.all([open(), open(), open()]);
      expect(state.pids()).toHaveLength(1);
      expect(alive(state.pids()[0]!)).toBe(true);
    } finally {
      await web.server.close();
    }
    expect(await until(() => !alive(state.pids()[0]!))).toBe(true);
    await state.cleanup();
    await sb.cleanup();
  }, 30_000);
});
