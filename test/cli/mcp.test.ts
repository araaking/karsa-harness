// `karsa mcp`: the backup before a change, secrets on the command line, and `env:NAME` values.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { loadConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { loadConfig } from "../../src/config";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const configFile = () => join(sb.home, "config.toml");

async function mcp(...args: string[]) {
  const h = makeHarness(sb);
  const code = await runCli(["mcp", ...args], h.deps);
  return { code, out: h.out.text(), err: h.err.text() };
}

const load = () => loadConfig(configFile(), { defaultMemoryProvider: "none" });

describe("karsa mcp", () => {
  test("every change first saves the previous file as config.toml.bak", async () => {
    for (const args of [["add", "docs", "--", "docs-server"], ["disable", "docs"], ["enable", "docs"], ["remove", "docs"]]) {
      const before = readFileSync(configFile(), "utf8");
      expect((await mcp(...args)).code).toBe(0);
      expect(readFileSync(`${configFile()}.bak`, "utf8")).toBe(before);
    }
    expect(existsSync(`${configFile()}.bak`)).toBe(true);
  });

  test("a secret given as KEY=VALUE is warned about, without printing it", async () => {
    const run = await mcp("add", "gh", "--env", "GITHUB_TOKEN=ghp_value123", "--env", "MODE=read", "--", "gh-server");
    expect(run.code).toBe(0);
    expect(run.err).toContain("GITHUB_TOKEN looks like a secret");
    expect(run.err).not.toContain("MODE looks like");
    expect(run.err + run.out).not.toContain("ghp_value123");
  });

  test("--env KEY stores a reference that is resolved from the environment at start", async () => {
    const run = await mcp("add", "gh", "--env", "GITHUB_TOKEN", "--", "gh-server");
    expect(run.err).toBe("");
    expect(readFileSync(configFile(), "utf8")).toContain('GITHUB_TOKEN = "env:GITHUB_TOKEN"');

    const warnings: string[] = [];
    const config = await load();
    const trust = { trusted: false, root: sb.cwd, quotedRoot: sb.cwd };
    const servers = (env: Record<string, string>) =>
      loadConfiguredMcpServers({ config, cwd: sb.cwd, trust, env, onWarning: (m) => warnings.push(m) });
    expect(await servers({ GITHUB_TOKEN: "from-env" })).toMatchObject([{ env: { GITHUB_TOKEN: "from-env" } }]);
    expect(warnings).toEqual([]);
    expect(await servers({})).toMatchObject([{ env: {} }]);
    expect(warnings).toEqual([expect.stringContaining("GITHUB_TOKEN is not set")]);
  });

  test("a project file cannot pull a variable of the user's environment", async () => {
    await Bun.write(
      join(sb.cwd, ".agents", "mcp.toml"),
      '[mcp.servers.p]\ncommand = "p-server"\n[mcp.servers.p.env]\nX = "env:GITHUB_TOKEN"\n',
    );
    const warnings: string[] = [];
    const servers = await loadConfiguredMcpServers({
      config: await load(),
      cwd: sb.cwd,
      trust: { trusted: true, root: sb.cwd, quotedRoot: sb.cwd },
      env: { GITHUB_TOKEN: "from-env" },
      onWarning: (m) => warnings.push(m),
    });
    expect(servers).toMatchObject([{ env: {} }]);
    expect(warnings).toEqual([expect.stringContaining("a project file may not use env:GITHUB_TOKEN")]);
  });
});

describe("karsa mcp add never drops an option or a server silently (BUG-70)", () => {
  const text = () => readFileSync(configFile(), "utf8");

  test("an option that does not apply is refused and nothing is written", async () => {
    const before = text();
    for (const [args, flag] of [
      [["add", "d", "--url", "https://example.com/mcp", "--env", "X=1"], "--env"],
      [["add", "d", "--transport", "sse", "--", "server"], "--transport"],
    ] as const) {
      const run = await mcp(...args);
      expect(run.code).toBe(2);
      expect(run.err).toContain(flag);
      expect(text()).toBe(before);
    }
  });

  test("a name already in use needs --force", async () => {
    expect((await mcp("add", "docs", "--", "first-server")).code).toBe(0);
    const again = await mcp("add", "docs", "--", "second-server");
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("--force");
    expect(text()).toContain("first-server");
    expect((await mcp("add", "docs", "--force", "--", "second-server")).code).toBe(0);
    expect(text()).toContain("second-server");
    expect(text()).not.toContain("first-server");
  });

  test("/mcp add in chat refuses an existing name, and options it would drop", async () => {
    expect((await mcp("add", "docs", "--", "first-server")).code).toBe(0);
    const before = text();
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["/mcp add docs second-server", "/mcp add other --env X=1 -- server", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain('MCP server "docs" already exists');
    expect(h.out.text()).toContain("/mcp add takes no options");
    expect(text()).toBe(before);
  });
});

describe("comments in config.toml (F1-21)", () => {
  test("two edits in a row keep the original comments in a dated backup, and say where", async () => {
    const original = `# my own notes, keep me\n${readFileSync(configFile(), "utf8")}`;
    writeFileSync(configFile(), original);
    const first = await mcp("add", "docs", "--", "docs-server");
    expect(first.code).toBe(0);
    const [, backup] = /saved as (\S+\.bak\.\S+) /.exec(first.err) ?? [];
    expect(backup).toBeDefined();
    const second = await mcp("remove", "docs");
    expect(second.err).not.toContain("saved as"); // the rewritten file has no comments left to lose
    expect(readFileSync(backup!, "utf8")).toBe(original);
  });
});
