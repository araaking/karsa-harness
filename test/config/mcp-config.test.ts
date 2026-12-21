import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseConfig, parseMcpFile, projectMcpPath, stringifyConfig, setFolderTrusted } from "../../src/config";
import { doctorCommand } from "../../src/cli/commands/doctor";
import { loadConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { openSession } from "../../src/cli/session/session";
import { FakeLlmClient } from "../support/fake-llm";
import { capture, configToml, KEY_NAME, KEY_VALUE, makeSandbox } from "../cli/helpers";

const FAKE_SERVER = join(import.meta.dir, "..", "mcp", "fake-server.ts");

describe("P1-8 [mcp] config parsing and round-trip", () => {
  test("parses stdio and remote servers and round-trips through toToml", () => {
    const toml = configToml({
      extra: `
[mcp]
enabled = true

[mcp.servers.docs]
command = "bun"
args = ["run", "server.ts"]
env = { LOG = "1" }
timeout_s = 45

[mcp.servers.remote]
url = "https://example.test/mcp"
transport = "sse"
enabled = false
`,
    });
    const cfg = parseConfig(toml, { defaultMemoryProvider: "none" });
    expect(cfg.mcp?.enabled).toBe(true);
    expect(cfg.mcp?.servers.docs).toEqual({
      command: "bun",
      args: ["run", "server.ts"],
      env: { LOG: "1" },
      timeoutS: 45,
    });
    expect(cfg.mcp?.servers.remote).toEqual({
      url: "https://example.test/mcp",
      transport: "sse",
      enabled: false,
    });
    const again = parseConfig(stringifyConfig(cfg), { defaultMemoryProvider: "none" });
    expect(again.mcp).toEqual(cfg.mcp);
  });

  test("rejects unknown keys, invalid transport, and command+url together", () => {
    expect(() =>
      parseConfig(configToml({ extra: `[mcp]\nbogus = 1\n` }), { defaultMemoryProvider: "none" }),
    ).toThrow(/bogus/);
    expect(() =>
      parseConfig(configToml({ extra: `[mcp.servers.bad]\nurl = "https://x.test"\ntransport = "grpc"\n` }), {
        defaultMemoryProvider: "none",
      }),
    ).toThrow(/transport/);
    expect(() =>
      parseConfig(configToml({ extra: `[mcp.servers.bad]\ncommand = "x"\nurl = "https://x.test"\n` }), {
        defaultMemoryProvider: "none",
      }),
    ).toThrow(/either command or url/);
    expect(() => parseMcpFile(`[mcp.servers.bad]\nurl = "ftp://x.test"\n`)).toThrow(/http/);
  });
});

describe("P1-8 trust gating, session wiring, and doctor", () => {
  test("ignores .agents/mcp.toml in untrusted folders and loads it in trusted folders", async () => {
    const sb = await makeSandbox();
    try {
      const mcpPath = projectMcpPath(sb.cwd);
      await mkdir(join(sb.cwd, ".agents"), { recursive: true });
      await writeFile(mcpPath, `[mcp.servers.proj]\ncommand = "bun"\nargs = ["${FAKE_SERVER.replace(/\\/g, "/")}"]\n`);
      const warnings: string[] = [];
      const untrusted = await loadConfiguredMcpServers({
        config: { mcp: { enabled: true, servers: {} } },
        cwd: sb.cwd,
        trust: { trusted: false, root: sb.cwd, quotedRoot: sb.cwd },
        onWarning: (m) => warnings.push(m),
      });
      expect(untrusted).toEqual([]);
      expect(warnings.some((w) => w.includes("not trusted"))).toBe(true);

      const trusted = await loadConfiguredMcpServers({
        config: { mcp: { enabled: true, servers: {} } },
        cwd: sb.cwd,
        trust: { trusted: true, root: sb.cwd, quotedRoot: sb.cwd },
        onWarning: () => {},
      });
      expect(trusted).toHaveLength(1);
      expect(trusted[0]).toMatchObject({ name: "proj", trusted: false });
    } finally {
      await sb.cleanup();
    }
  });

  test("openSession exposes [mcp.servers.fake] tools and skips failing servers with a warning", async () => {
    const sb = await makeSandbox();
    try {
      const toml = configToml({
        extra: `
[mcp.servers.fake]
command = ${JSON.stringify(process.execPath)}
args = [${JSON.stringify(FAKE_SERVER)}]

[mcp.servers.broken]
command = "/nonexistent/karsa-missing-mcp-bin"
`,
      });
      await writeFile(join(sb.home, "config.toml"), toml);
      const config = parseConfig(toml, { defaultMemoryProvider: "none" });
      const warnings: string[] = [];
      await setFolderTrusted(sb.home, sb.cwd, true);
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
        },
        loaded: { config, home: sb.home, path: join(sb.home, "config.toml") },
        onWarning: (m) => warnings.push(m),
      });
      try {
        expect(session.tools.some((t) => t.name.startsWith("mcp__fake__"))).toBe(true);
        expect(warnings.some((w) => w.includes("broken"))).toBe(true);
      } finally {
        await session.stop();
      }
    } finally {
      await sb.cleanup();
    }
  }, 30_000);

  test("doctor warns when a configured stdio MCP command is missing", async () => {
    const sb = await makeSandbox();
    try {
      await writeFile(
        join(sb.home, "config.toml"),
        configToml({
          extra: `[mcp.servers.gone]\ncommand = "karsa-definitely-missing-cmd-xyz"\n`,
        }),
      );
      const out = capture();
      const code = await doctorCommand([], {
        cwd: sb.cwd,
        // Without PATH, Windows finds Git Bash through ProgramFiles.
        env: { KARSA_HOME: sb.home, [KEY_NAME]: KEY_VALUE, PATH: "", ProgramFiles: process.env.ProgramFiles },
        stdout: out,
        stderr: capture(),
        stdin: process.stdin,
        now: () => 0,
      });
      expect(out.text().split("\n").filter((l) => /\[fail\]/i.test(l))).toEqual([]);
      expect(code).toBe(0);
      expect(out.text()).toContain("[warn] mcp/gone:");
      expect(out.text()).toContain("not found on PATH");
    } finally {
      await sb.cleanup();
    }
  });
});
