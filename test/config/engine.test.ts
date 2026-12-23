// `[engine]` and `[engine.claude_cli]` of config.toml: off by default, round-trips, rejects unknown keys.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, DEFAULT_ENGINE, parseConfig, stringifyConfig } from "../../src/config";

const OPTS = { defaultMemoryProvider: "none" };
const base = '[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "http://x/v1"\napi_key_env = "K"\n';

const PRESET = ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"];
const DEFAULT_ACP = { name: "Claude (ACP)", command: "npx", args: PRESET, useApiKey: false, envPassthrough: [] };

describe("[engine]", () => {
  test("absent means Karsa's own engine; the default is karsa", () => {
    expect(parseConfig(base, OPTS).engine).toBeUndefined();
    expect(DEFAULT_ENGINE).toEqual({ kind: "karsa", claudeCli: { command: "claude", useApiKey: false, envPassthrough: [] }, acp: DEFAULT_ACP });
    expect(parseConfig(`${base}[engine]\n`, OPTS).engine).toEqual(DEFAULT_ENGINE);
  });

  test("parses every key and round-trips", () => {
    const text = `${base}[engine]\nkind = "claude-cli"\n[engine.claude_cli]\ncommand = "/opt/claude"\nmodel = "sonnet"\nuse_api_key = true\nenv_passthrough = ["A"]\n`;
    const c = parseConfig(text, OPTS);
    expect(c.engine).toEqual({ kind: "claude-cli", claudeCli: { command: "/opt/claude", model: "sonnet", useApiKey: true, envPassthrough: ["A"] }, acp: DEFAULT_ACP });
    expect(parseConfig(stringifyConfig(c), OPTS).engine).toEqual(c.engine);
    const bare = parseConfig(`${base}[engine]\n`, OPTS);
    expect(parseConfig(stringifyConfig(bare), OPTS).engine).toEqual(bare.engine);
    expect(parseConfig(`${base}[engine]\nkind = "acp"\n[engine.claude_cli]\nmodel = ""\n`, OPTS).engine!.claudeCli.model).toBeUndefined();
  });

  test("there is no free-form argv, and unknown values are refused", () => {
    for (const bad of [
      '[engine]\nkind = "other"\n',
      '[engine.claude_cli]\nargs = ["--bare"]\n',
      '[engine.claude_cli]\ncommand = ""\n',
      '[engine.claude_cli]\nuse_api_key = "yes"\n',
      '[engine]\nclaude_cli = 1\n',
      '[engine]\nnope = 1\n',
    ]) {
      expect(() => parseConfig(base + bad, OPTS)).toThrow(ConfigError);
    }
  });
});

describe("[engine.acp]", () => {
  test("parses every key and round-trips; only what differs from the default is written", () => {
    const text = `${base}[engine]\nkind = "acp"\n[engine.acp]\nname = "My agent"\ncommand = "/opt/agent"\nargs = ["--acp"]\nuse_api_key = true\nenv_passthrough = ["A"]\n`;
    const c = parseConfig(text, OPTS);
    expect(c.engine!.acp).toEqual({ name: "My agent", command: "/opt/agent", args: ["--acp"], useApiKey: true, envPassthrough: ["A"] });
    expect(parseConfig(stringifyConfig(c), OPTS).engine).toEqual(c.engine);

    const bare = parseConfig(`${base}[engine]\nkind = "acp"\n`, OPTS);
    expect(bare.engine!.acp).toEqual(DEFAULT_ACP);
    expect(stringifyConfig(bare)).not.toContain("claude-agent-acp");
    expect(parseConfig(stringifyConfig(bare), OPTS).engine).toEqual(bare.engine);

    const none = parseConfig(`${base}[engine]\n[engine.acp]\nargs = []\n`, OPTS);
    expect(parseConfig(stringifyConfig(none), OPTS).engine!.acp.args).toEqual([]);
  });

  test("unknown keys and empty or misleading values are refused", () => {
    for (const bad of [
      '[engine.acp]\nnope = 1\n',
      '[engine.acp]\ncommand = " "\n',
      '[engine.acp]\nname = ""\n',
      '[engine.acp]\nname = "Claude Code"\n',
      '[engine.acp]\nargs = "x"\n',
      '[engine.acp]\nmodel = "m"\n',
      '[engine]\nacp = 1\n',
    ]) {
      expect(() => parseConfig(base + bad, OPTS)).toThrow(ConfigError);
    }
  });

  test("the preset adapter is pinned to one version and is not a dependency of Karsa", () => {
    expect(DEFAULT_ENGINE.acp.args).toEqual(PRESET);
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, "../../package.json"), "utf8"));
    expect(JSON.stringify(pkg)).not.toContain("claude-agent-acp");
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["@modelcontextprotocol/client", "@sinclair/typebox", "smol-toml"]);
  });
});
