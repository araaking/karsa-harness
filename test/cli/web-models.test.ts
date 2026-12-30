// `karsa serve`: the models a live session can use (`GET /api/sessions/:id/models`) and changing its
// model, effort and permission mode (`PATCH /api/sessions/:id`).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createWebServer, type WebServer } from "../../src/cli/frontends/web/web";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { setFavorite } from "../../src/cli/store/model-favorites";
import { textReply, toolCallTurn, waitUntilAborted, type Turn } from "../support/fake-llm";
import { acpFixture, type AcpFixture } from "./acp-engine-support";
import { KEY_VALUE, makeSandbox, waitFor, writeTestConfig, type ConfigOptions, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

// sha256("openai-compat http://localhost:1/v1 FAKE_API_KEY"), 12 hex digits: `GET /api/state` names it too.
const PRIMARY = "6455ffb80181";
const B_KEY = "sk-test-B-KEY-that-must-never-be-sent-back-4567";
const TWO_PROVIDERS: ConfigOptions = {
  extra: '[[llm.fallback]]\nprovider = "anthropic"\nmodel = "claude-b"\nbase_url = "http://127.0.0.1:2"\napi_key_env = "B_KEY"\n',
};
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "off"];
const PERMISSIONS = ["strict", "ask", "auto-edit", "auto"];
const GREEK = async () => ["alpha-1", "beta-2"];

let sb: Sandbox;
let web: Web | undefined;
let server: WebServer | undefined;
let base = "";

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  web = undefined;
  await sb.cleanup();
});

