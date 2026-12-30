// `karsa serve --allow-setup`: the server also starts when there is no usable config, says so in
// `GET /api/state`, and picks up a config written later without a restart.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import pkg from "../../package.json";
import { runCli } from "../../src/cli/cli";
import { createWebState, type WebState } from "../../src/cli/frontends/web/web-state";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { saveEnvVar } from "../../src/cli/store/env-file";
import { textReply } from "../support/fake-llm";
import { KEY_NAME, makeHarness, makeSandbox, waitFor, writeTestConfig, type Harness, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

let sb: Sandbox;
let web: Web | undefined;
let state: (WebState & { close(): Promise<void> }) | undefined;

beforeEach(async () => {
  sb = await makeSandbox(); // no config.toml: each test writes what it needs
});
afterEach(async () => {
  await web?.server.close();
  await state?.close();
  web = undefined;
  state = undefined;
  await sb.cleanup();
});

async function start(options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, [], options);
  return web;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${web!.base}${path}`, {
    method,
    headers: webHeaders(web!.server.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

/** Runs `karsa serve`, hands its URL to `use`, then stops it with Ctrl+C. */
async function serving(h: Harness, args: string[], use: (base: string) => Promise<void>): Promise<void> {
  const done = runCli(["serve", "--port", "0", ...args], h.deps);
  let exit: number | undefined;
  void done.then((code) => (exit = code));
  await waitFor(() => h.out.text().includes("Karsa web UI") || exit !== undefined, "the server");
  expect(h.err.text()).toBe("");
  try {
    await use(/at (http:\/\/[^/]+)\//.exec(h.out.text())![1]!);
  } finally {
    h.interrupt();
    await done;
  }
}

describe("karsa serve without the flag", () => {
  test("no config file: it does not start", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["serve", "--port", "0"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("No config found");
    expect(h.out.text()).toBe("");
  });

  test("a config without [llm]: it does not start", async () => {
    await Bun.write(`${sb.home}/config.toml`, "");
    const h = makeHarness(sb);
    expect(await runCli(["serve", "--port", "0"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("llm section is missing");
    expect(h.out.text()).toBe("");
  });
});

describe("karsa serve --allow-setup", () => {
  test("starts with no config, says so, and answers session routes with 409 not_configured", async () => {
    const h = makeHarness(sb, { env: { KARSA_WEB_TOKEN: "app-token" } });
    await serving(h, ["--allow-setup"], async (base) => {
      const headers = webHeaders("app-token");
      const got = await fetch(`${base}/api/state`, { headers });
      expect(got.status).toBe(200);
      expect(await got.json()).toEqual({
        api: 1,
        version: pkg.version,
        configured: false,
        setup: true,
        modes: [],
      });
      const created = await fetch(`${base}/api/sessions`, { method: "POST", headers, body: "{}" });
      expect(created.status).toBe(409);
      expect(await created.json()).toEqual({ error: expect.stringContaining("not set up"), code: "not_configured" });
    });
  });

  test("every session route is 409, health works, the token is still required", async () => {
    await start({ allowSetup: true });
    for (const [method, path] of [
      ["GET", "/api/sessions"],
      ["GET", "/api/sessions/abc"],
      ["DELETE", "/api/sessions/abc"],
      ["GET", "/api/sessions/abc/events"],
      ["POST", "/api/sessions/abc/prompt"],
    ] as const) {
      expect(await call(method, path, method === "POST" ? { text: "hi" } : undefined)).toMatchObject({
        status: 409,
        data: { code: "not_configured" },
      });
    }
    expect(await call("GET", "/api/health")).toEqual({ status: 200, data: { ok: true } });
    expect((await fetch(`${web!.base}/api/state`)).status).toBe(401);
    expect((await call("POST", "/api/state", {})).status).toBe(405);
  });

  test("the page renders with an empty mode list", async () => {
    await start({ allowSetup: true });
    const page = await fetch(`${web!.base}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<option value="">mode: config default</option>');
    expect(html).not.toContain("<option>");
  });

  test("an invalid config is a problem to report, not a reason to stop", async () => {
    await Bun.write(`${sb.home}/config.toml`, "");
    await start({ allowSetup: true });
    expect((await call("GET", "/api/state")).data).toMatchObject({
      configured: false,
      problem: expect.stringContaining("llm section is missing"),
    });
  });

  test("is refused on a non-loopback address, with a token and with or without a config", async () => {
    const refused = async () => {
      const h = makeHarness(sb, { env: { KARSA_WEB_TOKEN: "app-token" } });
      expect(await runCli(["serve", "--port", "0", "--allow-setup", "--host", "0.0.0.0"], h.deps)).toBe(2);
      expect(h.err.text()).toContain("--allow-setup works on a loopback address only");
      expect(h.err.text()).not.toContain("app-token");
      expect(h.out.text()).toBe("");
    };
    await refused();
    await writeTestConfig(sb);
    await refused();
  });

  test("is listed in --help", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["serve", "--help"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("--allow-setup");
  });
});

