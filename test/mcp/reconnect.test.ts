// Restarting a lost MCP server (F1-19), and its resources and prompts (F2-17).

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { connectMcpServers, mergeMcpTools, type ConnectOptions, type McpStdioServer, type McpTools } from "../../src/mcp";
import { unframe } from "../support/mcp-frame";
import { alive, serverState, STATEFUL_SERVER, until, type ServerState } from "../support/mcp-state";

const open: McpTools[] = [];
const states: ServerState[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.stop();
  while (states.length > 0) await states.pop()!.cleanup();
});

async function start(flags: string[] = [], over: Partial<ConnectOptions> = {}, server: Partial<McpStdioServer> = {}) {
  const state = await serverState();
  states.push(state);
  const warnings: string[] = [];
  const mcp = await connectMcpServers(
    [{ name: "s", command: process.execPath, args: [STATEFUL_SERVER, state.dir, ...flags], env: {}, trusted: true, ...server }],
    { cwd: state.dir, env: process.env, onWarning: (m) => warnings.push(m), ...over },
  );
  open.push(mcp);
  const run = (name: string, args: Record<string, unknown> = {}) =>
    (mcp.tools.find((t) => t.name === name) ?? mcp.tools.find((t) => t.name === `mcp__s__${name}`))!.execute("c", args);
  const textOf = async (name: string, args: Record<string, unknown> = {}) =>
    (await run(name, args)).content.map((c) => (c.type === "text" ? c.text : "")).join("");
  return { state, mcp, warnings, run, textOf };
}

describe("a lost server is restarted (F1-19)", () => {
  test("a server that died between calls: the next call runs once on a new process, read-only or not", async () => {
    const { state, textOf } = await start();
    await state.kill();
    expect(unframe(await textOf("append"))).toBe("appended");
    expect(state.pids()).toHaveLength(2);
    expect(state.executed()).toBe(1);
  });

  test("a call that is not read-only is not repeated when the server dies under it", async () => {
    const { state, run, textOf } = await start();
    const res = await run("append_crash");
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("was NOT re-executed");
    expect(state.executed()).toBe(1);
    expect(state.pids()).toHaveLength(2);
    expect(unframe(await textOf("echo", { text: "hi" }))).toContain("echo: hi");
  });

  test("a read-only call is repeated on the new process; an untrusted server's claim is not enough", async () => {
    const trusted = await start();
    expect(unframe(await trusted.textOf("flaky"))).toBe("ok after restart");
    const untrusted = await start([], {}, { trusted: false });
    const res = await untrusted.run("flaky");
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("was NOT re-executed");
  });

  test('an error REPLY that says "connection closed" does not restart a healthy server (#30)', async () => {
    const { state, run } = await start();
    const res = await run("dberr");
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("database connection closed by upstream");
    expect(state.pids()).toHaveLength(1);
  });

  test("restarts are capped per session", async () => {
    const { state, run } = await start([], { reconnect: { max: 2, backoffMs: 5 } });
    await run("crash");
    await run("crash");
    const last = await run("crash");
    expect(last.isError).toBe(true);
    expect(JSON.stringify(last.content)).toContain("after 2 restarts");
    expect((await run("echo")).isError).toBe(true);
    expect(state.pids()).toHaveLength(3);
  });

  test("stop() while a restart is in flight leaves no server behind", async () => {
    const { state, mcp, run } = await start(["--slow-restart"]);
    const call = run("crash");
    expect(await until(() => state.pids().length === 2)).toBe(true);
    await mcp.stop();
    await call;
    // Already gone when stop() returns, not merely some time later.
    expect(state.pids().filter(alive)).toEqual([]);
    expect(state.pids()).toHaveLength(2);
  });

  test("resources and prompts use the new process after a restart", async () => {
    const { state, mcp, run, textOf } = await start(["--resources", "--prompts"]);
    await run("crash");
    const pid = state.pids()[1]!;
    expect(unframe(await textOf("mcp_resource_read", { server: "s", uri: "mem://a" }))).toBe(`body of mem://a from ${pid}`);
    expect(unframe(await textOf("mcp_resource_list"))).toBe("- [s] mem://a — notes");
    expect(await mcp.prompts![0]!.get({ topic: "x" })).toContain('Please review {"topic":"x"}');
  });

  test("a read that finds the server dead restarts it first", async () => {
    const { state, textOf } = await start(["--resources"]);
    await state.kill();
    expect(unframe(await textOf("mcp_resource_read", { server: "s", uri: "mem://a" }))).toBe(`body of mem://a from ${state.pids()[1]}`);
  });

  test("the SDK logs nothing to the console, not even when a restarted server lost a capability", async () => {
    // Its default logger is the console, and console.debug writes to stdout (the `karsa acp` stream).
    const debug = spyOn(console, "debug").mockImplementation(() => {});
    try {
      const { run } = await start(["--resources", "--caps-once"]);
      await run("crash");
      await run("mcp_resource_list");
      expect(debug).not.toHaveBeenCalled();
    } finally {
      debug.mockRestore();
    }
  });
});

