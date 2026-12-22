import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { configPath, loadConfig } from "../../src/config";
import { statSync } from "node:fs";
import { createMemoryProvider, defaultMemoryProviderName, memoryProviderNames } from "../../src/memory";
import { KEY_NAME, fakeMemory, makeHarness, makeSandbox, scriptedStdin, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const OPTS = { defaultMemoryProvider: "none" };
const cfgFile = () => join(sb.home, "config.toml");
const LLM_FLAGS = ["--provider", "openai-compat", "--model", "m1", "--base-url", "http://localhost:11434/v1", "--key-env", ""];

describe("karsa setup --yes", () => {
  test("--memory none writes a valid config and never calls a memory provider's setup", async () => {
    const mem = fakeMemory({ name: "none" });
    const h = makeHarness(sb, { memory: mem });
    const code = await runCli(["setup", "--memory", "none", "--yes", ...LLM_FLAGS], h.deps);
    expect(code).toBe(0);
    expect(mem.calls.setup).toEqual([]);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "openai-compat", model: "m1", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "" });
    expect(config.memory.provider).toBe("none");
    expect(config.limits.maxTurns).toBe(50);
    expect(h.out.text()).toContain(`Config written to ${configPath(sb.home)}`);
    expect(h.out.text()).toContain("karsa doctor");
    expect(h.out.text()).toContain("karsa chat");
    // Nothing was written outside the temp home.
    expect(configPath(sb.home).startsWith(sb.home)).toBe(true);
  });

  test("a provider's setup gets yes, cwd and its options; the config names it", async () => {
    const mem = fakeMemory();
    const h = makeHarness(sb, { memory: mem });
    const code = await runCli(
      ["setup", "--memory", "fake", "--yes", "--business", "acme", "--agent", "bot", "--semantic", ...LLM_FLAGS],
      h.deps,
    );
    expect(code).toBe(0);
    expect(mem.calls.setup).toHaveLength(1);
    // `env` is taken apart so that a failure never prints every variable of the process.
    const { env, ...opts } = mem.calls.setup[0]!.opts;
    const folders = { trusted: true, neutralDir: join(sb.home, "mcp-cwd") };
    expect(opts).toEqual({ yes: true, cwd: sb.cwd, options: { business: "acme", agent: "bot", semantic: true }, folders });
    expect(env?.KARSA_HOME).toBe(sb.home);
    expect((await loadConfig(configPath(sb.home), OPTS)).memory.provider).toBe("fake");
  });

  test("options not given are not passed", async () => {
    const mem = fakeMemory();
    const h = makeHarness(sb, { memory: mem });
    await runCli(["setup", "--memory", "fake", "--yes", ...LLM_FLAGS], h.deps);
    expect(mem.calls.setup[0]!.opts.options).toEqual({});
  });

  test("without the needed flags it exits 1, lists them, and changes nothing", async () => {
    const mem = fakeMemory();
    const h = makeHarness(sb, { memory: mem });
    const code = await runCli(["setup", "--memory", "fake", "--yes"], h.deps);
    expect(code).toBe(1);
    expect(h.err.text()).toContain("--provider");
    expect(h.err.text()).toContain("--model");
    expect(await Bun.file(cfgFile()).exists()).toBe(false);
    // Fail early: the memory provider (which may install things) was not touched.
    expect(mem.calls.setup).toEqual([]);
  });

  test("openai-compat also lists --base-url and --key-env when they are missing", async () => {
    const h = makeHarness(sb);
    const code = await runCli(["setup", "--memory", "none", "--yes", "--provider", "openai-compat", "--model", "m"], h.deps);
    expect(code).toBe(1);
    expect(h.err.text()).toContain("--base-url");
    expect(h.err.text()).toContain("--key-env");
    expect(h.err.text()).not.toContain("--provider <");
  });

  test("anthropic needs no key flag: the conventional variable is the default", async () => {
    const h = makeHarness(sb);
    const code = await runCli(["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "claude-sonnet-5-5"], h.deps);
    expect(code).toBe(0);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "ANTHROPIC_API_KEY" });
  });

  test("a memory provider whose setup throws: exit 1 and no config written", async () => {
    const mem = fakeMemory({ failSetup: true });
    const h = makeHarness(sb, { memory: mem });
    const code = await runCli(["setup", "--memory", "fake", "--yes", ...LLM_FLAGS], h.deps);
    expect(code).toBe(1);
    expect(h.err.text()).toContain("Memory setup failed: setup exploded");
    expect(await Bun.file(cfgFile()).exists()).toBe(false);
  });

  test("an existing config supplies the defaults, and --yes replaces it without asking", async () => {
    await Bun.write(
      cfgFile(),
      `[llm]\nprovider = "anthropic"\nmodel = "old-model"\napi_key_env = "MY_KEY"\ncontext_window = 5000\n[limits]\nmax_turns = 7\n[memory]\nprovider = "none"\n[[permissions.rules]]\naction = "bash"\nresource = "ls"\neffect = "allow"\n`,
    );
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--yes", "--model", "new-model"], h.deps)).toBe(0);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "anthropic", model: "new-model", apiKeyEnv: "MY_KEY", contextWindow: 5000 });
    expect(config.limits.maxTurns).toBe(7);
    expect(config.permissions.rules).toHaveLength(1);
    expect(config.memory.provider).toBe("none");
  });

  test("a key-env that is not a variable name is rejected, and the value is not echoed", async () => {
    const secret = "sk-live-abc123-DO-NOT-PRINT";
    const h = makeHarness(sb);
    const code = await runCli(["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", secret], h.deps);
    expect(code).toBe(2);
    expect(h.err.text()).toContain("NAME of an environment variable");
    expect(h.err.text()).not.toContain(secret);
    expect(h.out.text()).not.toContain(secret);
    expect(await Bun.file(cfgFile()).exists()).toBe(false);
  });

  test("an unknown memory provider lists the valid ones", async () => {
    const h = makeHarness(sb, { createMemoryProvider: createMemoryProvider });
    const code = await runCli(["setup", "--memory", "bogus", "--yes", ...LLM_FLAGS], h.deps);
    expect(code).toBe(1);
    expect(h.err.text()).toContain('Unknown memory provider "bogus"');
    for (const name of memoryProviderNames) expect(h.err.text()).toContain(name);
    expect(await Bun.file(cfgFile()).exists()).toBe(false);
  });

  test("it warns, prints the command to set the key, and does not fail when the key variable is unset", async () => {
    const h = makeHarness(sb, { env: { SOME_UNSET_KEY: undefined } });
    const code = await runCli(
      ["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", "SOME_UNSET_KEY"],
      { ...h.deps, platform: "linux" },
    );
    expect(code).toBe(0);
    expect(h.err.text()).toContain("warning: The environment variable SOME_UNSET_KEY is not set");
    expect(h.out.text()).toContain('export SOME_UNSET_KEY="<your-key>"');

    const win = makeHarness(sb, { env: { SOME_UNSET_KEY: undefined } });
    expect(
      await runCli(
        ["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", "SOME_UNSET_KEY"],
        { ...win.deps, platform: "win32" },
      ),
    ).toBe(0);
    expect(win.out.text()).toContain('setx SOME_UNSET_KEY "<your-key>"');
    expect(win.out.text()).toContain('$env:SOME_UNSET_KEY="<your-key>"');

    const set = makeHarness(sb, { env: { SOME_SET_KEY: "x" } });
    await runCli(["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", "SOME_SET_KEY"], set.deps);
    expect(set.err.text()).toBe("");
    expect(set.out.text()).not.toContain('SOME_SET_KEY="<your-key>"');
  });
});

