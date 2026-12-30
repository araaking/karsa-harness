// `/api/setup*`: the app picks a provider, tests a key by listing models, and saves config and key
// without a terminal. The model listing is a fake: no test reaches a provider.

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { CliDeps, ListModelsQuery } from "../../src/cli/deps";
import { saveLlmSetup, type SetupProvider } from "../../src/cli/session/llm-setup";
import { saveEnvVar } from "../../src/cli/store/env-file";
import { expectMode, posixOnly } from "../support/platform";
import { makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

/** The key variables of this machine's own shell must not leak into a test. */
const NO_KEYS = {
  ANTHROPIC_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  OPENAI_API_KEY: undefined,
  DEEPSEEK_API_KEY: undefined,
  AI_GATEWAY_API_KEY: undefined,
  KARSA_CUSTOM_API_KEY: undefined,
  MY_CLAUDE_KEY: undefined,
};

let sb: Sandbox;
let web: Web | undefined;
let queries: ListModelsQuery[];
let listModels: (query: ListModelsQuery) => Promise<string[]>;
type KeyCheck = Parameters<NonNullable<CliDeps["checkKey"]>>[0];
let checks: KeyCheck[];
let checkKey: (query: KeyCheck) => Promise<number>;

beforeEach(async () => {
  sb = await makeSandbox();
  queries = [];
  listModels = async () => ["claude-sonnet-5-6", "claude-haiku-5-5"];
  checks = [];
  checkKey = async () => 200;
});
afterEach(async () => {
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
});

async function start(options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, [], {
    allowSetup: true,
    listModels: (q) => {
      queries.push(q);
      return listModels(q);
    },
    checkKey: (q) => {
      checks.push(q);
      return checkKey(q);
    },
    ...options,
    env: { ...NO_KEYS, ...options.env },
  });
  return web;
}

const get = (path: string) => fetch(`${web!.base}${path}`, { headers: webHeaders(web!.server.token) });
const post = (path: string, body: unknown) =>
  fetch(`${web!.base}${path}`, { method: "POST", headers: webHeaders(web!.server.token), body: JSON.stringify(body) });

async function send(path: string, body: unknown): Promise<{ status: number; data: any; text: string }> {
  const res = await post(path, body);
  const text = await res.text();
  return { status: res.status, data: JSON.parse(text), text };
}
const save = (body: unknown) => send("/api/setup", body);
const models = (body: unknown) => send("/api/setup/models", body);
const providers = async () => ((await (await get("/api/setup/providers")).json()) as { providers: SetupProvider[] }).providers;
const current = async () => (await providers()).filter((p) => p.current).map((p) => p.id);

const file = (name: string) => readFile(join(sb.home, name), "utf8");
const has = (name: string) => existsSync(join(sb.home, name));

const PROXY_CONFIG = `[llm]
provider = "anthropic"
model = "old-model"
base_url = "https://proxy.example.com"
api_key_env = "MY_CLAUDE_KEY"

[memory]
provider = "none"
`;

