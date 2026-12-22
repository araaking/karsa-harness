import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ConfigError,
  ConfigNotFoundError,
  cleartextWarnings,
  configPath,
  encodeCwd,
  inheritedKeyWarnings,
  loadConfig,
  parseConfig,
  permissionsPath,
  resolveHome,
  sessionDir,
  stringifyConfig,
  writeConfig,
  type Config,
} from "../../src/config";
import { costOf } from "../../src/llm";
import { memoryConfigOptions } from "../../src/memory";

const OPTS = { defaultMemoryProvider: "default-mem" };

const MINIMAL = `
[llm]
provider = "openai-compat"
model = "m1"
base_url = "http://localhost:8080/v1"
api_key_env = ""
`;

function expectKeyError(text: string, key: string): void {
  let err: unknown;
  try {
    parseConfig(text, OPTS);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ConfigError);
  expect((err as ConfigError).key).toBe(key);
  expect((err as ConfigError).message).toContain(key);
}

describe("config defaults", () => {
  test("a minimal config gets every default", () => {
    const c = parseConfig(MINIMAL, OPTS);
    expect(c.llm).toEqual({ provider: "openai-compat", model: "m1", baseUrl: "http://localhost:8080/v1", apiKeyEnv: "" });
    expect(c.limits).toEqual({ maxTurns: 50 });
    expect(c.bash).toEqual({ timeoutS: 120, maxTimeoutS: 600, envPassthrough: [], condense: true });
    expect(c.memory).toEqual({ provider: "default-mem", settings: {} });
    expect(c.permissions).toEqual({ rules: [] });
    expect(c.pricing).toEqual({});
  });

  test("an explicit memory provider and its opaque table are kept", () => {
    const c = parseConfig(
      `${MINIMAL}\n[memory]\nprovider = "other"\n[memory.other]\ncommand = "x"\nnested = { a = 1 }\n`,
      OPTS,
    );
    expect(c.memory.provider).toBe("other");
    expect(c.memory.settings.other).toEqual({ command: "x", nested: { a: 1 } });
  });

  test("all documented keys are read", () => {
    const c = parseConfig(
      `
[llm]
provider = "anthropic"
model = "claude-sonnet-5-5"
api_key_env = "ANTHROPIC_API_KEY"
context_window = 200000
max_tokens = 4096
effort = "high"
auto_cache = false
eager_input_streaming = false
anthropic_version = "2026-10-21"
[limits]
max_turns = 7
max_cost_usd = 1.5
[bash]
shell = "C:/Git/bin/bash.exe"
timeout_s = 30
max_timeout_s = 60
env_passthrough = ["MY_TOKEN"]
[[permissions.rules]]
action = "bash"
resource = "npm test*"
effect = "allow"
[pricing."my-model"]
input = 1
output = 2
cache_read = 0.5
`,
      OPTS,
    );
    expect(c.llm).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      contextWindow: 200000,
      maxTokens: 4096,
      effort: "high",
      autoCache: false,
      eagerInputStreaming: false,
      anthropicVersion: "2026-10-21",
    });
    expect(c.limits).toEqual({ maxTurns: 7, maxCostUsd: 1.5 });
    expect(c.bash).toEqual({ shell: "C:/Git/bin/bash.exe", timeoutS: 30, maxTimeoutS: 60, envPassthrough: ["MY_TOKEN"], condense: true });
    expect(c.permissions.rules).toEqual([{ action: "bash", resource: "npm test*", effect: "allow" }]);
    expect(c.pricing["my-model"]).toEqual({ input: 1, output: 2, cacheRead: 0.5 });
  });
});

