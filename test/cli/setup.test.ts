import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { configPath, loadConfig } from "../../src/config";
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
    expect(mem.calls.setup[0]!.opts).toEqual({
      yes: true,
      cwd: sb.cwd,
      options: { business: "acme", agent: "bot", semantic: true },
    });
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

  test("it warns, but does not fail, when the key variable is not set right now", async () => {
    const h = makeHarness(sb, { env: { SOME_UNSET_KEY: undefined } });
    const code = await runCli(
      ["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", "SOME_UNSET_KEY"],
      h.deps,
    );
    expect(code).toBe(0);
    expect(h.err.text()).toContain("warning: The environment variable SOME_UNSET_KEY is not set");
    const set = makeHarness(sb, { env: { SOME_SET_KEY: "x" } });
    await runCli(["setup", "--memory", "none", "--yes", "--provider", "anthropic", "--model", "m", "--key-env", "SOME_SET_KEY"], set.deps);
    expect(set.err.text()).toBe("");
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
    // The custom preset (row 7) keeps the typed-everything flow.
    const h = makeHarness(sb, {
      stdin: scriptedStdin(["none", "7", "", "my-model", "http://localhost:1234/v1", "not a name!", KEY_NAME]),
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