describe("who may use /api/setup", () => {
  test("404 without --allow-setup, and nothing is written", async () => {
    await writeTestConfig(sb);
    await start({ allowSetup: false });
    const before = await file("config.toml");
    expect((await get("/api/setup/providers")).status).toBe(404);
    expect((await models({ preset: "ollama" })).status).toBe(404);
    expect((await save({ preset: "ollama", model: "llama" })).status).toBe(404);
    expect(await file("config.toml")).toBe(before);
    expect(queries).toEqual([]);
  });

  test("the token is required", async () => {
    await start();
    expect((await fetch(`${web!.base}/api/setup/providers`)).status).toBe(401);
    const res = await fetch(`${web!.base}/api/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });

  test("wrong method is 405, unknown path is 404", async () => {
    await start();
    expect((await get("/api/setup")).status).toBe(405);
    expect((await get("/api/setup/models")).status).toBe(405);
    expect((await send("/api/setup/providers", {})).status).toBe(405);
    expect((await get("/api/setup/nothing")).status).toBe(404);
    expect((await get("/api/setup/providers/x")).status).toBe(404);
  });
});

describe("GET /api/setup/providers", () => {
  test("lists the presets and custom; a new home has no key and no current one", async () => {
    await start();
    expect(await providers()).toEqual([
      { id: "anthropic", needsKey: true, hasKey: false },
      { id: "openrouter", needsKey: true, hasKey: false },
      { id: "openai", needsKey: true, hasKey: false },
      { id: "deepseek", needsKey: true, hasKey: false },
      { id: "ollama", needsKey: false, hasKey: false },
      { id: "lmstudio", needsKey: false, hasKey: false },
      { id: "vercel", needsKey: true, hasKey: false },
      { id: "custom", needsKey: false, hasKey: false },
    ]);
  });

  test("current follows the config, and hasKey sees <home>/.env and the shell", async () => {
    await start({ env: { DEEPSEEK_API_KEY: "sk-shell" } });
    await save({ preset: "openrouter", model: "m", apiKey: "sk-or" });
    expect(await current()).toEqual(["openrouter"]);
    const byId = Object.fromEntries((await providers()).map((p) => [p.id, p.hasKey]));
    expect(byId).toMatchObject({ openrouter: true, deepseek: true, openai: false, anthropic: false, custom: false });
  });

  test("a config that matches no preset makes custom current", async () => {
    await start();
    await save({ preset: "custom", model: "m", baseUrl: "https://llm.example.com/v1", apiKey: "sk-c" });
    expect(await current()).toEqual(["custom"]);
    expect((await providers()).at(-1)).toEqual({ id: "custom", needsKey: false, hasKey: true, current: true, baseUrl: "https://llm.example.com/v1" });
  });

  test("an anthropic proxy written by hand is anthropic, with its own key variable", async () => {
    await Bun.write(join(sb.home, "config.toml"), PROXY_CONFIG);
    await saveEnvVar(sb.home, "MY_CLAUDE_KEY", "sk-proxy");
    await start();
    expect((await providers())[0]).toEqual({ id: "anthropic", needsKey: true, hasKey: true, current: true, baseUrl: "https://proxy.example.com" });
  });

  test.each([
    ["a password", "https://user:sk-in-url@llm.example.com/v1"],
    ["a query string", "https://llm.example.com/v1?key=sk-in-url"],
    ["a fragment", "https://llm.example.com/v1#sk-in-url"],
  ])("an address holding %s is not handed back", async (_what, baseUrl) => {
    await Bun.write(
      join(sb.home, "config.toml"),
      `[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "${baseUrl}"\napi_key_env = ""\n\n[memory]\nprovider = "none"\n`,
    );
    await start();
    const text = await (await get("/api/setup/providers")).text();
    expect(text).not.toContain("sk-in-url");
    expect((await providers()).at(-1)).toEqual({ id: "custom", needsKey: false, hasKey: false, current: true });
  });
});

describe("POST /api/setup", () => {
  test("a pasted key is trimmed, stored privately and never echoed", async () => {
    await start();
    const res = await post("/api/setup", { preset: "anthropic", model: "claude-sonnet-5-6", apiKey: "  sk-test-123\n" });
    const text = await res.text();
    expect(res.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ ok: true, notices: [] });
    expect(text).not.toContain("sk-test-123");
    expect(await file(".env")).toContain('ANTHROPIC_API_KEY="sk-test-123"');
    expectMode(join(sb.home, ".env"), 0o600);
    const config = await file("config.toml");
    expect(config).not.toContain("sk-test-123");
    expect(config).toContain('api_key_env = "ANTHROPIC_API_KEY"');
    expect(config).toContain('[memory]\nprovider = "none"');
    expect(has("config.toml.bak")).toBe(false);
    expect(await (await get("/api/state")).json()).toMatchObject({ configured: true });
    expect(web!.h.err.text() + web!.h.out.text()).not.toContain("sk-test-123");
  });

  test("a session opened right after setup uses the new key, without a restart", async () => {
    await start();
    await save({ preset: "anthropic", model: "claude-sonnet-5-6", apiKey: "sk-first" });
    expect((await send("/api/sessions", { cwd: sb.cwd })).status).toBe(200);
    expect(web!.h.llmCalls.at(-1)?.apiKey).toBe("sk-first");
    await save({ preset: "anthropic", model: "claude-sonnet-5-6", apiKey: "sk-second" });
    await send("/api/sessions", { cwd: sb.cwd });
    expect(web!.h.llmCalls.at(-1)?.apiKey).toBe("sk-second");
  });

  test("ollama works without a key", async () => {
    await start();
    listModels = async () => ["llama3"];
    expect((await models({ preset: "ollama" })).data).toEqual({ models: ["llama3"] });
    expect(queries).toEqual([{ provider: "openai-compat", baseUrl: "http://localhost:11434/v1", apiKey: "" }]);
    expect((await save({ preset: "ollama", model: "llama3" })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
    expect(has(".env")).toBe(false);
  });

  test("an old config is kept as config.toml.bak, with its memory and other sections", async () => {
    const old = `[llm]
provider = "openai-compat"
model = "old-model"
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"

[memory]
provider = "ingatan"

[limits]
max_turns = 7

[review]
enabled = true
api_key_env = "REVIEW_KEY"
`;
    await Bun.write(join(sb.home, "config.toml"), old);
    await start();
    expect((await save({ preset: "deepseek", model: "deepseek-chat", apiKey: "sk-ds" })).status).toBe(200);
    expect(await file("config.toml.bak")).toBe(old);
    expect(Bun.TOML.parse(await file("config.toml"))).toMatchObject({
      llm: { model: "deepseek-chat", base_url: "https://api.deepseek.com/v1", api_key_env: "DEEPSEEK_API_KEY" },
      memory: { provider: "ingatan" },
      limits: { max_turns: 7 },
      // As in `karsa setup`: a section with a key variable of its own stays on the old host.
      review: { base_url: "https://api.openai.com/v1" },
    });
  });

  test("an invalid config is not overwritten", async () => {
    await Bun.write(join(sb.home, "config.toml"), "[limits]\nmax_turns = 7\n");
    await start();
    const res = await save({ preset: "anthropic", model: "m", apiKey: "sk-x" });
    expect(res.status).toBe(409);
    expect(res.data.code).toBe("invalid_config");
    expect(await file("config.toml")).toBe("[limits]\nmax_turns = 7\n");
    expect(has(".env")).toBe(false);
  });

  test("two saves at once keep both keys", async () => {
    const { h } = await start();
    await Promise.all([
      saveLlmSetup(h.deps, { preset: "anthropic", model: "a", apiKey: "sk-a" }),
      saveLlmSetup(h.deps, { preset: "openai", model: "b", apiKey: "sk-b" }),
    ]);
    const env = await file(".env");
    expect(env).toContain('ANTHROPIC_API_KEY="sk-a"');
    expect(env).toContain('OPENAI_API_KEY="sk-b"');
    expect(await file("config.toml")).toContain('model = "b"');
    expect(await file("config.toml.bak")).toContain('model = "a"');
  });

  test.each([
    ["a space", "sk-abc def"],
    ["a newline", "sk-abc\ndef"],
    ["a tab", "sk-abc\tdef"],
    ["a character no header can carry", "sk-abc…"],
  ])("a key with %s in it is refused, and never sent or echoed", async (_what, apiKey) => {
    await start();
    for (const res of [await models({ preset: "anthropic", apiKey }), await save({ preset: "anthropic", model: "m", apiKey })]) {
      expect(res.status).toBe(400);
      expect(res.data.code).toBe("bad_key");
      expect(res.text).not.toContain("sk-abc");
    }
    expect(queries).toEqual([]);
    expect(has(".env")).toBe(false);
    expect(has("config.toml")).toBe(false);
  });

  test("a provider that needs a key is not saved or asked without one", async () => {
    await start();
    for (const res of [await models({ preset: "openrouter" }), await save({ preset: "openrouter", model: "m", apiKey: "  " })]) {
      expect(res.status).toBe(400);
      expect(res.data.code).toBe("key_required");
    }
    expect(queries).toEqual([]);
    expect(has("config.toml")).toBe(false);
  });

  test("bad input is refused without quoting it", async () => {
    await start();
    for (const [body, code] of [
      [{ preset: "sk-pasted-here", model: "m" }, "unknown_preset"],
      [{ model: "m" }, "unknown_preset"],
      [{ preset: "ollama" }, "bad_model"],
      [{ preset: "ollama", model: "  " }, "bad_model"],
      [{ preset: "anthropic", model: "m", apiKey: 123456 }, "bad_request"],
      [{ preset: "custom", model: "m" }, "bad_base_url"],
      [{ preset: "custom", model: "m", baseUrl: "sk-pasted-here" }, "bad_base_url"],
      [{ preset: "custom", model: "m", baseUrl: "ftp://example.com" }, "bad_base_url"],
      [{ preset: "custom", model: "m", baseUrl: "https://me:sk-pasted-here@example.com/v1" }, "bad_base_url"],
    ] as const) {
      const res = await save(body);
      expect({ status: res.status, code: res.data.code }).toEqual({ status: 400, code });
      expect(res.text).not.toContain("sk-pasted-here");
      expect(res.text).not.toContain("123456");
    }
    expect(has("config.toml")).toBe(false);
  });
});

/** A config written by hand, with what the app's setup cannot carry to another provider. */
const HAND_WRITTEN = `# my own notes
[llm]
provider = "openai-compat"
model = "old-model"
base_url = "https://api.openai.com/v1"
api_key_env = "OPENAI_API_KEY"
context_window = 123456

[[llm.fallback]]
provider = "openai-compat"
model = "spare-model"
base_url = "https://spare.example.com/v1"
api_key_env = "SPARE_KEY"

[memory]
provider = "none"

[review]
api_key_env = "REVIEW_KEY"
`;
const writeByHand = () => Bun.write(join(sb.home, "config.toml"), HAND_WRITTEN);

describe("the config from before the app", () => {
  test("is kept once as config.toml.before-app, whatever is saved after", async () => {
    await writeByHand();
    await chmod(join(sb.home, "config.toml"), 0o644);
    await start();
    await save({ preset: "anthropic", model: "a", apiKey: "sk-a" });
    await save({ preset: "openai", model: "b", apiKey: "sk-b" });
    await save({ preset: "ollama", model: "c" });
    expect(await file("config.toml.before-app")).toBe(HAND_WRITTEN);
    expectMode(join(sb.home, "config.toml.before-app"), 0o600);
    expect(await file("config.toml.bak")).toContain('model = "b"');
  });

  test("is not made when there was no config", async () => {
    await start();
    await save({ preset: "ollama", model: "m" });
    expect(has("config.toml.before-app")).toBe(false);
  });
});

describe("notices of a save", () => {
  test("say what a change of provider dropped and what was pinned, with no key", async () => {
    await writeByHand();
    await saveEnvVar(sb.home, "SPARE_KEY", "sk-spare");
    await saveEnvVar(sb.home, "REVIEW_KEY", "sk-review");
    await start();
    const res = await save({ preset: "anthropic", model: "a", apiKey: "sk-typed" });
    expect(res.status).toBe(200);
    expect(res.data.notices).toEqual([
      "[review] has its own key variable (REVIEW_KEY), so it stays on api.openai.com: the old base_url and model are written into it.",
      "The provider changed from openai-compat to anthropic: the previous [[llm.fallback]] entries and provider-specific [llm] settings " +
        "(context window, max tokens, timeouts, ...) were not carried over. They are in config.toml.bak.",
      `The conversation can still be sent to api.openai.com during review ([review]). Nothing was removed; to stop this, edit ${join(sb.home, "config.toml")} ` +
        "and remove the provider, model, base_url and api_key_env lines of [review].",
    ]);
    for (const key of ["sk-typed", "sk-spare", "sk-review"]) expect(res.text).not.toContain(key);
  });

  test("name the other hosts a kept fallback and review still send the conversation to", async () => {
    await writeByHand();
    await saveEnvVar(sb.home, "SPARE_KEY", "sk-spare");
    await saveEnvVar(sb.home, "REVIEW_KEY", "sk-review");
    await start();
    const res = await save({ preset: "ollama", model: "llama3" });
    expect(res.data.notices).toEqual([
      "[review] has its own key variable (REVIEW_KEY), so it stays on api.openai.com: the old base_url and model are written into it.",
      "The conversation can still be sent to spare.example.com when the main provider fails ([[llm.fallback]]) " +
        `and to api.openai.com during review ([review]). Nothing was removed; to stop this, edit ${join(sb.home, "config.toml")} ` +
        "and remove those [[llm.fallback]] entries and the provider, model, base_url and api_key_env lines of [review].",
    ]);
    for (const key of ["sk-spare", "sk-review"]) expect(res.text).not.toContain(key);
    expect(await file("config.toml")).toContain("https://spare.example.com/v1");
  });

  test("say only the address is written into a review that has its own model", async () => {
    await Bun.write(join(sb.home, "config.toml"), `${HAND_WRITTEN}model = "review-model"\n`);
    await saveEnvVar(sb.home, "REVIEW_KEY", "sk-review");
    await start();
    const res = await save({ preset: "anthropic", model: "a", apiKey: "sk-a" });
    expect(res.data.notices[0]).toBe(
      "[review] has its own key variable (REVIEW_KEY), so it stays on api.openai.com: the old base_url is written into it.",
    );
  });

  test("say nothing about a fallback on the chosen host, or a review that is off", async () => {
    await Bun.write(
      join(sb.home, "config.toml"),
      `[llm]
provider = "openai-compat"
model = "m"
base_url = "https://llm.example.com/v1"
api_key_env = ""

[[llm.fallback]]
provider = "openai-compat"
model = "same-address"
base_url = "https://llm.example.com/v1"

[[llm.fallback]]
provider = "openai-compat"
model = "same-host"
base_url = "https://llm.example.com/other/v1"
api_key_env = ""

[memory]
provider = "none"

[review]
enabled = false
base_url = "https://review.example.com/v1"
api_key_env = ""
`,
    );
    await start();
    expect((await save({ preset: "custom", model: "n", baseUrl: "https://llm.example.com/v1" })).data).toEqual({ ok: true, notices: [] });
  });

  test.each([
    ["custom", "http://192.168.1.20:8000/v1", "192.168.1.20:8000"],
    ["ollama", "http://box.example.com:11434/v1", "box.example.com:11434"],
  ])("warn that %s on a plain http:// address sends the key in the clear", async (preset, baseUrl, host) => {
    await start();
    const res = await save({ preset, model: "m", baseUrl, apiKey: "sk-clear" });
    expect(res.data.notices).toEqual([expect.stringContaining(`${host} is reached over plain http://`)]);
    expect(res.text).not.toContain("sk-clear");
  });

  test.each(["http://127.0.0.1:9999/v1", "http://localhost:9999/v1", "https://llm.example.com/v1"])("say nothing about %s", async (baseUrl) => {
    await start();
    expect((await save({ preset: "custom", model: "m", baseUrl, apiKey: "sk-x" })).data).toEqual({ ok: true, notices: [] });
  });
});

describe("a save that cannot be written", () => {
  const withModes = posixOnly("a folder's mode does not stop a write on Windows");

  /** `<home>/<name>` can be read, and writing it fails. */
  async function unwritable(name: string, content: string): Promise<() => Promise<void>> {
    const locked = join(sb.root, "locked");
    await mkdir(locked, { recursive: true });
    await Bun.write(join(locked, name), content);
    await rm(join(sb.home, name), { force: true });
    await symlink(join(locked, name), join(sb.home, name));
    await chmod(locked, 0o500);
    return () => chmod(locked, 0o700);
  }

  withModes("a key that cannot be saved leaves the config and its copy alone", async () => {
    await writeByHand();
    const release = await unwritable(".env", 'OTHER="x"\n');
    try {
      await start();
      const res = await save({ preset: "anthropic", model: "a", apiKey: "sk-lost" });
      expect(res.status).toBe(500);
      expect(res.text).not.toContain("sk-lost");
      expect(await file("config.toml")).toBe(HAND_WRITTEN);
      expect(has("config.toml.bak")).toBe(false);
    } finally {
      await release();
    }
  });

  for (const [what, env] of [
    ["puts the old key back", 'ANTHROPIC_API_KEY="sk-old"\n'],
    ["leaves no .env where there was none", undefined],
  ] as const) {
    withModes(`a config that cannot be saved ${what}`, async () => {
      if (env !== undefined) await Bun.write(join(sb.home, ".env"), env);
      const release = await unwritable("config.toml", HAND_WRITTEN);
      try {
        const { h } = await start();
        await expect(saveLlmSetup(h.deps, { preset: "anthropic", model: "a", apiKey: "sk-new" })).rejects.toThrow("Could not write");
        if (env === undefined) expect(has(".env")).toBe(false);
        else expect(await file(".env")).toBe(env);
      } finally {
        await release();
      }
    });
  }
});

describe("custom", () => {
  test("uses KARSA_CUSTOM_API_KEY", async () => {
    await start();
    await models({ preset: "custom", baseUrl: "https://llm.example.com/v1", apiKey: " sk-c " });
    expect(queries).toEqual([{ provider: "openai-compat", baseUrl: "https://llm.example.com/v1", apiKey: "sk-c" }]);
    await save({ preset: "custom", model: "m", baseUrl: "https://llm.example.com/v1", apiKey: "sk-c" });
    expect(await file(".env")).toContain('KARSA_CUSTOM_API_KEY="sk-c"');
    expect(await file("config.toml")).toContain('api_key_env = "KARSA_CUSTOM_API_KEY"');
  });

  test("has no key when none is given", async () => {
    await start();
    expect((await save({ preset: "custom", model: "m", baseUrl: "http://127.0.0.1:9999/v1" })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
    expect(has(".env")).toBe(false);
  });

  test("uses a KARSA_CUSTOM_API_KEY that the shell sets", async () => {
    await start({ env: { KARSA_CUSTOM_API_KEY: "sk-shell-custom" } });
    await models({ preset: "custom", baseUrl: "https://llm.example.com/v1" });
    expect(queries.at(-1)?.apiKey).toBe("sk-shell-custom");
    await save({ preset: "custom", model: "m", baseUrl: "https://llm.example.com/v1" });
    expect(await file("config.toml")).toContain('api_key_env = "KARSA_CUSTOM_API_KEY"');
    expect(has(".env")).toBe(false);
  });
});

describe("the shell's custom key, once there is a config", () => {
  const A = "https://a.example.com/v1";
  const B = "https://b.example.com/v1";
  const env = { KARSA_CUSTOM_API_KEY: "sk-for-a" };
  const uses = `provider = "openai-compat"\nmodel = "m"\nbase_url = "${A}"\napi_key_env = "KARSA_CUSTOM_API_KEY"\n`;
  const anthropic = `[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "ANTHROPIC_API_KEY"\n`;
  const write = (config: string) => Bun.write(join(sb.home, "config.toml"), `${config}\n[memory]\nprovider = "none"\n`);
  const keys = () => queries.map((q) => q.apiKey);

  test("does not follow a change of address, also after that change is saved", async () => {
    await write(`[llm]\n${uses}`);
    await start({ env });
    await models({ preset: "custom", baseUrl: B });
    await models({ preset: "custom", baseUrl: A });
    expect(keys()).toEqual(["", "sk-for-a"]);
    expect((await save({ preset: "custom", model: "m", baseUrl: B })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
    // Now no section names the variable: that must not release it again.
    expect((await providers()).at(-1)).toMatchObject({ id: "custom", current: true, hasKey: false });
    await models({ preset: "custom", baseUrl: B });
    expect(keys().at(-1)).toBe("");
    expect((await save({ preset: "custom", model: "m", baseUrl: B })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
  });

  test("nor after a move to a preset", async () => {
    await write(`[llm]\n${uses}`);
    await start({ env });
    expect((await save({ preset: "ollama", model: "m" })).status).toBe(200);
    expect((await providers()).at(-1)).toMatchObject({ id: "custom", hasKey: false });
    await models({ preset: "custom", baseUrl: B });
    expect(keys()).toEqual([""]);
    expect((await save({ preset: "custom", model: "m", baseUrl: B })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
  });

  test("nor when the config does not load", async () => {
    await write(`[llm]\n${uses}\n[limits]\nmax_turns = "many"\n`);
    await start({ env });
    expect(await current()).toEqual([]);
    await models({ preset: "custom", baseUrl: B });
    expect(keys()).toEqual([""]);
  });

  test.each([
    ["a fallback", `${anthropic}\n[[llm.fallback]]\n${uses}`],
    ["the review", `${anthropic}\n[review]\n${uses}`],
    ["the review, on the address of [llm]", `[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "${A}"\napi_key_env = ""\n\n[review]\napi_key_env = "KARSA_CUSTOM_API_KEY"\n`],
  ])("still goes to the address of %s, which names it, and to no other", async (_what, config) => {
    await write(config);
    await start({ env });
    await models({ preset: "custom", baseUrl: A });
    await models({ preset: "custom", baseUrl: B });
    expect(keys()).toEqual(["sk-for-a", ""]);
  });

  test("the env_key message offers to send no key only where that would use the variable", async () => {
    await write(`[llm]\n${uses}`);
    await start({ env });
    const own = await models({ preset: "custom", baseUrl: A, apiKey: "sk-other" });
    expect(own.data).toMatchObject({ code: "env_key", error: expect.stringContaining("send no key") });
    for (const res of [await models({ preset: "custom", baseUrl: B, apiKey: "sk-other" }), await save({ preset: "openai", model: "m", baseUrl: B, apiKey: "sk-other" })]) {
      expect(res.data.code).toBe("env_key");
      expect(res.data.error).toContain("KARSA_CUSTOM_API_KEY");
      expect(res.data.error).not.toContain("send no key");
      expect(res.text).not.toContain("sk-for-a");
      expect(res.text).not.toContain("sk-other");
    }
    expect(queries).toEqual([]);
  });
});

describe("a provider whose model list is public", () => {
  test.each([
    ["openrouter", "https://openrouter.ai/api/v1/key"],
    ["vercel", "https://ai-gateway.vercel.sh/v1/credits"],
  ])("%s: a key its check refuses is neither listed nor saved", async (preset, url) => {
    await start();
    checkKey = async () => 401;
    for (const res of [await models({ preset, apiKey: "sk-wrong" }), await save({ preset, model: "m", apiKey: " sk-wrong\n" })]) {
      expect(res.status).toBe(422);
      expect(res.data.code).toBe("auth");
      expect(res.text).not.toContain("sk-wrong");
    }
    expect(checks).toEqual([
      { url, apiKey: "sk-wrong", timeoutMs: 5_000 },
      { url, apiKey: "sk-wrong", timeoutMs: 5_000 },
    ]);
    expect(queries).toEqual([]);
    expect(has("config.toml")).toBe(false);
    expect(has(".env")).toBe(false);
  });

  test("403 is a refusal too", async () => {
    await start();
    checkKey = async () => 403;
    expect((await models({ preset: "vercel", apiKey: "sk-x" })).data.code).toBe("auth");
  });

  test.each([200, 404, 500])("after a check that answers %d the listing decides", async (status) => {
    await start();
    checkKey = async () => status;
    expect((await models({ preset: "openrouter", apiKey: "sk-x" })).status).toBe(200);
    listModels = () => Promise.reject(new Error("HTTP 401"));
    expect((await models({ preset: "openrouter", apiKey: "sk-x" })).data.code).toBe("auth");
    expect(queries).toHaveLength(2);
  });

  test("a check with no answer is ignored, and nothing of it is passed on", async () => {
    await start();
    checkKey = () => Promise.reject(new Error("PROBE-BODY sk-x"));
    const listed = await models({ preset: "openrouter", apiKey: "sk-x" });
    expect(listed.status).toBe(200);
    const saved = await save({ preset: "openrouter", model: "m", apiKey: "sk-x" });
    expect(saved.status).toBe(200);
    expect(listed.text + saved.text + web!.h.err.text()).not.toContain("PROBE-BODY");
  });

  test("a stored key is checked too", async () => {
    await start();
    await save({ preset: "openrouter", model: "old", apiKey: "sk-revoked" });
    const before = await file("config.toml");
    checkKey = async () => 401;
    expect((await models({ preset: "openrouter" })).data.code).toBe("auth");
    expect((await save({ preset: "openrouter", model: "new" })).data.code).toBe("auth");
    expect(await file("config.toml")).toBe(before);
  });

  test("is checked only at the preset's own address", async () => {
    await start();
    await models({ preset: "openrouter", baseUrl: "https://gateway.example.com/v1", apiKey: "sk-x" });
    await models({ preset: "openai", apiKey: "sk-x" });
    await models({ preset: "anthropic", apiKey: "sk-x" });
    await models({ preset: "ollama" });
    await models({ preset: "custom", baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-x" });
    expect(checks).toEqual([]);
    await models({ preset: "openrouter", baseUrl: "https://openrouter.ai/api/v1/", apiKey: "sk-x" });
    expect(checks.map((c) => c.url)).toEqual(["https://openrouter.ai/api/v1/key"]);
  });

  test("the check and the listing share the 10 seconds", async () => {
    await start();
    checkKey = async () => {
      await Bun.sleep(60);
      return 200;
    };
    const real = globalThis.setTimeout;
    const limits: number[] = [];
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      // The listing's own timer: the HTTP server's keep-alive timer is shorter.
      if (ms !== undefined && ms > 9_000 && ms <= 10_000) limits.push(ms);
      return real(fn, ms);
    }) as typeof setTimeout);
    try {
      expect((await models({ preset: "openrouter", apiKey: "sk-x" })).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(limits).toHaveLength(1);
    expect(limits[0]).toBeLessThan(9_960);
  });
});

describe("a stored key", () => {
  test("is used for the preset's own endpoint when no key is sent", async () => {
    await start();
    await save({ preset: "anthropic", model: "a", apiKey: "sk-ant" });
    await save({ preset: "openai", model: "b", apiKey: "sk-oai" });
    // anthropic is no longer the configured provider: its stored key still belongs to its own address.
    expect((await models({ preset: "anthropic" })).status).toBe(200);
    expect(queries.at(-1)).toEqual({ provider: "anthropic", apiKey: "sk-ant" });
    expect((await save({ preset: "anthropic", model: "c" })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = "ANTHROPIC_API_KEY"');
    expect(await file(".env")).toContain('ANTHROPIC_API_KEY="sk-ant"');
  });

  test("is used for the configured endpoint, under the configured variable", async () => {
    await Bun.write(join(sb.home, "config.toml"), PROXY_CONFIG);
    await saveEnvVar(sb.home, "MY_CLAUDE_KEY", "sk-proxy");
    await start();
    await models({ preset: "anthropic" });
    expect(queries.at(-1)).toEqual({ provider: "anthropic", baseUrl: "https://proxy.example.com", apiKey: "sk-proxy" });
    expect((await save({ preset: "anthropic", model: "c" })).status).toBe(200);
    const config = await file("config.toml");
    expect(config).toContain('base_url = "https://proxy.example.com"');
    expect(config).toContain('api_key_env = "MY_CLAUDE_KEY"');
  });

  test("is never sent to a base URL the request changed", async () => {
    await Bun.write(join(sb.home, "config.toml"), PROXY_CONFIG);
    await saveEnvVar(sb.home, "MY_CLAUDE_KEY", "sk-proxy");
    await saveEnvVar(sb.home, "OPENAI_API_KEY", "sk-oai");
    await saveEnvVar(sb.home, "KARSA_CUSTOM_API_KEY", "sk-custom");
    await start({ env: { DEEPSEEK_API_KEY: "sk-shell-ds" } });
    const elsewhere = "https://elsewhere.example.com/v1";
    for (const preset of ["anthropic", "openai", "deepseek"]) {
      for (const res of [await models({ preset, baseUrl: elsewhere }), await save({ preset, model: "m", baseUrl: elsewhere })]) {
        expect(res.data.code).toBe("key_required");
      }
    }
    expect(queries).toEqual([]);

    // Keyless presets and custom may go there, but with no key.
    await models({ preset: "ollama", baseUrl: elsewhere });
    await models({ preset: "custom", baseUrl: elsewhere });
    await models({ preset: "custom", baseUrl: "https://api.openai.com/v1" });
    expect(queries.map((q) => q.apiKey)).toEqual(["", "", ""]);
    expect((await save({ preset: "custom", model: "m", baseUrl: elsewhere })).status).toBe(200);
    expect(await file("config.toml")).toContain('api_key_env = ""');
  });

  test("a new key for a changed base URL gets the custom variable, not the preset's", async () => {
    await start();
    await save({ preset: "openai", model: "a", apiKey: "sk-oai" });
    await save({ preset: "openai", model: "a", baseUrl: "https://gateway.example.com/v1", apiKey: "sk-gw" });
    const env = await file(".env");
    expect(env).toContain('OPENAI_API_KEY="sk-oai"');
    expect(env).toContain('KARSA_CUSTOM_API_KEY="sk-gw"');
    expect(await file("config.toml")).toContain('api_key_env = "KARSA_CUSTOM_API_KEY"');
  });
});

describe("a key variable set by the shell", () => {
  const env = { OPENAI_API_KEY: "sk-from-shell" };

  test("refuses a different key, naming the variable and no value", async () => {
    await start({ env });
    for (const res of [await models({ preset: "openai", apiKey: "sk-typed" }), await save({ preset: "openai", model: "m", apiKey: "sk-typed" })]) {
      expect(res.status).toBe(409);
      expect(res.data.code).toBe("env_key");
      expect(res.data.error).toContain("OPENAI_API_KEY");
      expect(res.text).not.toContain("sk-typed");
      expect(res.text).not.toContain("sk-from-shell");
    }
    expect(queries).toEqual([]);
    expect(has("config.toml")).toBe(false);
    expect(has(".env")).toBe(false);
  });

  test("is used when no key is sent", async () => {
    await start({ env });
    await models({ preset: "openai" });
    expect(queries.at(-1)?.apiKey).toBe("sk-from-shell");
    expect((await save({ preset: "openai", model: "m" })).status).toBe(200);
    expect(has(".env")).toBe(false);
  });

  test("accepts the same key", async () => {
    await start({ env });
    expect((await save({ preset: "openai", model: "m", apiKey: "sk-from-shell\n" })).status).toBe(200);
  });

  test("a key that only <home>/.env holds can be replaced, also when runCli merged it in", async () => {
    await saveEnvVar(sb.home, "OPENAI_API_KEY", "sk-old");
    const { h } = await start();
    const merged = { ...h.deps, env: { ...h.deps.env, OPENAI_API_KEY: "sk-old" }, shellEnv: h.deps.env };
    await saveLlmSetup(merged, { preset: "openai", model: "m", apiKey: "sk-new" });
    expect(await file(".env")).toContain('OPENAI_API_KEY="sk-new"');
    expect((await save({ preset: "openai", model: "m", apiKey: "sk-newer" })).status).toBe(200);
  });
});

describe("POST /api/setup/models", () => {
  test("returns the provider's list, without ids that cannot be shown", async () => {
    await start();
    listModels = async () => ["gpt-a", "bad id", "gpt-b\u0007", "gpt-c"];
    expect((await models({ preset: "openai", apiKey: "sk-x" })).data).toEqual({ models: ["gpt-a", "gpt-c"] });
    expect(has("config.toml")).toBe(false);
    expect(has(".env")).toBe(false);
  });

  test("a refused key says so", async () => {
    await start();
    listModels = () => Promise.reject(new Error("HTTP 401"));
    const res = await post("/api/setup/models", { preset: "anthropic", apiKey: "bad" });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "auth" });
  });

  test.each([
    ["HTTP 403 Forbidden", "auth"],
    ["HTTP 404 Not Found", "unsupported"],
    ["HTTP 429 Too Many Requests", "rate_limit"],
    ["HTTP 500 Internal Server Error", "http"],
    ["Could not list models: The operation was aborted.", "timeout"],
    ["Could not list models: response was not JSON", "invalid_response"],
    ["Could not list models: fetch failed", "network"],
  ])("%s is %s, and the provider's own words are not passed on", async (message, code) => {
    await start();
    listModels = () => Promise.reject(new Error(`${message}: PROVIDER-BODY sk-secret`));
    const res = await models({ preset: "openai", apiKey: "sk-secret" });
    expect({ status: res.status, code: res.data.code }).toEqual({ status: 422, code });
    expect(res.text).not.toContain("PROVIDER-BODY");
    expect(res.text).not.toContain("sk-secret");
    expect(web!.h.err.text()).not.toContain("sk-secret");
  });

  test("gives up after 10 seconds", async () => {
    await start();
    listModels = () => new Promise(() => {});
    const real = globalThis.setTimeout;
    // Only the 10 s limit is shortened; with any other limit this test runs into its own timeout.
    const spy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) =>
      real(fn, ms === 10_000 ? 20 : ms)) as typeof setTimeout);
    try {
      expect((await models({ preset: "ollama" })).data.code).toBe("timeout");
    } finally {
      spy.mockRestore();
    }
  });
});