describe("config validation names the offending key", () => {
  test("not TOML", () => {
    expect(() => parseConfig("[llm\nprovider=", OPTS)).toThrow(/not valid TOML/);
  });
  test("missing llm section", () => expectKeyError("", "llm"));
  test("missing provider", () => expectKeyError(`[llm]\nmodel = "m"\n`, "llm.provider"));
  test("unknown provider", () => expectKeyError(`[llm]\nprovider = "x"\nmodel = "m"\n`, "llm.provider"));
  test("missing model", () => expectKeyError(`[llm]\nprovider = "anthropic"\napi_key_env = "K"\n`, "llm.model"));
  test("openai-compat needs base_url", () =>
    expectKeyError(`[llm]\nprovider = "openai-compat"\nmodel = "m"\n`, "llm.base_url"));
  test("base_url must be http(s)", () =>
    expectKeyError(`[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "ftp://x"\n`, "llm.base_url"));
  test("anthropic needs api_key_env", () => expectKeyError(`[llm]\nprovider = "anthropic"\nmodel = "m"\n`, "llm.api_key_env"));
  test("api_key_env must be a variable name, and the value is not echoed", () => {
    const secret = "sk-abc123-PRETEND-SECRET";
    let err: unknown;
    try {
      parseConfig(`[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "${secret}"\n`, OPTS);
    } catch (e) {
      err = e;
    }
    expect((err as ConfigError).key).toBe("llm.api_key_env");
    expect((err as ConfigError).message).not.toContain(secret);
  });
  test("max_tokens_param", () => expectKeyError(`${MINIMAL}max_tokens_param = "nope"\n`, "llm.max_tokens_param"));
  test("effort", () => expectKeyError(`${MINIMAL}effort = "huge"\n`, "llm.effort"));
  test("context_window must be positive", () => expectKeyError(`${MINIMAL}context_window = 0\n`, "llm.context_window"));
  test("max_tokens must be a whole number", () => expectKeyError(`${MINIMAL}max_tokens = 1.5\n`, "llm.max_tokens"));
  test("auto_cache must be a boolean", () => expectKeyError(`${MINIMAL}auto_cache = "yes"\n`, "llm.auto_cache"));
  test("unknown llm key (typo)", () => expectKeyError(`${MINIMAL}modle = "x"\n`, "llm.modle"));
  test("max_turns", () => expectKeyError(`${MINIMAL}[limits]\nmax_turns = 0\n`, "limits.max_turns"));
  test("max_cost_usd", () => expectKeyError(`${MINIMAL}[limits]\nmax_cost_usd = -1\n`, "limits.max_cost_usd"));
  test("timeout_s", () => expectKeyError(`${MINIMAL}[bash]\ntimeout_s = "soon"\n`, "bash.timeout_s"));
  test("max_timeout_s below timeout_s", () =>
    expectKeyError(`${MINIMAL}[bash]\ntimeout_s = 100\nmax_timeout_s = 10\n`, "bash.max_timeout_s"));
  test("env_passthrough", () => expectKeyError(`${MINIMAL}[bash]\nenv_passthrough = [1]\n`, "bash.env_passthrough"));
  test("memory.provider must be a string", () => expectKeyError(`${MINIMAL}[memory]\nprovider = 5\n`, "memory.provider"));
  test("rule effect", () =>
    expectKeyError(`${MINIMAL}[[permissions.rules]]\naction = "bash"\nresource = "*"\neffect = "maybe"\n`, "permissions.rules[0].effect"));
  test("rule resource is required", () =>
    expectKeyError(`${MINIMAL}[[permissions.rules]]\naction = "bash"\neffect = "allow"\n`, "permissions.rules[0].resource"));
  test("pricing input is required", () => expectKeyError(`${MINIMAL}[pricing."m"]\noutput = 1\n`, 'pricing."m".input'));
  test("pricing must not be negative", () =>
    expectKeyError(`${MINIMAL}[pricing."m"]\ninput = -1\noutput = 1\n`, 'pricing."m".input'));
  test("unknown top-level section", () => expectKeyError(`${MINIMAL}[extra]\na = 1\n`, "(top level).extra"));
});

