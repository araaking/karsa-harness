// `karsa mcp`: the backup before a change, secrets on the command line, and `env:NAME` values.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { loadConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { loadConfig } from "../../src/config";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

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