async function start(turns: Turn[] = [], options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, turns, options);
  server = web.server;
  base = web.base;
  return web;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: webHeaders(server!.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

const create = async (): Promise<string> => (await call("POST", "/api/sessions", { cwd: sb.cwd })).data.sessionId;
const patch = (id: string, body: unknown) => call("PATCH", `/api/sessions/${id}`, body);
const show = async (id: string) => (await call("GET", `/api/sessions/${id}`)).data;
const models = async (id: string): Promise<any[]> => (await call("GET", `/api/sessions/${id}/models`)).data.models;
const prompt = (id: string, text = "go") => call("POST", `/api/sessions/${id}/prompt`, { text });

/** What a new session of the plain test config answers with. */
const fresh = (sessionId: string) => ({
  sessionId,
  cwd: sb.cwd,
  model: "fake-model",
  provider: PRIMARY,
  effort: "off",
  permissionMode: "ask",
  mode: "standard",
  state: "idle",
});

describe("GET /api/sessions/:id/models", () => {
  const entry = (model: string, over: object = {}) => ({
    provider: PRIMARY,
    providerName: "localhost:1",
    model,
    section: "localhost:1 (primary)",
    favorite: false,
    current: false,
    ...over,
  });

  test("lists what /model offers, under the provider id /api/state names, with the current model marked", async () => {
    await start([], { listModels: GREEK });
    const id = await create();
    const got = await call("GET", `/api/sessions/${id}/models`);
    expect(got).toEqual({ status: 200, data: { models: [entry("fake-model", { current: true }), entry("alpha-1"), entry("beta-2")] } });
    expect((await call("GET", "/api/state")).data.defaults.provider).toBe(PRIMARY);
  });

  test("a favorite comes first in its own section and is starred wherever it appears", async () => {
    setFavorite(sb.home, { provider: PRIMARY, model: "beta-2" }, true);
    await start([], { listModels: GREEK });
    expect(await models(await create())).toEqual([
      entry("beta-2", { section: "★ Favorites", favorite: true }),
      entry("fake-model", { current: true }),
      entry("alpha-1"),
      entry("beta-2", { favorite: true }),
    ]);
  });

  test(
    "providers that are silent or refuse do not fail the list, and it takes about 3 s at most",
    async () => {
      await writeTestConfig(sb, TWO_PROVIDERS);
      await start([], {
        env: { B_KEY },
        listModels: async (query) => {
          if (query.provider === "openai-compat") return new Promise<string[]>(() => {});
          throw new Error(`HTTP 401: bad key ${query.apiKey}`);
        },
      });
      const id = await create();
      const from = Date.now();
      const got = await call("GET", `/api/sessions/${id}/models`);
      expect(Date.now() - from).toBeLessThan(5000);
      expect(got.status).toBe(200);
      expect(got.data.models.map((m: any) => [m.providerName, m.model, m.current])).toEqual([
        ["localhost:1", "fake-model", true],
        ["127.0.0.1:2", "claude-b", false],
      ]);
      expect(JSON.stringify(got.data)).not.toContain(B_KEY);
      expect(JSON.stringify(got.data)).not.toContain(KEY_VALUE);
    },
    15_000,
  );

  test("a session that is not live is 404", async () => {
    await start();
    expect((await call("GET", "/api/sessions/nope/models")).status).toBe(404);
  });
});

describe("GET /api/sessions/:id", () => {
  test("names the session's settings, and whether it is busy", async () => {
    await start();
    const id = await create();
    expect(await show(id)).toEqual({ ...fresh(id), busy: false });
  });

  test("effort and permission mode are the ones the session runs with", async () => {
    await writeTestConfig(sb, { llmExtra: 'effort = "high"\n', extra: '[permissions]\ndefault_mode = "strict"\n' });
    await start();
    expect(await show(await create())).toMatchObject({ effort: "high", permissionMode: "strict" });
  });
});

describe("PATCH /api/sessions/:id", () => {
  test("switches the model: the answer is the new state and the next prompt is sent to it", async () => {
    const { h } = await start([textReply("hi")], { listModels: GREEK });
    const id = await create();
    expect(await patch(id, { model: "beta-2" })).toEqual({ status: 200, data: { ...fresh(id), model: "beta-2" } });
    expect(await show(id)).toEqual({ ...fresh(id), model: "beta-2", busy: false });
    expect((await models(id)).filter((m) => m.current).map((m) => m.model)).toEqual(["beta-2"]);
    await prompt(id);
    expect(h.llm.requests.map((r) => r.model)).toEqual(["beta-2"]);
  });

  test("a model with a provider moves the session to that provider", async () => {
    await writeTestConfig(sb, TWO_PROVIDERS);
    const { h } = await start([textReply("hi")], { env: { B_KEY } });
    const id = await create();
    const other = (await models(id)).find((m) => m.model === "claude-b")!.provider;
    expect(other).not.toBe(PRIMARY);
    expect(await patch(id, { model: "claude-b", provider: other })).toEqual({
      status: 200,
      data: { ...fresh(id), model: "claude-b", provider: other },
    });
    expect(h.llmCalls.at(-1)).toMatchObject({ llm: { baseUrl: "http://127.0.0.1:2", model: "claude-b" }, apiKey: B_KEY });
    await prompt(id);
    expect(h.llm.requests.map((r) => r.model)).toEqual(["claude-b"]);
  });

  test("effort takes each level and off, and goes with the next call", async () => {
    const { h } = await start([textReply("hi")]);
    const id = await create();
    for (const effort of [...EFFORTS, "high"]) {
      expect(await patch(id, { effort })).toEqual({ status: 200, data: { ...fresh(id), effort } });
    }
    await prompt(id);
    expect(h.llm.requests[0]!.effort).toBe("high");
  });

  test("an effort sent with a model wins over the model's own", async () => {
    const { h } = await start([textReply("hi")]);
    const id = await create();
    expect((await patch(id, { model: "beta-2", effort: "max" })).data).toMatchObject({ model: "beta-2", effort: "max" });
    await prompt(id);
    expect(h.llm.requests[0]).toMatchObject({ model: "beta-2", effort: "max" });
  });

  test("permissionMode takes each posture, and the gate follows it", async () => {
    await start([toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "x" } }]), textReply("done")]);
    const id = await create();
    for (const permissionMode of PERMISSIONS) {
      expect(await patch(id, { permissionMode })).toEqual({ status: 200, data: { ...fresh(id), permissionMode } });
    }
    // `auto` asks nothing: the prompt ends without anyone answering.
    expect((await prompt(id)).data.stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(true);
  });

  test("a refused request says why and changes nothing", async () => {
    await writeTestConfig(sb, { llmExtra: 'effort = "high"\n' });
    await start();
    const id = await create();
    const before = await show(id);
    const refused: [object, string][] = [
      [{ effort: "extreme" }, "effort must be one of: low, medium, high, xhigh, max, off"],
      [{ effort: "HIGH" }, "effort must be one of"],
      [{ effort: null }, "effort must be one of"],
      [{ permissionMode: "yolo" }, "permissionMode must be one of: strict, ask, auto-edit, auto"],
      [{ permissionMode: 1 }, "permissionMode must be one of"],
      [{ model: "" }, "model must be"],
      [{ model: 5 }, "model must be"],
      [{ model: "two words" }, "model must be"],
      [{ model: "bad\u001b[2J" }, "model must be"],
      [{ provider: PRIMARY }, "provider needs a model"],
      [{ model: "beta-2", provider: 5 }, "provider must be"],
      [{ model: "beta-2", provider: "000000000000", permissionMode: "auto", effort: "low" }, "not configured"],
      // A good model with a bad something else: the model stays, and so does the effort a switch resets.
      [{ model: "beta-2", effort: "extreme" }, "effort must be one of"],
      [{ model: "beta-2", permissionMode: "yolo" }, "permissionMode must be one of"],
      [{ effort: "low", permissionMode: "yolo" }, "permissionMode must be one of"],
      [{ permissionMode: "auto", effort: "extreme" }, "effort must be one of"],
    ];
    for (const [body, why] of refused) {
      expect({ body, answer: await patch(id, body) }).toEqual({ body, answer: { status: 400, data: { error: expect.stringContaining(why) } } });
      expect({ body, state: await show(id) }).toEqual({ body, state: before });
    }
  });

  test("a provider whose key is not set is refused, and nothing else in the request is applied", async () => {
    await writeTestConfig(sb, TWO_PROVIDERS);
    await start([], { env: { B_KEY: undefined } });
    const id = await create();
    const before = await show(id);
    const other = (await models(id)).find((m) => m.model === "claude-b")!.provider;
    const got = await patch(id, { model: "claude-b", provider: other, effort: "high", permissionMode: "auto" });
    expect(got).toEqual({ status: 400, data: { error: expect.stringContaining("B_KEY is not set") } });
    expect(await show(id)).toEqual(before);
  });

  test("while a prompt runs a model change is 409 and changes nothing; effort and permission mode still change", async () => {
    const { h } = await start([waitUntilAborted()]);
    const id = await create();
    const turn = prompt(id);
    await waitFor(() => h.llm.calls === 1, "the model call");
    const got = await patch(id, { model: "beta-2", effort: "max", permissionMode: "auto" });
    expect(got).toEqual({ status: 409, data: { error: expect.stringContaining("busy") } });
    expect(await show(id)).toEqual({ ...fresh(id), state: "working", busy: true });
    expect(await patch(id, { effort: "low", permissionMode: "strict" })).toEqual({
      status: 200,
      data: { ...fresh(id), effort: "low", permissionMode: "strict", state: "working" },
    });
    await call("POST", `/api/sessions/${id}/cancel`);
    await turn;
    expect((await patch(id, { model: "beta-2" })).status).toBe(200);
  });

  test("a model change is also 409 while a question waits", async () => {
    await start([toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "x" } }]), textReply("done")]);
    const id = await create();
    const turn = prompt(id);
    let state = "";
    const deadline = Date.now() + 3000;
    while (state !== "waiting" && Date.now() < deadline) {
      state = (await show(id)).state;
      await Bun.sleep(10);
    }
    expect(state).toBe("waiting");
    expect((await patch(id, { model: "beta-2" })).status).toBe(409);
    expect((await show(id)).model).toBe("fake-model");
    await call("POST", `/api/sessions/${id}/cancel`);
    await turn;
  });

  test("a session that is not live is 404", async () => {
    await start();
    expect((await patch("nope", { effort: "low" })).status).toBe(404);
  });
});

describe("a session on an external engine", () => {
  let fx: AcpFixture | undefined;
  afterEach(async () => {
    // The server first: it holds the session whose files the fixture removes.
    await server?.close();
    server = undefined;
    await fx?.cleanup();
    fx = undefined;
  });

  test("offers no models, and refuses settings Karsa cannot apply to it", async () => {
    fx = await acpFixture();
    const h = fx.harness();
    server = createWebServer({ deps: h.deps, loaded: await loadCliConfig(h.deps), host: "127.0.0.1", port: 0 });
    base = `http://127.0.0.1:${(await server.listen()).port}`;
    const id = (await call("POST", "/api/sessions", { cwd: fx.sb.cwd })).data.sessionId;
    const before = await show(id);
    expect(before).toMatchObject({ provider: "", effort: "off", permissionMode: "ask", busy: false });
    expect(await models(id)).toEqual([]);
    for (const body of [{ model: "haiku" }, { effort: "low" }, { permissionMode: "auto" }]) {
      expect(await patch(id, body)).toEqual({ status: 400, data: { error: expect.stringContaining("Not available with Claude (ACP)") } });
    }
    expect(await show(id)).toEqual(before);
  }, 30_000);
});