describe("writeConfig / loadConfig", () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const full: Config = {
    llm: {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      baseUrl: "https://example.test",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      contextWindow: 123456,
      maxTokens: 999,
      effort: "low",
      autoCache: true,
      eagerInputStreaming: false,
      anthropicVersion: "v1",
    },
    limits: { maxTurns: 9, maxCostUsd: 2.25 },
    bash: { shell: "/bin/zsh", timeoutS: 10, maxTimeoutS: 20, envPassthrough: ["A_TOKEN", "B_KEY"], condense: true },
    instructions: { files: ["NOTES.md"], maxChars: 100 },
    memory: { provider: "p", settings: { p: { command: "x", list: [1, 2], sub: { k: "v" } }, q: { z: true } } },
    permissions: {
      rules: [
        { action: "bash", resource: "npm test*", effect: "allow" },
        { action: "write", resource: "*.env", effect: "deny" },
      ],
    },
    pricing: { "a/b:c": { input: 1.5, output: 2, cacheRead: 0.1, cacheWrite: 0.2 }, plain: { input: 0, output: 0 } },
    skills: { enabled: false },
    review: { enabled: false, memoryInterval: 3, skillInterval: 0, maxIterations: 5, onExit: false, exitTimeoutS: 12.5, autoAcceptSkills: false },
  };

  test("round trip through a file", async () => {
    dir = await mkdtemp(join(tmpdir(), "karsa-cfg-"));
    const path = join(dir, "nested", "config.toml");
    await writeConfig(path, full);
    expect(await loadConfig(path, OPTS)).toEqual(full);
    expect(parseConfig(stringifyConfig(full), OPTS)).toEqual(full);
  });

  test("a minimal config round-trips too, and the file holds no key value", async () => {
    dir = await mkdtemp(join(tmpdir(), "karsa-cfg-"));
    const path = join(dir, "config.toml");
    const c = parseConfig(MINIMAL, OPTS);
    await writeConfig(path, c);
    expect(await loadConfig(path, OPTS)).toEqual(c);
    expect(await readFile(path, "utf8")).toContain('api_key_env = ""');
  });

  test("a missing file is a clear 'run karsa setup' error", async () => {
    dir = await mkdtemp(join(tmpdir(), "karsa-cfg-"));
    const path = join(dir, "config.toml");
    const err = await loadConfig(path, OPTS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigNotFoundError);
    expect((err as Error).message).toContain("karsa setup");
    expect((err as Error).message).toContain(path);
  });

  test("a validation error from a file names the file and the key", async () => {
    dir = await mkdtemp(join(tmpdir(), "karsa-cfg-"));
    const path = join(dir, "config.toml");
    await Bun.write(path, `[llm]\nprovider = "anthropic"\n`);
    const err = (await loadConfig(path, OPTS).catch((e: unknown) => e)) as ConfigError;
    expect(err.key).toBe("llm.model");
    expect(err.message).toContain(path);
  });
});