describe("karsa setup (interactive)", () => {
  test("asks for everything that was not given, using the registry's memory names", async () => {
    // memory, provider preset (empty = the anthropic default), model id typed as the fallback
    // because ANTHROPIC_API_KEY is unset here, so no model list can be fetched.
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "", "claude-sonnet-5-5"]),
      env: { ANTHROPIC_API_KEY: undefined },
    });
    const code = await runCli(["setup"], h.deps);
    expect(code).toBe(0);
    const shown = h.out.text();
    for (const name of memoryProviderNames) expect(shown).toContain(name);
    expect(shown).toContain(`[${defaultMemoryProviderName}]`);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "ANTHROPIC_API_KEY" });
    expect(config.memory.provider).toBe("none");
  });

  test("an openai-compat answer set, with an invalid key variable re-asked", async () => {
    // The custom preset (row 8) keeps the typed-everything flow.
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "8", "", "my-model", "http://localhost:1234/v1", "not a name!", KEY_NAME]),
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("NAME of an environment variable");
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "openai-compat", model: "my-model", baseUrl: "http://localhost:1234/v1", apiKeyEnv: KEY_NAME });
  });

  test("an interactive memory choice runs that provider's setup with an IO that works", async () => {
    // The registry only offers its own names, so the fake stands in for the default one.
    const mem = fakeMemory({ name: defaultMemoryProviderName });
    mem.provider.setup = async (io, opts) => {
      mem.calls.setup.push({ opts });
      io.info("fake memory says hello");
      const ok = await io.confirm("Install the thing?", true);
      const name = await io.input("Business name?", "dflt");
      io.info(`got ${ok} ${name}`);
    };
    const h = makeHarness(sb, {
      memory: mem,
      stdin: scriptedStdin(["", "n", "acme", "5", "m"]),
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("fake memory says hello");
    expect(h.out.text()).toContain("got false acme");
    expect(mem.calls.setup[0]!.opts.yes).toBe(false);
    expect((await loadConfig(configPath(sb.home), OPTS)).memory.provider).toBe(defaultMemoryProviderName);
  });

  test("an existing config asks before it is replaced: no keeps it, yes replaces it", async () => {
    const original = `[llm]\nprovider = "anthropic"\nmodel = "old"\napi_key_env = "K"\n[memory]\nprovider = "none"\n`;
    await Bun.write(cfgFile(), original);
    // memory, preset, model = take the defaults from the existing config; then the confirmation.
    const no = makeHarness(sb, { stdin: scriptedStdin(["", "", "", "n"]) });
    expect(await runCli(["setup"], no.deps)).toBe(0);
    expect(no.out.text()).toContain("Replace it?");
    expect(no.out.text()).toContain("Config left unchanged");
    expect(await Bun.file(cfgFile()).text()).toBe(original);

    const yes = makeHarness(sb, { stdin: scriptedStdin(["", "", "newer", "y"]) });
    expect(await runCli(["setup"], yes.deps)).toBe(0);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toMatchObject({ provider: "anthropic", model: "newer", apiKeyEnv: "K" });
  });

  test("a preset fills provider, base URL and key variable; the model is picked from the provider's list", async () => {
    const queries: { provider: string; baseUrl?: string; apiKey: string }[] = [];
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "2", "2"]),
      env: { OPENROUTER_API_KEY: "sk-or-test" },
      listModels: async (q) => {
        queries.push(q);
        return ["nousresearch/hermes-3", "openai/gpt-x"];
      },
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Provider preset?");
    expect(h.out.text()).toContain("openrouter — OpenRouter, incl. Hermes models");
    expect(h.out.text()).toContain("nousresearch/hermes-3");
    expect(queries).toEqual([{ provider: "openai-compat", baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-test" }]);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({
      provider: "openai-compat",
      model: "openai/gpt-x",
      baseUrl: "https://openrouter.ai/api/v1",
      apiKeyEnv: "OPENROUTER_API_KEY",
    });
  });

  test("the vercel preset configures AI Gateway (incl. Token Pass) with AI_GATEWAY_API_KEY", async () => {
    const queries: { provider: string; baseUrl?: string; apiKey: string }[] = [];
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "7", "1"]),
      env: { AI_GATEWAY_API_KEY: "vck_test" },
      listModels: async (q) => {
        queries.push(q);
        return ["zai/glm-5.3", "moonshotai/kimi-k3"];
      },
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("vercel — Vercel AI Gateway (incl. Token Pass)");
    expect(queries).toEqual([{ provider: "openai-compat", baseUrl: "https://ai-gateway.vercel.sh/v1", apiKey: "vck_test" }]);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({
      provider: "openai-compat",
      model: "zai/glm-5.3",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      apiKeyEnv: "AI_GATEWAY_API_KEY",
    });
  });

  test("switching between openai-compat presets uses the new preset's api_key_env", async () => {
    await Bun.write(
      cfgFile(),
      `[llm]\nprovider = "openai-compat"\nmodel = "old"\nbase_url = "https://openrouter.ai/api/v1"\napi_key_env = "OPENROUTER_API_KEY"\n[memory]\nprovider = "none"\n`,
    );
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "7", "1", "y"]),
      env: { AI_GATEWAY_API_KEY: "vck_test" },
      listModels: async () => ["zai/glm-5.3"],
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({
      provider: "openai-compat",
      model: "zai/glm-5.3",
      baseUrl: "https://ai-gateway.vercel.sh/v1",
      apiKeyEnv: "AI_GATEWAY_API_KEY",
    });
  });

  test("a local preset needs no key, and an empty answer picks the first listed model", async () => {
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "5", ""]),
      listModels: async () => ["llama3.2", "qwen3"],
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    const config = await loadConfig(configPath(sb.home), OPTS);
    expect(config.llm).toEqual({ provider: "openai-compat", model: "llama3.2", baseUrl: "http://localhost:11434/v1", apiKeyEnv: "" });
  });

  test("when the model list cannot be fetched, typing the id is the fallback", async () => {
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "1", "claude-typed"]),
      env: { ANTHROPIC_API_KEY: "sk-ant-test" },
      listModels: async () => {
        throw new Error("boom");
      },
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Could not list models (boom)");
    expect((await loadConfig(configPath(sb.home), OPTS)).llm.model).toBe("claude-typed");
  });

  test("the picker's custom row falls back to typing the model id", async () => {
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "1", "3", "typed-anyway"]),
      env: { ANTHROPIC_API_KEY: "sk-ant-test" },
      listModels: async () => ["a-model", "b-model"],
    });
    expect(await runCli(["setup"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("custom (type the model id yourself)");
    expect((await loadConfig(configPath(sb.home), OPTS)).llm.model).toBe("typed-anyway");
  });

  test("end of input falls back to the defaults, then fails cleanly for the model", async () => {
    const h = makeHarness(sb, { stdin: scriptedStdin([]) });
    const code = await runCli(["setup", "--memory", "none"], h.deps);
    expect(code).toBe(1);
    expect(h.err.text()).toContain("A model id is required");
    expect(await Bun.file(cfgFile()).exists()).toBe(false);
  });
});