describe("GET /api/state with a config", () => {
  test("names what a new session starts with", async () => {
    await writeTestConfig(sb);
    await start({ allowSetup: true });
    expect((await call("GET", "/api/state")).data).toEqual({
      api: 1,
      version: pkg.version,
      configured: true,
      setup: true,
      // sha256("openai-compat http://localhost:1/v1 FAKE_API_KEY"), 12 hex digits: the provider's id.
      defaults: { provider: "6455ffb80181", model: "fake-model", effort: "off", permissionMode: "ask", mode: "standard" },
      modes: ["minimal", "standard", "parallel"],
    });
  });

  test("without the flag, setup is false", async () => {
    await writeTestConfig(sb);
    await start();
    expect((await call("GET", "/api/state")).data).toMatchObject({ configured: true, setup: false });
  });

  test("effort and permission mode come from the config", async () => {
    await writeTestConfig(sb, { llmExtra: 'effort = "high"\n', extra: '[permissions]\ndefault_mode = "strict"\n' });
    await start();
    expect((await call("GET", "/api/state")).data.defaults).toMatchObject({ effort: "high", permissionMode: "strict" });
  });

  test("a default mode with a model of its own is what the defaults name, as a new session does", async () => {
    await writeTestConfig(sb, {
      llmExtra: 'effort = "high"\n',
      extra: '[mode]\ndefault = "careful"\n[modes.careful]\nmodel = "other-model"\n',
    });
    await start();
    const { data } = await call("GET", "/api/state");
    // Another model gets none of the main model's effort.
    expect(data.defaults).toMatchObject({ mode: "careful", model: "other-model", effort: "off" });
    expect(data.modes).toEqual(["minimal", "standard", "parallel", "careful"]);
    expect((await call("POST", "/api/sessions", { cwd: sb.cwd })).data).toMatchObject({ mode: "careful", model: "other-model" });
  });
});

describe("WebState.reload", () => {
  test("reads a config and a key saved after the start, and new sessions use the latest key", async () => {
    // No key in the shell: it can only come from <home>/.env.
    const h = makeHarness(sb, { env: { [KEY_NAME]: undefined }, turns: [textReply("one"), textReply("two")] });
    state = createWebState({ deps: h.deps });
    await state.reload();
    expect(state.current()).toBeUndefined();
    // A first run: `configured: false` says it. The app shows `problem` as a config it cannot use.
    expect(state.problem()).toBeUndefined();

    await writeTestConfig(sb);
    await saveEnvVar(sb.home, KEY_NAME, "sk-first");
    await state.reload();
    expect(state.problem()).toBeUndefined();
    const sessions = state.current()!.sessions;
    const first = await sessions.open({ cwd: sb.cwd });
    expect(h.llmCalls.at(-1)?.apiKey).toBe("sk-first");

    await saveEnvVar(sb.home, KEY_NAME, "sk-second");
    await state.reload();
    expect(state.current()!.sessions).toBe(sessions); // the registry stays
    expect(sessions.get(first.id)).toBeUndefined(); // it ran on the old key
    await sessions.open({ cwd: sb.cwd });
    expect(h.llmCalls.at(-1)?.apiKey).toBe("sk-second");
  });

  test("a key that <home>/.env already held at the start can be replaced", async () => {
    await writeTestConfig(sb);
    await saveEnvVar(sb.home, KEY_NAME, "sk-old");
    const h = makeHarness(sb, { env: { [KEY_NAME]: undefined } });
    // What `runCli` hands over when the file exists: its values merged in, the shell's own env kept.
    const merged = { ...h.deps, env: { ...h.deps.env, [KEY_NAME]: "sk-old" }, shellEnv: h.deps.env };
    state = createWebState({ deps: merged });
    await saveEnvVar(sb.home, KEY_NAME, "sk-new");
    await state.reload();
    await state.current()!.sessions.open({ cwd: sb.cwd });
    expect(h.llmCalls.at(-1)?.apiKey).toBe("sk-new");
  });

  test("a key set in the shell still wins over <home>/.env", async () => {
    await writeTestConfig(sb);
    await saveEnvVar(sb.home, KEY_NAME, "sk-from-file");
    const h = makeHarness(sb, { env: { [KEY_NAME]: "sk-from-shell" } });
    state = createWebState({ deps: h.deps });
    await state.reload();
    await state.current()!.sessions.open({ cwd: sb.cwd });
    expect(h.llmCalls.at(-1)?.apiKey).toBe("sk-from-shell");
  });

  test("a failed reload keeps the last good config and says what is wrong", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb);
    state = createWebState({ deps: h.deps });
    await state.reload();
    const before = state.current()!;
    await Bun.write(`${sb.home}/config.toml`, "");
    await state.reload();
    expect(state.problem()).toContain("llm section is missing");
    expect(state.current()!.loaded).toBe(before.loaded);
    expect(state.current()!.sessions).toBe(before.sessions);
  });

  test("reloads run one after another, so a slow earlier one cannot leave the older config", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb);
    let loads = 0;
    state = createWebState({
      deps: h.deps,
      load: async (deps) => {
        const n = ++loads;
        const loaded = await loadCliConfig(deps);
        if (n === 1) await Bun.sleep(50);
        return { ...loaded, path: `load ${n}` };
      },
    });
    await Promise.all([state.reload(), state.reload()]);
    expect(state.current()!.loaded.path).toBe("load 2");
  });

  test("after close, a reload makes no sessions", async () => {
    const h = makeHarness(sb);
    state = createWebState({ deps: h.deps });
    await state.close();
    await writeTestConfig(sb);
    await state.reload();
    expect(state.current()).toBeUndefined();
  });
});