describe("paths", () => {
  test("home: KARSA_HOME wins, else ~/.karsa", () => {
    expect(resolveHome({ KARSA_HOME: "/x/y" }, "/home/me")).toBe("/x/y");
    expect(resolveHome({ KARSA_HOME: "  " }, join("/home", "me"))).toBe(join("/home", "me", ".karsa"));
    expect(resolveHome({}, join("/home", "me"))).toBe(join("/home", "me", ".karsa"));
  });

  // A relative home would be looked up in whatever folder Karsa is started in.
  test.each([".h", "./.h", "h/.karsa", "~/.karsa", "../x"])("home: a relative KARSA_HOME (%s) is refused", (value) => {
    expect(() => resolveHome({ KARSA_HOME: value }, "/home/me")).toThrow(ConfigError);
    expect(() => resolveHome({ KARSA_HOME: value }, "/home/me")).toThrow(/KARSA_HOME must be an absolute path/);
  });

  test("config path", () => {
    expect(configPath("/h")).toBe(join("/h", "config.toml"));
  });

  test("a Windows drive path is encoded safely", () => {
    const enc = encodeCwd("C:\\Users\\Me\\My Project");
    expect(enc).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(enc).not.toMatch(/[:\\/ ]/);
    expect(enc.startsWith("c-users-me-my-project-")).toBe(true);
  });

  test("encoding is deterministic and ignores case, slash direction and a trailing slash on Windows paths", () => {
    expect(encodeCwd("C:\\Work\\App")).toBe(encodeCwd("c:/work/app/"));
    expect(encodeCwd("C:\\Work\\App")).toBe(encodeCwd("C:\\Work\\App"));
  });

  test("different folders never share a name, even when their slugs collide", () => {
    expect(encodeCwd("/a/b-c")).not.toBe(encodeCwd("/a-b/c"));
    expect(encodeCwd("/a b")).not.toBe(encodeCwd("/a-b"));
    expect(encodeCwd("/Work")).not.toBe(encodeCwd("/work"));
  });

  test("very long paths stay short; root and odd characters are safe", () => {
    expect(encodeCwd("/" + "x".repeat(500)).length).toBeLessThan(80);
    expect(encodeCwd("/")).toMatch(/^[a-f0-9]+$/);
    expect(encodeCwd("D:\\prøject\\日本語")).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  test("session dir and permissions path", () => {
    const home = join("/h");
    const cwd = "C:\\Work\\App";
    const ms = Date.UTC(2026, 11, 9, 8, 7, 6);
    const dir = sessionDir(home, cwd, "abc123", ms);
    expect(dir).toBe(join(home, "sessions", encodeCwd(cwd), "20261209T080706_abc123"));
    expect(permissionsPath(home, cwd)).toBe(join(home, "projects", encodeCwd(cwd), "permissions.json"));
  });
});

describe("pricing overrides reach costOf", () => {
  test("an override prices a model the table does not know, and wins over the table", () => {
    const c = parseConfig(
      `${MINIMAL}\n[pricing."my-local"]\ninput = 2\noutput = 4\n[pricing."claude-sonnet-5-5"]\ninput = 100\noutput = 100\n`,
      OPTS,
    );
    const overrides = Object.fromEntries(Object.entries(c.pricing));
    const usage = { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 };
    expect(costOf("my-local", usage)).toBeUndefined();
    expect(costOf("my-local", usage, overrides)).toBe(4);
    expect(costOf("claude-sonnet-5-5", usage, overrides)).toBe(150);
  });
});

describe("keys for instructions, notify, budgets, headers and memory settings", () => {
  const BASE = '[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "http://localhost:1/v1"\n';
  const opts = {
    defaultMemoryProvider: "none",
    memoryKeys: { p: { command: "string", auto: "boolean", n: "number", args: "strings", env: "table" } },
  } as const;
  const parse = (extra: string) => parseConfig(BASE + extra, opts);
  const failingKey = (extra: string): string | undefined => {
    try {
      parse(extra);
      return "(parsed)";
    } catch (e) {
      return (e as ConfigError).key;
    }
  };

  test("defaults", () => {
    const c = parse("");
    expect(c.bash.condense).toBe(true);
    expect(c.instructions).toEqual({ files: ["AGENTS.md", "CLAUDE.md"], maxChars: 40_000 });
    expect(c.review.autoAcceptSkills).toBe(false);
    expect(c.notify).toBeUndefined();
    expect(parse("[notify]\n").notify).toEqual({ bell: false, minSeconds: 20 });
  });

  test("every key is read and round-trips", () => {
    const c = parse(`
[bash]
condense = false
[instructions]
files = ["docs/RULES.md"]
max_chars = 10
[review]
auto_accept_skills = true
[limits]
max_cost_usd_per_day = 2.5
max_cost_usd_per_month = 40
[notify]
bell = true
command = "say done"
min_seconds = 0
[mcp.servers.web]
url = "https://mcp.example/x"
headers = { Authorization = "env:WEB_TOKEN", "X-Plain" = "1" }
[memory.p]
command = "c"
auto = true
n = 3
args = ["a"]
env = { K = "v" }
`);
    expect(c.bash.condense).toBe(false);
    expect(c.instructions).toEqual({ files: ["docs/RULES.md"], maxChars: 10 });
    expect(c.review.autoAcceptSkills).toBe(true);
    expect(c.limits).toMatchObject({ maxCostUsdPerDay: 2.5, maxCostUsdPerMonth: 40 });
    expect(c.notify).toEqual({ bell: true, command: "say done", minSeconds: 0 });
    expect(c.mcp?.servers.web?.headers).toEqual({ Authorization: "env:WEB_TOKEN", "X-Plain": "1" });
    expect(parseConfig(stringifyConfig(c), opts)).toEqual(c);
  });

  test("where a stdio MCP server starts: [mcp.servers.<name>] cwd, and [memory.mcp] cwd", () => {
    const c = parseConfig(`${MINIMAL}[mcp.servers.a]\ncommand = "c"\ncwd = "project"\n[mcp.servers.b]\ncommand = "c"\ncwd = "home"\n`, OPTS);
    expect(c.mcp?.servers.a?.cwd).toBe("project");
    expect(c.mcp?.servers.b?.cwd).toBe("home");
    expect(parseConfig(stringifyConfig(c), OPTS)).toEqual(c);
    expect(failingKey('[mcp.servers.a]\ncommand = "c"\ncwd = "/tmp"\n')).toBe("mcp.servers.a.cwd");
    expect(failingKey('[mcp.servers.a]\nurl = "https://x.example"\ncwd = "project"\n')).toBe("mcp.servers.a.cwd");
    const memory = { ...OPTS, ...memoryConfigOptions };
    const text = (cwd: string) => `${MINIMAL}[memory]\nprovider = "mcp"\n[memory.mcp]\ncommand = "c"\ncwd = ${cwd}\n`;
    expect(parseConfig(text('"project"'), memory).memory.settings.mcp?.cwd).toBe("project");
    expect(() => parseConfig(text('"/tmp"'), memory)).toThrow(/memory\.mcp\.cwd must be "project" or "home"/);
  });

  test("bad values name the key", () => {
    expect(failingKey('[bash]\ncondense = "no"\n')).toBe("bash.condense");
    expect(failingKey('[instructions]\nfiles = ["../secret"]\n')).toBe("instructions.files");
    expect(failingKey("[instructions]\nmax_chars = 0\n")).toBe("instructions.max_chars");
    expect(failingKey("[limits]\nmax_cost_usd_per_day = 0\n")).toBe("limits.max_cost_usd_per_day");
    expect(failingKey('[notify]\nsound = "x"\n')).toBe("notify.sound");
    expect(failingKey('[mcp.servers.a]\ncommand = "c"\nheaders = { A = "b" }\n')).toBe("mcp.servers.a.headers");
    expect(failingKey('[mcp.servers.a]\nurl = "https://x.example"\nheaders = { A = 1 }\n')).toBe("mcp.servers.a.headers.A");
    expect(failingKey('[mcp.servers.a]\nurl = "https://x.example"\nheaders = { A = "env:not a name" }\n')).toBe("mcp.servers.a.headers.A");
    expect(failingKey('[memory.p]\nauto = "yes"\n')).toBe("memory.p.auto");
    expect(failingKey('[memory.p]\ncolour = "x"\n')).toBe("memory.p.colour");
    expect(failingKey('[memory.other]\nanything = "x"\n')).toBe("(parsed)");
  });

  test("a review endpoint of its own needs its own key variable", () => {
    expect(failingKey('[review]\nbase_url = "https://other.example/v1"\n')).toBe("review.api_key_env");
    expect(parse('[review]\nbase_url = "https://other.example/v1"\napi_key_env = ""\n').review.apiKeyEnv).toBe("");
    expect(parse('[review]\nbase_url = "http://localhost:1/v1"\n').review.baseUrl).toBe("http://localhost:1/v1");
  });
});

describe("plain http:// base URLs", () => {
  const warningsFor = (llm: string) => cleartextWarnings(parseConfig(`[llm]\nprovider = "openai-compat"\nmodel = "m"\n${llm}`, OPTS));

  test("one warning per host that is not this machine", () => {
    expect(warningsFor('base_url = "http://10.0.0.5/v1"\n')).toHaveLength(1);
    const same = 'base_url = "http://10.0.0.5/v1"\n[[llm.fallback]]\nprovider = "openai-compat"\nmodel = "b"\nbase_url = "http://10.0.0.5/v1"\n';
    expect(warningsFor(same)).toHaveLength(1);
    const two = 'base_url = "http://10.0.0.5/v1"\n[review]\nbase_url = "http://other.example/v1"\napi_key_env = ""\n';
    expect(warningsFor(two)).toHaveLength(2);
  });

  test("none for loopback or https", () => {
    for (const url of ["http://127.0.0.1:1/v1", "http://127.9.9.9/v1", "http://localhost/v1", "http://[::1]:8080/v1", "https://10.0.0.5/v1"]) {
      expect(warningsFor(`base_url = "${url}"\n`)).toEqual([]);
    }
  });

  test("a name that only starts like loopback warns, and credentials in the URL are not repeated", () => {
    const [warning] = warningsFor('base_url = "http://user:hunter2@127.0.0.1.example.com/v1"\n');
    expect(warning).toContain("127.0.0.1.example.com");
    expect(warning).not.toContain("hunter2");
  });
});

describe("a section's own key sent to the base URL it takes from [llm]", () => {
  const LLM = '[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "MAIN_KEY"\n';
  const PROXY = `${LLM}base_url = "https://proxy.example"\n`;
  const fallback = '[[llm.fallback]]\nprovider = "anthropic"\nmodel = "b"\napi_key_env = "FB_KEY"\n';
  const review = '[review]\napi_key_env = "REVIEW_KEY"\n';
  const warnings = (text: string) => inheritedKeyWarnings(parseConfig(text, OPTS));

  test("names each such section, its variable and the host", () => {
    const [first, second, ...rest] = warnings(`${PROXY}${fallback}${review}`);
    expect(first).toContain("[review] names its own key variable (REVIEW_KEY)");
    expect(second).toContain("[[llm.fallback]] #1 names its own key variable (FB_KEY)");
    expect(second).toContain("proxy.example");
    expect(rest).toEqual([]);
  });

  test("says nothing when the key is the primary's, the URL is the section's own, or nothing is inherited", () => {
    for (const text of [
      `${PROXY}[review]\napi_key_env = "MAIN_KEY"\n`,
      `${PROXY}[review]\napi_key_env = ""\n`,
      `${PROXY}${review}base_url = "https://proxy.example"\n`,
      `${PROXY}${review}enabled = false\n`,
      `${PROXY}[review]\nprovider = "openai-compat"\nbase_url = "https://x.example/v1"\napi_key_env = "REVIEW_KEY"\n`,
      `${LLM}${fallback}${review}`,
    ]) {
      expect(warnings(text)).toEqual([]);
    }
  });
});