const FULL_CONFIG = `[llm]
provider = "anthropic"
model = "old-model"
api_key_env = "MY_KEY"
context_window = 5000
max_tokens = 4096
idle_timeout_s = 120

[[llm.fallback]]
provider = "openai-compat"
model = "backup-model"
base_url = "http://localhost:11434/v1"
api_key_env = "BACKUP_KEY"

[limits]
max_turns = 7
max_cost_usd = 2.5
parallel_tools = true

[bash]
timeout_s = 90
max_timeout_s = 900
env_passthrough = ["MY_TOKEN"]

[memory]
provider = "none"

[[permissions.rules]]
action = "bash"
resource = "ls"
effect = "allow"

[pricing."old-model"]
input = 1
output = 2

[skills]
enabled = false

[review]
enabled = false
memory_interval = 4

[compaction]
enabled = true
threshold_fraction = 0.7
keep_recent = 12

[mode]
default = "parallel"

[ui]
show_thinking = true

[subagent]
enabled = false
max_turns = 5

[telegram]
allowed_chat_ids = [111, 222]
allowed_user_ids = [333]

[verify]
command = "bun test"
timeout_s = 60
`;

describe("karsa setup keeps the rest of the config (BUG-31)", () => {
  test("round trip: --yes --model new changes the model and nothing else", async () => {
    await Bun.write(cfgFile(), FULL_CONFIG);
    const before = await loadConfig(configPath(sb.home), OPTS);
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--yes", "--model", "new-model"], h.deps)).toBe(0);
    const after = await loadConfig(configPath(sb.home), OPTS);
    expect(after.llm.model).toBe("new-model");
    // Every section, the LLM extras and the fallback chain are identical to what was there.
    expect({ ...after, llm: { ...after.llm, model: "old-model" } }).toEqual(before);
    expect(after.telegram?.allowedChatIds).toEqual([111, 222]);
    expect(after.verify?.command).toBe("bun test");
    expect(after.subagent?.enabled).toBe(false);
    expect(after.mode?.default).toBe("parallel");
    expect(after.ui?.showThinking).toBe(true);
    expect(after.compaction?.keepRecent).toBe(12);
    expect(after.llm.fallbacks).toHaveLength(1);
  });

  test("the old file is saved as config.toml.bak (0600) before it is replaced", async () => {
    await Bun.write(cfgFile(), FULL_CONFIG);
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--yes", "--model", "new-model"], h.deps)).toBe(0);
    expect(await Bun.file(`${cfgFile()}.bak`).text()).toBe(FULL_CONFIG);
    expect(h.out.text()).toContain("config.toml.bak");
    if (process.platform !== "win32") {
      expect(statSync(`${cfgFile()}.bak`).mode & 0o777).toBe(0o600);
      expect(statSync(cfgFile()).mode & 0o777).toBe(0o600);
    }
  });

  test("a first setup (no config yet) writes no backup", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--memory", "none", "--yes", ...LLM_FLAGS], h.deps)).toBe(0);
    expect(await Bun.file(`${cfgFile()}.bak`).exists()).toBe(false);
  });

  test("an existing config that does not validate is not overwritten without --force", async () => {
    const broken = `[llm]\nprovider = "anthropic"\nmodel = "old"\nbogus_key = 1\n[telegram]\nallowed_chat_ids = [1]\n`;
    await Bun.write(cfgFile(), broken);
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--yes", "--memory", "none", ...LLM_FLAGS], h.deps)).toBe(1);
    expect(h.err.text()).toContain("not valid");
    expect(h.err.text()).toContain("bogus_key");
    expect(h.err.text()).toContain("--force");
    expect(await Bun.file(cfgFile()).text()).toBe(broken);
    expect(await Bun.file(`${cfgFile()}.bak`).exists()).toBe(false);
  });

  test("--force replaces an invalid config after saving its text as config.toml.bak", async () => {
    const broken = `[llm]\nprovider = "anthropic"\nmodel = "old"\nbogus_key = 1\n`;
    await Bun.write(cfgFile(), broken);
    const h = makeHarness(sb);
    expect(await runCli(["setup", "--yes", "--force", "--memory", "none", ...LLM_FLAGS], h.deps)).toBe(0);
    expect(await Bun.file(`${cfgFile()}.bak`).text()).toBe(broken);
    expect((await loadConfig(configPath(sb.home), OPTS)).llm.model).toBe("m1");
  });

  test("changing the provider does not silently carry the old fallbacks over: it says so", async () => {
    await Bun.write(cfgFile(), FULL_CONFIG);
    const h = makeHarness(sb);
    expect(
      await runCli(
        ["setup", "--yes", "--provider", "openai-compat", "--model", "gpt", "--base-url", "http://localhost:1/v1", "--key-env", "OPENAI_API_KEY"],
        h.deps,
      ),
    ).toBe(0);
    const after = await loadConfig(configPath(sb.home), OPTS);
    expect(after.llm.fallbacks).toBeUndefined();
    expect(after.llm.contextWindow).toBeUndefined();
    expect(h.err.text()).toContain("[[llm.fallback]]");
    expect(h.err.text()).toContain("config.toml.bak");
    // The non-LLM sections still survive a provider change.
    expect(after.telegram?.allowedChatIds).toEqual([111, 222]);
    expect(after.verify?.command).toBe("bun test");
    expect(await Bun.file(`${cfgFile()}.bak`).text()).toBe(FULL_CONFIG);
  });
});