describe("resources and prompts (F2-17)", () => {
  test("a server without those capabilities gets no extra tools and no prompts", async () => {
    const { mcp } = await start();
    expect(mcp.tools.some((t) => t.name.startsWith("mcp_resource"))).toBe(false);
    expect(mcp.prompts).toBeUndefined();
  });

  test("resource results and resource errors are framed, and capped like tool results", async () => {
    const { run, textOf } = await start(["--resources"], { capText: (t) => t.slice(0, 60) });
    const ok = unframe(await textOf("mcp_resource_read", { server: "s", uri: `mem://${"a".repeat(100)}` }));
    expect(ok).toHaveLength(60);
    const res = await run("mcp_resource_read", { server: "s", uri: "mem://bad" });
    expect(res.isError).toBe(true);
    const body = unframe((res.content[0] as { text: string }).text, "mcp:s:mem://bad");
    expect(body).toStartWith("Failed to read resource mem://bad:");
    expect(body).toHaveLength(60);
  });

  test("prompt names, descriptions and text are safe to print; arguments keep the server's names", async () => {
    const { mcp } = await start(["--prompts"]);
    expect(mcp.prompts!.map((p) => `${p.server}:${p.name}`)).toEqual(["s:review", "s:one", "s:bad_name"]);
    const review = mcp.prompts![0]!;
    expect(review.description).toBe("Review this now");
    expect(review.arguments).toEqual([{ name: "topic", required: true }, { name: "style" }]);
    const shown = await review.get({ topic: "auth", style: "short" });
    expect(unframe(shown, "mcp_prompt:s:review")).toBe('[user] Please review {"topic":"auth","style":"short"}  now');
    expect(shown).not.toContain("\u001b");
  });

  test("two sets of servers are offered as one: one pair of resource tools, one deferred pair, all prompts", async () => {
    const a = await start(["--resources", "--prompts"]);
    const b = await start(["--resources"], {}, { name: "t" });
    const warnings: string[] = [];
    const merged = mergeMcpTools([a.mcp, b.mcp], { onWarning: (m) => warnings.push(m) });
    const names = merged.tools.map((t) => t.name);
    expect(names.filter((n) => n.startsWith("mcp_resource"))).toEqual(["mcp_resource_list", "mcp_resource_read"]);
    expect(names).toContain("mcp__s__echo");
    expect(names).toContain("mcp__t__echo");
    expect(warnings).toEqual([]);
    const list = await merged.tools.find((t) => t.name === "mcp_resource_list")!.execute("1", {});
    expect(unframe((list.content[0] as { text: string }).text)).toBe("- [s] mem://a — notes\n- [t] mem://b — notes");
    expect(merged.prompts).toHaveLength(3);

    const deferred = mergeMcpTools([a.mcp, b.mcp], { onWarning: () => {}, deferred: "auto", deferredThreshold: 1 });
    expect(deferred.tools.map((t) => t.name)).toEqual(["tool_search", "mcp_call", "mcp_resource_list", "mcp_resource_read"]);
    const call = deferred.tools[1]!;
    const echoed = await call.execute("2", { name: "mcp__t__echo", arguments: { text: "via t" } });
    expect((echoed.content[0] as { text: string }).text).toContain("echo: via t");
  });

  test("a tool name both sets have is offered once, with a warning", async () => {
    const a = await start();
    const b = await start();
    const warnings: string[] = [];
    const merged = mergeMcpTools([a.mcp, b.mcp], { onWarning: (m) => warnings.push(m) });
    expect(merged.tools.filter((t) => t.name === "mcp__s__echo")).toHaveLength(1);
    expect(warnings[0]).toContain('"mcp__s__echo" was skipped');
  });
});
