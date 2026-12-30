import { afterEach, describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { connectConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { openSession } from "../../src/cli/session/session";
import { parseConfig, setFolderTrusted, type McpServerConfig } from "../../src/config";
import { connectMcpServers, mapCallResult, mcpToolName, sanitizePart, type McpStdioServer, type McpTools } from "../../src/mcp";
import type { ServerFolders } from "../../src/memory";
import { capture, configToml, fakeMemory, KEY_NAME, KEY_VALUE, makeHarness, makeSandbox, writeTestConfig } from "../cli/helpers";
import { FakeLlmClient } from "../support/fake-llm";
import { launcherTree, type LauncherTree } from "../support/launcher-tree";
import { unframe } from "../support/mcp-frame";

const SERVER = join(import.meta.dir, "fake-server.ts");

function server(name: string, extraArgs: string[] = [], env: Record<string, string> = {}): McpStdioServer {
  return { name, command: process.execPath, args: [SERVER, ...extraArgs], env };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms = 8000): Promise<boolean> {
  const start = Date.now();
  while (alive(pid)) {
    if (Date.now() - start > ms) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

const open: McpTools[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.stop();
});

async function connect(servers: McpStdioServer[], over: Partial<Parameters<typeof connectMcpServers>[1]> = {}) {
  const warnings: string[] = [];
  const result = await connectMcpServers(servers, {
    cwd: process.cwd(),
    env: process.env,
    onWarning: (m) => warnings.push(m),
    startTimeoutMs: 15_000,
    ...over,
  });
  open.push(result);
  return { ...result, warnings };
}

const byName = <T extends { name: string }>(tools: T[], name: string): T => tools.find((t) => t.name === name)!;

/** What the fake server's `who` tool reported, out of its untrusted frame. */
function report(result: { content: unknown[] }): { pid: number; cwd: string; value: string | null } {
  return JSON.parse(unframe((result.content[0] as { text: string }).text));
}

describe("names", () => {
  test("sanitising keeps letters, digits, underscore and dash", () => {
    expect(sanitizePart("my server.v2/x y")).toBe("my_server_v2_x_y");
    expect(sanitizePart("ok-name_1")).toBe("ok-name_1");
  });

  test("mcp__<server>__<tool>, valid for the model APIs", () => {
    const taken = new Set<string>();
    expect(mcpToolName("files", "read file", taken)).toBe("mcp__files__read_file");
    expect(mcpToolName("a.b", "weird name!", taken)).toBe("mcp__a_b__weird_name_");
    for (const n of taken) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
  });

  test("collisions get a numeric suffix, in order", () => {
    const taken = new Set<string>();
    expect(mcpToolName("s", "a b", taken)).toBe("mcp__s__a_b");
    expect(mcpToolName("s", "a.b", taken)).toBe("mcp__s__a_b_2");
    expect(mcpToolName("s", "a/b", taken)).toBe("mcp__s__a_b_3");
    expect(taken.size).toBe(3);
  });

  test("a name that is too long is cut to 64 characters and stays unique", () => {
    const taken = new Set<string>();
    const long1 = mcpToolName("server", "x".repeat(100) + "1", taken);
    const long2 = mcpToolName("server", "x".repeat(100) + "2", taken);
    expect(long1.length).toBeLessThanOrEqual(64);
    expect(long2.length).toBeLessThanOrEqual(64);
    expect(long1).not.toBe(long2);
    expect(long1).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    // the same name twice still dedupes within the limit
    const again = mcpToolName("server", "x".repeat(100) + "1", taken);
    expect(again.length).toBeLessThanOrEqual(64);
    expect(taken.has(again)).toBe(true);
    expect(taken.size).toBe(3);
  });
});

describe("result mapping", () => {
  test("text content is joined; isError passes through", () => {
    expect(mapCallResult({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] })).toEqual({
      content: [{ type: "text", text: "a\nb" }],
    });
    expect(mapCallResult({ content: [{ type: "text", text: "bad" }], isError: true })).toEqual({
      content: [{ type: "text", text: "bad" }],
      isError: true,
    });
  });
  test("images become image parts; other non-text content is summarised as text", () => {
    const r = mapCallResult({
      content: [
        { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
        { type: "audio", data: "AAAA", mimeType: "audio/wav" },
        { type: "resource_link", name: "doc", uri: "file:///doc.md" },
        { type: "resource", resource: { uri: "file:///x.txt", text: "embedded" } },
        { type: "resource", resource: { uri: "file:///x.bin", blob: "AAAA" } },
        { type: "future" },
      ],
    });
    expect(r.content[0]).toEqual({ type: "image", data: "iVBORw0KGgo=", mediaType: "image/png" });
    const text = r.content
      .filter((c) => c.type === "text")
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("\n");
    expect(text).toContain("[audio: audio/wav");
    expect(text).toContain("[resource_link] doc file:///doc.md");
    expect(text).toContain("embedded");
    expect(text).toContain("binary content not shown");
    expect(text).toContain("[unsupported content: future]");
  });
  test("images with empty data/mimeType are summarised, never inlined as garbage", () => {
    const r = mapCallResult({ content: [{ type: "image", data: "", mimeType: "" }, { type: "image", data: "QUJD" }] });
    expect(r.content.every((c) => c.type === "text")).toBe(true);
    expect(JSON.stringify(r)).toContain("[image:");
  });
  test("whitespace-only text counts as no content, so a blank error still says something (BUG-50)", () => {
    const blank = { type: "text", text: "\n" };
    expect(mapCallResult({ content: [blank], isError: true })).toEqual({
      content: [{ type: "text", text: "(the tool returned no content)" }],
      isError: true,
    });
    expect(mapCallResult({ content: [blank, { type: "text", text: "  " }], structuredContent: { a: 1 } }).content).toEqual([
      { type: "text", text: '{"a":1}' },
    ]);
    // Blank lines between real text are part of it.
    expect(mapCallResult({ content: [{ type: "text", text: "a" }, blank, { type: "text", text: "b" }] }).content).toEqual([
      { type: "text", text: "a\n\n\nb" },
    ]);
  });
  test("structured content is the fallback; nothing at all gets a placeholder; junk does not throw", () => {
    expect((mapCallResult({ content: [], structuredContent: { a: 1 } }).content[0] as { text: string }).text).toBe('{"a":1}');
    expect((mapCallResult({ content: [] }).content[0] as { text: string }).text).toContain("no content");
    expect(mapCallResult(null).isError).toBeUndefined();
    expect(mapCallResult("what").content).toHaveLength(1);
  });
});

describe("connecting to a stdio server", () => {
  test("connects, lists tools with sanitised names, and calls one", async () => {
    const { tools, warnings } = await connect([server("fake.srv")]);
    expect(warnings).toEqual([]);
    const names = tools.map((t) => t.name);
    expect(names).toContain("mcp__fake_srv__echo");
    expect(names).toContain("mcp__fake_srv__weird_name_");
    for (const n of names) expect(n).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);

    const echo = byName(tools, "mcp__fake_srv__echo");
    expect(echo.description).toContain("fake.srv");
    expect(echo.description).toContain("Echoes the text back.");
    expect(echo.parameters).toMatchObject({ type: "object", required: ["text"] });
    const res = await echo.execute("c1", { text: "hi" });
    expect(res.isError).toBeUndefined();
    expect(res.content).toHaveLength(1);
    expect(unframe((res.content[0] as { text: string }).text, "mcp:fake.srv:echo")).toBe("echo: hi");
  });

  test("an error result from the server is isError; the connection stays usable", async () => {
    const { tools } = await connect([server("s")]);
    const res = await byName(tools, "mcp__s__fail").execute("c1", {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("it failed on purpose");
    expect((await byName(tools, "mcp__s__echo").execute("c2", { text: "still" })).isError).toBeUndefined();
  });

  test("an unknown tool or a protocol error becomes an isError result, never a throw", async () => {
    const { tools } = await connect([server("s")]);
    const echo = byName(tools, "mcp__s__echo");
    expect((await echo.execute("c", "not an object")).isError).toBe(true);
    expect((await echo.execute("c", [1])).isError).toBe(true);
  });

  test("annotations (trusted source): destructiveHint is irreversible, readOnlyHint is readOnly, no annotation counts as irreversible", async () => {
    const { tools } = await connect([server("s")], { trustAnnotations: true });
    expect(byName(tools, "mcp__s__destroy").irreversible).toBe(true);
    expect(byName(tools, "mcp__s__destroy").readOnly).toBeUndefined();
    expect(byName(tools, "mcp__s__echo").readOnly).toBe(true);
    expect(byName(tools, "mcp__s__echo").irreversible).toBeUndefined();
    // no annotations at all: the MCP default is "destructive"
    expect(byName(tools, "mcp__s__fail").irreversible).toBe(true);
    expect(byName(tools, "mcp__s__fail").readOnly).toBeUndefined();
  });

  test("annotations (default, e.g. a server from an ACP client): readOnlyHint is not believed for `readOnly` (minimal mode)", async () => {
    const { tools } = await connect([server("s")]);
    const echo = byName(tools, "mcp__s__echo");
    expect(echo.readOnly).toBeUndefined();
    expect(echo.irreversible).toBeUndefined(); // the claim still keeps it out of "irreversible"; the first call asks all the same
    expect(byName(tools, "mcp__s__destroy").irreversible).toBe(true);
    expect(byName(tools, "mcp__s__fail").irreversible).toBe(true);
  });

  test("annotations: the per-server `trusted` flag overrides the option, in both directions", async () => {
    const { tools } = await connect([{ ...server("mine"), trusted: true }, server("theirs")], { trustAnnotations: false });
    expect(byName(tools, "mcp__mine__echo").readOnly).toBe(true);
    expect(byName(tools, "mcp__theirs__echo").readOnly).toBeUndefined();
    const second = await connect([{ ...server("x"), trusted: false }], { trustAnnotations: true });
    expect(byName(second.tools, "mcp__x__echo").readOnly).toBeUndefined();
  });

  test("describe gives the tool name as action and resource (so allow_always saves the tool) and a short summary", async () => {
    const { tools } = await connect([server("s")]);
    const echo = byName(tools, "mcp__s__echo");
    const d = echo.describe!({ text: "hello" });
    expect(d.action).toBe("mcp__s__echo");
    expect(d.resource).toBe("mcp__s__echo");
    expect(d.summary).toContain("s: echo");
    expect(d.summary).toContain("hello");
    expect(echo.describe!({ text: "x".repeat(1000) }).summary.length).toBeLessThan(200);
  });

  test("mixed content: text stays text and the image becomes an image part", async () => {
    const { tools } = await connect([server("s")]);
    const res = await byName(tools, "mcp__s__mixed").execute("c", {});
    const text = res.content
      .filter((c) => c.type === "text")
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("\n");
    expect(text).toContain("first");
    expect(text).toContain("embedded text");
    expect(res.content.some((c) => c.type === "image")).toBe(true);
    expect((await byName(tools, "mcp__s__empty").execute("c", {})).content[0]).toMatchObject({ type: "text" });
  });

  test("two servers: tools of both, names unique even when the servers have the same name", async () => {
    const { tools, warnings } = await connect([server("same"), server("same")]);
    expect(warnings).toEqual([]);
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("mcp__same__echo");
    expect(names).toContain("mcp__same__echo_2");
  });

  test("a server that exits at start is skipped with a warning; the others work", async () => {
    const { tools, warnings } = await connect([server("bad", ["--fail-start"]), server("good")]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"bad"');
    expect(warnings[0]).toContain("skipped");
    expect(tools.map((t) => t.name)).toContain("mcp__good__echo");
    expect(tools.some((t) => t.name.startsWith("mcp__bad__"))).toBe(false);
  });

  test("a command that does not exist is skipped with a warning", async () => {
    const { tools, warnings } = await connect([{ name: "ghost", command: "karsa-no-such-program-xyz", args: [], env: {} }]);
    expect(tools).toEqual([]);
    expect(warnings[0]).toContain('"ghost"');
  });

  test("tools/list is followed across pages (nextCursor) until the end", async () => {
    const { tools, warnings } = await connect([server("paged", ["--paginate"])]);
    expect(warnings).toEqual([]);
    const names = tools.map((t) => t.name);
    // the fake server has 9 tools in pages of 2
    expect(names).toContain("mcp__paged__echo");
    expect(names).toContain("mcp__paged__crash");
    expect(names).toHaveLength(9);
  });

  test("a server whose tools/list fails is skipped with a warning", async () => {
    const { tools, warnings } = await connect([server("broken", ["--list-error"])]);
    expect(tools).toEqual([]);
    expect(warnings[0]).toContain("skipped");
  });

  test("a server that never answers initialize is skipped after the start timeout", async () => {
    const { tools, warnings } = await connect([server("mute", ["--hang-init"])], { startTimeoutMs: 700 });
    expect(tools).toEqual([]);
    expect(warnings[0]).toContain('"mute"');
  });

  test("a call that takes too long times out as an isError result", async () => {
    const { tools } = await connect([server("s")], { callTimeoutMs: 400 });
    const res = await byName(tools, "mcp__s__slow").execute("c", {});
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("failed");
  });

  test("an abort ends the call as an isError result", async () => {
    const { tools } = await connect([server("s")]);
    const ac = new AbortController();
    const p = byName(tools, "mcp__s__slow").execute("c", {}, ac.signal);
    setTimeout(() => ac.abort(), 100);
    expect((await p).isError).toBe(true);
  });

  test("a server that dies during a call gives an isError result", async () => {
    const { tools } = await connect([server("s")]);
    const res = await byName(tools, "mcp__s__crash").execute("c", {});
    expect(res.isError).toBe(true);
  });

  test("the server gets the given env plus its own entries, and runs in the given cwd", async () => {
    const dir = process.cwd();
    const { tools } = await connect([server("s", [], { FROM_SERVER: "server-value" })], {
      cwd: dir,
      env: { ...process.env, FROM_BASE: "base-value", KARSA_TEST_KEY: "must-not-pass" },
    });
    const who = byName(tools, "mcp__s__who");
    const out = async (name: string) => report(await who.execute("c", { env: name }));
    expect((await out("FROM_SERVER")).value).toBe("server-value");
    expect((await out("FROM_BASE")).value).toBe("base-value");
    expect((await out("FROM_SERVER")).cwd.toLowerCase()).toBe(dir.toLowerCase());
  });

  test("the base env decides what the server can see: a variable left out is not there", async () => {
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.KARSA_PROBE_SECRET;
    process.env.KARSA_PROBE_SECRET = "the-llm-key";
    try {
      const { tools } = await connect([server("s")], { env });
      const res = report(await byName(tools, "mcp__s__who").execute("c", { env: "KARSA_PROBE_SECRET" }));
      expect(res.value).toBeNull();
    } finally {
      delete process.env.KARSA_PROBE_SECRET;
    }
  });

  test("stop() ends every server process, and is safe to call twice", async () => {
    const r = await connect([server("a"), server("b")]);
    const pids: number[] = [];
    for (const name of ["mcp__a__who", "mcp__b__who"]) {
      pids.push(report(await byName(r.tools, name).execute("c", {})).pid);
    }
    expect(pids.every(alive)).toBe(true);
    await r.stop();
    await r.stop();
    for (const pid of pids) expect(await waitDead(pid)).toBe(true);
  });

  test("a server that ignores stdin closing is killed after the grace period", async () => {
    // the process below never exits by itself: it keeps stdin handlers off and sleeps
    const stubborn: McpStdioServer = {
      name: "stubborn",
      command: process.execPath,
      args: [join(import.meta.dir, "stubborn-server.ts")],
      env: {},
    };
    const r = await connect([stubborn], { shutdownGraceMs: 300 });
    const pid = report(await byName(r.tools, "mcp__stubborn__who").execute("c", {})).pid;
    expect(alive(pid)).toBe(true);
    await r.stop();
    expect(await waitDead(pid)).toBe(true);
  });

  test("a server that ignores SIGTERM and stdin closing is gone when stop() returns (SIGTERM, then SIGKILL)", async () => {
    const stubborn: McpStdioServer = {
      name: "stubborn",
      command: process.execPath,
      args: [join(import.meta.dir, "stubborn-server.ts")],
      env: {},
    };
    const r = await connect([stubborn], { shutdownGraceMs: 300 });
    const pid = report(await byName(r.tools, "mcp__stubborn__who").execute("c", {})).pid;
    const t = Date.now();
    await r.stop();
    // the client library alone would need ~4 s (stdin close wait + SIGTERM wait) before its own SIGKILL
    expect(Date.now() - t).toBeLessThan(3000);
    expect(alive(pid)).toBe(false);
  }, 20_000);

  test("no servers: no tools, stop is a no-op", async () => {
    const r = await connect([]);
    expect(r.tools).toEqual([]);
    await r.stop();
  });
});

describe("a server behind a launcher leaves no process behind (BUG-53)", () => {
  const posix = process.platform !== "win32";
  let tree: LauncherTree | undefined;
  afterEach(async () => {
    await tree?.cleanup();
    tree = undefined;
  });
  const launch = async (mode: "serves" | "mute", startTimeoutMs: number) => {
    tree = await launcherTree(SERVER);
    return connect([{ name: "launched", command: "sh", args: tree.args(mode), env: {} }], { startTimeoutMs });
  };

  test.skipIf(!posix)("stop() ends the launcher, its background child and the grandchild", async () => {
    const r = await launch("serves", 15_000);
    expect(r.warnings).toEqual([]);
    const pids = await tree!.started();
    expect(pids.filter(alive)).toHaveLength(3);
    await r.stop();
    for (const pid of pids) expect(await waitDead(pid, 1000)).toBe(true);
  }, 20_000);

  test.skipIf(!posix)("a server that never answers the handshake leaves nothing behind either", async () => {
    const r = await launch("mute", 1500);
    expect(r.tools).toEqual([]);
    expect(r.warnings).toEqual([expect.stringContaining('MCP server "launched" was skipped')]);
    expect(tree!.pids()).toHaveLength(3);
    for (const pid of tree!.pids()) expect(await waitDead(pid, 1000)).toBe(true);
  }, 20_000);
});

// A bun-based server started in an untrusted project would load that project's bunfig.toml and .env.
describe("where a configured server starts", () => {
  const who = async (tools: McpTools["tools"], name: string, env?: string): Promise<{ cwd: string; value: string | null }> => {
    return report(await byName(tools, name).execute("c", env === undefined ? {} : { env }));
  };
  const roots: string[] = [];
  afterEach(async () => {
    // This runs before the `afterEach` of the file, and Windows deletes no folder a server still runs in.
    while (open.length > 0) await open.pop()!.stop();
    while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true });
  });

  async function folders() {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "karsa-mcpcwd-")));
    roots.push(root);
    const project = join(root, "project");
    const home = join(root, "home");
    await mkdir(project);
    await mkdir(home);
    // What `karsa setup` writes: a server started in the home itself would read it.
    await writeFile(join(home, ".env"), "KARSA_PROBE_STORED_KEY=sk-stored-by-setup\n");
    return { project, home, neutral: join(home, "mcp-cwd") };
  }

  async function connectIn(trusted: boolean, extra: Partial<McpServerConfig> = {}) {
    const dirs = await folders();
    const env: Record<string, string | undefined> = { ...process.env };
    delete env.KARSA_PROBE_STORED_KEY;
    const r = await connectConfiguredMcpServers({
      config: { mcp: { enabled: true, servers: { s: { command: process.execPath, args: [SERVER], ...extra } } } },
      cwd: dirs.project,
      home: dirs.home,
      trust: { trusted, root: dirs.project, quotedRoot: dirs.project },
      env,
      hiddenEnv: [],
      onWarning: () => {},
    });
    open.push(r);
    return { ...dirs, got: await who(r.tools, "mcp__s__who", "KARSA_PROBE_STORED_KEY") };
  }

  test("untrusted folder: an empty folder in the Karsa home, not the project and not the home with its .env", async () => {
    const { got, neutral } = await connectIn(false);
    expect(got.cwd).toBe(neutral);
    expect(got.value).toBeNull();
  });

  test("trusted folder: the project, as before", async () => {
    const { got, project } = await connectIn(true);
    expect(got.cwd).toBe(project);
  });

  test('cwd = "project" wins in an untrusted folder', async () => {
    const { got, project } = await connectIn(false, { cwd: "project" });
    expect(got.cwd).toBe(project);
  });

  test('cwd = "home" wins in a trusted folder', async () => {
    const { got, neutral } = await connectIn(true, { cwd: "home" });
    expect(got.cwd).toBe(neutral);
  });

  test("a session applies the folder's trust, to its servers and to what it tells the memory provider", async () => {
    const sb = await makeSandbox();
    roots.push(sb.root);
    const toml = configToml({
      memory: "fake",
      extra: `[mcp.servers.s]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(SERVER)}]\n`,
    });
    const config = parseConfig(toml, { defaultMemoryProvider: "none" });
    const mem = fakeMemory({ name: "fake" });
    const openIn = async () => {
      const session = await openSession({
        mode: "unattended",
        allow: [],
        allowAll: false,
        deps: {
          cwd: sb.cwd,
          env: { KARSA_HOME: sb.home, [KEY_NAME]: KEY_VALUE, PATH: process.env.PATH },
          stdout: capture(),
          stderr: capture(),
          stdin: process.stdin,
          now: () => 0,
          createLlmClient: () => new FakeLlmClient([]),
          createMemoryProvider: () => mem.provider,
        },
        loaded: { config, home: sb.home, path: join(sb.home, "config.toml") },
        onWarning: () => {},
      });
      try {
        return await who(session.tools.slice(), "mcp__s__who");
      } finally {
        await session.stop();
      }
    };
    const neutralDir = join(sb.home, "mcp-cwd");
    expect((await openIn()).cwd).toBe(realpathSync(neutralDir));
    expect(mem.calls.start.at(-1)?.folders).toEqual({ trusted: false, neutralDir });
    await setFolderTrusted(sb.home, sb.cwd, true);
    expect((await openIn()).cwd).toBe(realpathSync(sb.cwd));
    expect(mem.calls.start.at(-1)?.folders).toEqual({ trusted: true, neutralDir });
  }, 30_000);

  test("`karsa doctor` and `karsa setup` tell the memory provider the same", async () => {
    const sb = await makeSandbox();
    roots.push(sb.root);
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory({ name: "fake" });
    const seen: (ServerFolders | undefined)[] = [];
    mem.provider.doctor = async (at) => {
      seen.push(at?.folders);
      return [];
    };
    const env = { KARSA_TRUST_PROJECT: "0" };
    const expected = { trusted: false, neutralDir: join(sb.home, "mcp-cwd") };
    expect(await runCli(["doctor"], makeHarness(sb, { memory: mem, env }).deps)).toBeLessThanOrEqual(1);
    expect(seen).toEqual([expected]);
    const h = makeHarness(sb, { memory: mem, env });
    expect(await runCli(["setup", "--yes", "--memory", "fake"], h.deps), h.err.text()).toBe(0);
    expect(mem.calls.setup.at(-1)?.opts.folders).toEqual(expected);
  }, 30_000);
});
