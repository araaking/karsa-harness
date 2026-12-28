// `/model` across the configured providers: favorites, sections, switching, resume and search. Every
// provider here is a local server; the real adapters and the real listing talk to them.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost, type SessionHost } from "../../src/cli/session/session-host";
import { loadSessionForResume } from "../../src/cli/store/session-store";
import { sessionDir } from "../../src/config";
import { renderResponse } from "../e2e/fake-openai";
import { engineFixture, openHost } from "./engine-support";
import { KEY_VALUE, makeHarness, makeSandbox, waitFor, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";

const B_KEY = "sk-test-B-KEY-that-must-stay-with-B-4567";
const C_KEY = "sk-test-C-KEY-that-must-stay-with-C-8901";

interface Reply {
  text?: string;
  thinking?: { text: string; signature: string };
  toolUse?: { id: string; name: string; input: unknown };
  hang?: boolean;
}

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

interface FakeProvider {
  url: string;
  host: string;
  requests: Recorded[];
  posts(): Recorded[];
  stop(): void;
}

/** The Anthropic Messages stream of one reply. */
function anthropicSse(r: Reply): string {
  const events: { event: string; data: object }[] = [];
  const add = (data: { type: string; [k: string]: unknown }) => events.push({ event: data.type, data });
  add({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } });
  let index = 0;
  if (r.thinking) {
    add({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
    add({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: r.thinking.text } });
    add({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: r.thinking.signature } });
    add({ type: "content_block_stop", index: index++ });
  }
  if (r.text !== undefined) {
    add({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
    add({ type: "content_block_delta", index, delta: { type: "text_delta", text: r.text } });
    add({ type: "content_block_stop", index: index++ });
  }
  if (r.toolUse) {
    add({ type: "content_block_start", index, content_block: { type: "tool_use", id: r.toolUse.id, name: r.toolUse.name } });
    add({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(r.toolUse.input) } });
    add({ type: "content_block_stop", index: index++ });
  }
  add({ type: "message_delta", delta: { stop_reason: r.toolUse ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
  add({ type: "message_stop" });
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
}

function fakeProvider(kind: "openai" | "anthropic", models: string[], script: Reply[] = []): FakeProvider {
  const requests: Recorded[] = [];
  let served = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      const body = req.method === "POST" ? await req.json() : undefined;
      const path = new URL(req.url).pathname;
      requests.push({ method: req.method, path, headers, body });
      if (req.method === "GET" && path === "/v1/models") return Response.json({ data: models.map((id) => ({ id })) });
      const reply = script[served++] ?? { text: `reply ${served} of ${kind}` };
      if (reply.hang) return new Promise<Response>(() => {});
      const text =
        kind === "anthropic"
          ? anthropicSse(reply)
          : renderResponse(
              reply.toolUse
                ? { toolCalls: [{ id: reply.toolUse.id, name: reply.toolUse.name, args: reply.toolUse.input as Record<string, unknown> }] }
                : { text: reply.text ?? "" },
              served,
            );
      return new Response(text, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    host: `127.0.0.1:${server.port}`,
    requests,
    posts: () => requests.filter((r) => r.method === "POST"),
    stop: () => void server.stop(true),
  };
}

const A_MODELS = [
  "vendor-a/alpha-1",
  "deepseek/deepseek-v4-flash",
  "anthropic/claude-sonnet-4-5",
  "anthropic/claude-opus-4-6",
  "deepseek/deepseek-v4-pro",
  "shared-1",
];
const B_MODELS = ["claude-b", "claude-sonnet-5", "shared-1"];

let sb: Sandbox;
let a: FakeProvider;
let b: FakeProvider;
let c: FakeProvider;
const hosts: SessionHost[] = [];

function toml(opts: { fallbacks?: ("b" | "c")[]; extra?: string } = {}): string {
  const fallback = {
    b: `[[llm.fallback]]
provider = "anthropic"
model = "claude-b"
base_url = "${b.url}"
api_key_env = "B_KEY"
`,
    c: `[[llm.fallback]]
provider = "anthropic"
model = "claude-c"
base_url = "${c.url}"
api_key_env = "C_KEY"
`,
  };
  return `[llm]
provider = "openai-compat"
model = "vendor-a/alpha-1"
base_url = "${a.url}/v1"
api_key_env = "FAKE_API_KEY"
context_window = 100000

${(opts.fallbacks ?? ["b"]).map((name) => fallback[name]).join("\n")}
[memory]
provider = "none"

[review]
enabled = false
${opts.extra ?? ""}`;
}

const writeToml = (text: string) => writeFile(join(sb.home, "config.toml"), text);

beforeEach(async () => {
  sb = await makeSandbox();
  a = fakeProvider("openai", A_MODELS);
  b = fakeProvider("anthropic", B_MODELS);
  c = fakeProvider("anthropic", ["claude-c", "claude-sonnet-5"]);
  await writeToml(toml());
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  a.stop();
  b.stop();
  c.stop();
  await sb.cleanup();
});

function realHarness(env: Record<string, string | undefined> = {}) {
  const h = makeHarness(sb, { env: { B_KEY, C_KEY, ...env } });
  // The real adapters and the real model listing, against the local servers.
  delete h.deps.createLlmClient;
  delete h.deps.listModels;
  return h;
}

async function start(opts: { resume?: boolean; model?: string; env?: Record<string, string | undefined>; allowAll?: boolean } = {}) {
  const h = realHarness(opts.env);
  const warnings: string[] = [];
  const loaded = await loadCliConfig(h.deps);
  const resume = opts.resume ? await loadSessionForResume(sb.home, sb.cwd, "last") : undefined;
  const host = await createSessionHost({
    deps: h.deps,
    loaded,
    session: {
      mode: "interactive",
      allow: [],
      allowAll: opts.allowAll === true,
      ...(resume ? { resume } : {}),
      ...(opts.model ? { model: opts.model } : {}),
    },
    transport: { notice: () => {}, warn: (m) => void warnings.push(m) },
    features: { checkpoints: false, review: false, steering: false },
  });
  hosts.push(host);
  const line = async (text: string): Promise<string> => {
    const r = await host.dispatchLine(text);
    if (r.kind !== "output") throw new Error(`expected output, got ${r.kind}`);
    return r.output;
  };
  const close = async () => {
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
  };
  return { h, host, line, warnings, close };
}

const rows = (out: string) => [...out.matchAll(/^\s*\d+\. (\S+)/gm)].map((m) => m[1]!);
const numberOf = (out: string, id: string) => Number(new RegExp(`^\\s*(\\d+)\\. ${id.replace(/[/.]/g, "\\$&")}(?: |$)`, "m").exec(out)![1]);
const favoritesFile = async () => JSON.parse(await readFile(join(sb.home, "model-favorites.json"), "utf8"));
const logText = (host: SessionHost) => readFile(join(host.session.dir, "session.jsonl"), "utf8");
const logEntries = async (host: SessionHost) =>
  (await logText(host))
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));

describe("favorites", () => {
  test("/model fav, favs and unfav; they come first, are marked, and stay across sessions", async () => {
    const first = await start();
    expect(await first.line("/model favs")).toContain("No favorites yet");
    expect(await first.line("/model fav deepseek/deepseek-v4-pro")).toContain(`Added deepseek/deepseek-v4-pro (${a.host}) to favorites.`);
    expect(await first.line("/model fav claude-sonnet-5")).toContain(`Added claude-sonnet-5 (${b.host}) to favorites.`);
    const out = await first.line("/model");
    expect(out.indexOf("★ Favorites")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("★ Favorites")).toBeLessThan(out.indexOf(`${a.host} (primary)`));
    expect(rows(out).slice(0, 2)).toEqual(["deepseek/deepseek-v4-pro", "claude-sonnet-5"]);
    // Marked wherever else it appears.
    expect([...out.matchAll(/deepseek\/deepseek-v4-pro ★/g)].length).toBe(2);
    await first.close();

    const second = await start();
    const favs = await second.line("/model favs");
    expect(rows(favs)).toEqual(["deepseek/deepseek-v4-pro", "claude-sonnet-5"]);
    expect(favs).toContain(b.host);
    expect(await second.line("/model unfav deepseek/deepseek-v4-pro")).toContain("Removed");
    expect(rows(await second.line("/model favs"))).toEqual(["claude-sonnet-5"]);
    expect(await second.line("/model unfav deepseek/deepseek-v4-pro")).toContain("not a favorite");

    const file = await favoritesFile();
    expect(file.favorites).toHaveLength(1);
    expect(file.favorites[0].model).toBe("claude-sonnet-5");
    expect(typeof file.favorites[0].provider).toBe("string");
    const raw = await readFile(join(sb.home, "model-favorites.json"), "utf8");
    for (const secret of [KEY_VALUE, B_KEY, "http://"]) expect(raw).not.toContain(secret);
  });

  test("the same id under two providers is two favorites; @provider says which", async () => {
    const s = await start();
    await s.line("/model");
    const both = await s.line("/model fav shared-1");
    // The current provider offers it: that one is meant.
    expect(both).toContain(`Added shared-1 (${a.host})`);
    expect(await s.line(`/model fav @${b.host} shared-1`)).toContain(`Added shared-1 (${b.host})`);
    expect((await favoritesFile()).favorites.map((f: { model: string }) => f.model)).toEqual(["shared-1", "shared-1"]);
    expect(await s.line(`/model unfav @${a.host} shared-1`)).toContain("Removed");
    expect(rows(await s.line("/model favs"))).toEqual(["shared-1"]);
  });

  test("/model fav <n> takes the number shown, and with no id the current model", async () => {
    const s = await start();
    const out = await s.line("/model");
    expect(await s.line(`/model fav ${numberOf(out, "shared-1")}`)).toContain("Added shared-1");
    expect(await s.line("/model fav")).toContain("Added vendor-a/alpha-1");
    expect(await s.line("/model fav no-such-model-anywhere")).toContain("No model matches");
  });

  test("a corrupt favorites file is passed over, and replaced by the next favorite", async () => {
    await writeFile(join(sb.home, "model-favorites.json"), "{ not json");
    const s = await start();
    const out = await s.line("/model");
    expect(out).not.toContain("★ Favorites");
    expect(await s.line("/model fav shared-1")).toContain("Added shared-1");
    expect((await favoritesFile()).favorites).toHaveLength(1);
    await writeFile(join(sb.home, "model-favorites.json"), JSON.stringify({ favorites: [null, 3, { model: "x" }, { provider: "p" }] }));
    expect(await s.line("/model favs")).toContain("No favorites yet");
  });
});

describe("sections", () => {
  test("Favorites, Recently used, then each configured provider; an aggregator is grouped by vendor", async () => {
    const s = await start();
    await s.host.prompt("hello");
    await s.line("/model fav claude-sonnet-5");
    const out = await s.line("/model");
    const at = (text: string) => {
      const i = out.indexOf(text);
      expect(i).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [at("★ Favorites"), at("Recently used"), at(`${a.host} (primary)`), at(`${b.host} (fallback)`)];
    expect(order).toEqual([...order].sort((x, y) => x - y));
    const primary = out.slice(at(`${a.host} (primary)`), at(`${b.host} (fallback)`));
    expect(primary.indexOf("anthropic/\n")).toBeGreaterThan(0);
    expect(primary.indexOf("anthropic/\n")).toBeLessThan(primary.indexOf("deepseek/\n"));
    expect(primary.indexOf("deepseek/\n")).toBeLessThan(primary.indexOf("vendor-a/\n"));
    expect(rows(primary)).toEqual([
      "shared-1",
      "anthropic/claude-sonnet-4-5",
      "anthropic/claude-opus-4-6",
      "deepseek/deepseek-v4-flash",
      "deepseek/deepseek-v4-pro",
      "vendor-a/alpha-1",
    ]);
    // Context window as before; the other provider's list is its own.
    expect(out).toContain("100k ctx");
    expect(rows(out.slice(at(`${b.host} (fallback)`)))).toEqual(["claude-b", "claude-sonnet-5", "shared-1"]);
    // Numbers run on across the sections.
    expect([...out.matchAll(/^\s*(\d+)\. /gm)].map((m) => Number(m[1]))).toEqual(rows(out).map((_, i) => i + 1));
  });

  test("a recently used model is listed with the provider it ran on", async () => {
    const s = await start();
    await s.line("/model shared-1");
    await s.line(`/model @${b.host} shared-1`);
    await s.host.prompt("hello");
    await s.close();
    const next = await start({ model: "vendor-a/alpha-1" });
    const out = await next.line("/model");
    const recent = out.slice(out.indexOf("Recently used"), out.indexOf("(primary)"));
    expect(recent).toContain("shared-1");
    expect(recent).toContain(b.host);
  });
});

describe("each provider's list", () => {
  test("is asked with that provider's own key, sent to its own host only, and cached per provider", async () => {
    await writeToml(toml({ fallbacks: ["b", "c"] }));
    const s = await start();
    await s.line("/model");
    await s.line("/model");
    expect(a.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models"]);
    expect(b.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models"]);
    expect(c.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/models"]);
    expect(a.requests[0]!.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
    expect(a.requests[0]!.headers["x-api-key"]).toBeUndefined();
    expect(b.requests[0]!.headers["x-api-key"]).toBe(B_KEY);
    expect(b.requests[0]!.headers.authorization).toBeUndefined();
    expect(c.requests[0]!.headers["x-api-key"]).toBe(C_KEY);
    for (const [server, own] of [[a, KEY_VALUE], [b, B_KEY], [c, C_KEY]] as const) {
      const sent = JSON.stringify(server.requests);
      for (const key of [KEY_VALUE, B_KEY, C_KEY]) expect(sent.includes(key)).toBe(key === own);
    }
    const cache = await readFile(join(sb.home, "cache", "provider-models.json"), "utf8");
    expect(cache).not.toContain("127.0.0.1");
    for (const key of [KEY_VALUE, B_KEY, C_KEY]) expect(cache).not.toContain(key);
  });

  test("a provider whose key is not set is shown, never asked, and cannot be picked", async () => {
    const s = await start({ env: { B_KEY: undefined } });
    const out = await s.line("/model");
    expect(out).toContain("B_KEY is not set");
    expect(b.requests).toHaveLength(0);
    const refused = await s.line("/model claude-b");
    expect(refused).toContain("B_KEY is not set");
    expect(s.host.session.agent.model).toBe("vendor-a/alpha-1");
    expect(b.requests).toHaveLength(0);
  });
});

describe("switching provider", () => {
  test("keeps the history, sends each key only to its provider, and keeps signed thinking with the one that made it", async () => {
    b.stop();
    b = fakeProvider("anthropic", B_MODELS, [{ thinking: { text: "private reasoning of B", signature: "SIG-B" }, text: "from B" }]);
    await writeToml(toml({ fallbacks: ["b", "c"] }));
    const s = await start();
    await s.host.prompt("one");
    expect(await s.line("/model claude-b")).toContain(`Switched to claude-b on ${b.host}.`);
    await s.host.prompt("two");
    const atB = b.posts()[0]!;
    expect(atB.path).toBe("/v1/messages");
    expect(atB.body.model).toBe("claude-b");
    expect(atB.headers["x-api-key"]).toBe(B_KEY);
    expect(atB.headers.authorization).toBeUndefined();
    const texts = JSON.stringify(atB.body.messages);
    for (const t of ["one", "reply 1 of openai", "two"]) expect(texts).toContain(t);
    expect(a.posts()).toHaveLength(1);

    // C must not get what only B can read.
    expect(await s.line("/model claude-c")).toContain(`Switched to claude-c on ${c.host}.`);
    await s.host.prompt("three");
    const atC = c.posts()[0]!;
    expect(atC.headers["x-api-key"]).toBe(C_KEY);
    expect(JSON.stringify(atC.body.messages)).toContain("from B");
    expect(JSON.stringify(atC.body)).not.toContain("SIG-B");
    expect(JSON.stringify(atC.body)).not.toContain("private reasoning of B");

    // Back on B it is replayed again: nothing was thrown away.
    await s.line("/model claude-b");
    await s.host.prompt("four");
    expect(JSON.stringify(b.posts()[1]!.body.messages)).toContain("SIG-B");

    await s.line("/model vendor-a/alpha-1");
    await s.host.prompt("five");
    const back = a.posts()[1]!;
    expect(back.body.model).toBe("vendor-a/alpha-1");
    expect(back.headers.authorization).toBe(`Bearer ${KEY_VALUE}`);
    const history = JSON.stringify(back.body.messages);
    for (const t of ["one", "two", "from B", "three", "four", "five"]) expect(history).toContain(t);
    expect(history).not.toContain("SIG-B");
    expect(history).not.toContain("origin");

    for (const [server, own] of [[a, KEY_VALUE], [b, B_KEY], [c, C_KEY]] as const) {
      const sent = JSON.stringify(server.requests);
      for (const key of [KEY_VALUE, B_KEY, C_KEY]) expect(sent.includes(key)).toBe(key === own);
    }
  });

  test("is logged, and a resumed session goes on with the same provider and model", async () => {
    const s = await start();
    await s.host.prompt("one");
    await s.line("/model claude-sonnet-5");
    await s.host.prompt("two");
    const live = [...s.host.session.agent.messages];
    const switches = (await logEntries(s.host)).filter((e) => e.type === "model/switch");
    expect(switches.map((e) => [e.data.model, e.data.provider.name])).toEqual([["claude-sonnet-5", b.host]]);
    const log = await logText(s.host);
    for (const secret of [KEY_VALUE, B_KEY, b.url]) expect(log).not.toContain(secret);
    await s.close();

    const parsed = await loadSessionForResume(sb.home, sb.cwd, "last");
    expect(parsed.replay.messages).toEqual(live);
    const resumed = await start({ resume: true });
    expect(resumed.host.session.model).toBe("claude-sonnet-5");
    await resumed.host.prompt("three");
    expect(b.posts().at(-1)!.body.model).toBe("claude-sonnet-5");
    expect(JSON.stringify(b.posts().at(-1)!.body.messages)).toContain("two");
    expect(a.posts()).toHaveLength(1);
    await resumed.close();

    // `--model` wins over the log, on the primary.
    const flagged = await start({ resume: true, model: "vendor-a/alpha-1" });
    await flagged.host.prompt("four");
    expect(a.posts()).toHaveLength(2);
  });

  test("a switch before the first prompt is logged after the header", async () => {
    const s = await start();
    await s.line("/model claude-b");
    await s.host.prompt("one");
    const entries = await logEntries(s.host);
    expect(entries.map((e) => e.type).slice(0, 2)).toEqual(["session", "model/switch"]);
    await s.close();
    expect((await start({ resume: true })).host.session.model).toBe("claude-b");
  });

  test("a log without switches resumes on the configured model and provider", async () => {
    const dir = sessionDir(sb.home, sb.cwd, "oldsess1", Date.UTC(2026, 11, 1));
    await mkdir(dir, { recursive: true });
    const lines = [
      { type: "session", version: 1, id: "oldsess1", createdAt: 1, cwd: sb.cwd, model: "vendor-a/alpha-1" },
      { type: "user/message", seq: 1, time: 1, data: { text: "from before" } },
    ];
    await writeFile(join(dir, "session.jsonl"), `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`);
    const s = await start({ resume: true });
    expect(s.host.session.model).toBe("vendor-a/alpha-1");
    await s.host.prompt("and now");
    expect(JSON.stringify(a.posts()[0]!.body.messages)).toContain("from before");
    expect(b.posts()).toHaveLength(0);
  });

  test("a logged provider that config.toml no longer names is not used", async () => {
    const s = await start();
    await s.line("/model claude-b");
    await s.host.prompt("one");
    await s.close();
    await writeToml(toml({ fallbacks: ["c"] }));
    const resumed = await start({ resume: true });
    expect(resumed.host.session.model).toBe("vendor-a/alpha-1");
    expect(resumed.warnings.join("\n")).toContain("no longer configures");
    await resumed.host.prompt("two");
    expect(b.posts()).toHaveLength(1);
    expect(a.posts()).toHaveLength(1);
  });

  test("an unconfigured provider cannot be picked", async () => {
    const s = await start();
    expect(await s.line("/model @nowhere claude-b")).toContain("No model matches");
    expect(await s.line("/model @nowhere claude-b --force")).toContain("No configured provider matches");
    expect(s.host.session.agent.model).toBe("vendor-a/alpha-1");
    expect(() => s.host.session.setModel("x", "not-a-provider")).toThrow(/not configured/);
  });

  test("a running turn is not moved to another provider", async () => {
    a.stop();
    a = fakeProvider("openai", A_MODELS, [{ hang: true }]);
    await writeToml(toml());
    const s = await start();
    const running = s.host.prompt("one");
    await waitFor(() => a.posts().length === 1, "the request");
    const refused = await s.host.dispatchLine("/model claude-b");
    expect(refused.kind === "output" ? refused.output : "").toContain("turn");
    expect(s.host.session.agent.model).toBe("vendor-a/alpha-1");
    s.host.session.agent.abort();
    await running;
    expect(b.posts()).toHaveLength(0);
  });

  test("the compaction summary and the review follow the switch", async () => {
    const s = await start();
    for (let i = 0; i < 13; i++) await s.host.prompt(`prompt ${i} ${"long ".repeat(1000)}`);
    await s.line("/model claude-b");
    const kit = s.host.session.reviewKit!;
    expect(kit.model).toBe("claude-b");
    for await (const _ of kit.llm.stream({ model: kit.model, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "review" }] }], tools: [] }, new AbortController().signal)) void _;
    expect(b.posts()).toHaveLength(1);
    expect(await s.host.session.native!.compactNow()).toBe(true);
    expect(b.posts()).toHaveLength(2);
    expect(b.posts()[1]!.body.model).toBe("claude-b");
    await s.line("/model vendor-a/alpha-1");
    expect(kit.model).toBe("vendor-a/alpha-1");
  });

  test("a mode's own model runs on the primary provider, and leaving the mode goes back", async () => {
    await writeToml(toml({ extra: '[modes.cheap]\nmodel = "deepseek/deepseek-v4-flash"\n' }));
    const s = await start();
    await s.line("/model claude-b");
    await s.line("/mode cheap");
    await s.host.prompt("one");
    expect(a.posts()[0]!.body.model).toBe("deepseek/deepseek-v4-flash");
    expect(b.posts()).toHaveLength(0);
    await s.line("/mode standard");
    await s.host.prompt("two");
    expect(b.posts()[0]!.body.model).toBe("claude-b");
  });

  test("a sub-agent started after the switch runs on the new provider", async () => {
    b.stop();
    b = fakeProvider("anthropic", B_MODELS, [{ toolUse: { id: "toolu_1", name: "subagent", input: { prompt: "look around" } } }, { text: "child done" }, { text: "parent done" }]);
    await writeToml(toml());
    const s = await start({ allowAll: true });
    await s.line("/model claude-b");
    await s.host.prompt("delegate");
    expect(b.posts().map((r) => r.body.model)).toEqual(["claude-b", "claude-b", "claude-b"]);
    expect(JSON.stringify(b.posts()[1]!.body.messages)).toContain("look around");
    expect(a.posts()).toHaveLength(0);
  });

  test("a model asked for by id alone (ACP set_model) goes to the only provider that names it", async () => {
    const s = await start();
    s.host.session.setModel("claude-b");
    await s.host.prompt("one");
    expect(b.posts()[0]!.body.model).toBe("claude-b");
    s.host.session.setModel("vendor-a/alpha-1");
    await s.host.prompt("two");
    expect(a.posts()[0]!.body.model).toBe("vendor-a/alpha-1");
  });

  test("/handoff writes its brief and continues on the provider in use", async () => {
    const h = realHarness();
    const { PassThrough } = await import("node:stream");
    const stdin = new PassThrough();
    h.deps.stdin = stdin;
    const done = runCli(["chat"], h.deps);
    stdin.write("/model claude-b\nhello\n");
    await waitFor(() => h.out.text().includes("reply 1 of anthropic"), "the answer");
    stdin.write("/handoff\n");
    await waitFor(() => h.out.text().includes("Continuing in session"), "the handoff");
    stdin.write("again\n");
    await waitFor(() => b.posts().length === 3, "the next prompt");
    stdin.end("/exit\n");
    expect(await done).toBe(0);
    expect(a.posts()).toHaveLength(0);
    expect(b.posts().map((r) => r.body.model)).toEqual(["claude-b", "claude-b", "claude-b"]);
  });
});

describe("search", () => {
  test("is fuzzy: a unique match switches, several are listed under their sections", async () => {
    const s = await start();
    const many = await s.line("/model sonet");
    expect(many).toContain('match "sonet"');
    expect(rows(many).sort()).toEqual(["anthropic/claude-sonnet-4-5", "claude-sonnet-5"]);
    expect(many).toContain(`${a.host} (primary)`);
    expect(many).toContain(`${b.host} (fallback)`);
    expect(await s.line(`/model ${numberOf(many, "claude-sonnet-5")}`)).toContain(`Switched to claude-sonnet-5 on ${b.host}.`);
    expect(await s.line("/model alpha")).toContain(`Switched to vendor-a/alpha-1 on ${a.host}.`);
  });

  test("@vendor and @provider narrow it, with other words", async () => {
    const s = await start();
    expect(await s.line("/model @anthropic opus")).toContain(`Switched to anthropic/claude-opus-4-6 on ${a.host}.`);
    const flash = await s.line("/model @deepseek v4");
    expect(rows(flash).sort()).toEqual(["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"]);
    expect(await s.line("/model @deepseek flash")).toContain("Switched to deepseek/deepseek-v4-flash");
    expect(rows(await s.line(`/model @${b.host}`)).sort()).toEqual(["claude-b", "claude-sonnet-5", "shared-1"]);
  });

  test("an id on two providers: the current one wins, else both are listed", async () => {
    const s = await start();
    expect(await s.line("/model shared-1")).toContain(`Switched to shared-1 on ${a.host}.`);
    await writeToml(toml({ fallbacks: ["b", "c"] }));
    const t = await start();
    const two = await t.line("/model claude-sonnet-5");
    expect(rows(two)).toEqual(["claude-sonnet-5", "claude-sonnet-5"]);
    expect(two).toContain(`${b.host} (fallback)`);
    expect(two).toContain(`${c.host} (fallback)`);
    expect(t.host.session.agent.model).toBe("vendor-a/alpha-1");
    expect(await t.line("/model 2")).toContain(`Switched to claude-sonnet-5 on ${c.host}.`);
  });
});

describe("/model on a terminal", () => {
  test("sections, Ctrl+F toggles a favorite, typing filters, Enter switches provider", async () => {
    const tty = fakeTty(100, 40);
    const h = realHarness();
    h.deps.stdin = tty.stdin;
    h.deps.stdout = tty.stdout;
    const done = runCli(["chat"], h.deps);
    const seen = (text: string, from = 0) =>
      waitFor(() => tty.text().indexOf(text, from) >= 0, text, 5000).catch((e) => {
        throw new Error(`${(e as Error).message}\n${JSON.stringify(tty.text().slice(-2000))}\nstderr: ${h.err.text()}`);
      });
    const type = (text: string) => void tty.stdin.write(text);
    await seen("sess0001");
    type("/model\r");
    await seen("Switch model");
    await seen("↑/↓ move · Enter switch · Ctrl+F favorite · Esc cancel");
    await seen(`${a.host} (primary)`);
    let mark = tty.text().length;
    type("sonet-5");
    await seen("Filter:", mark);
    await seen("claude-sonnet-5", mark);
    type("\x06");
    await seen("★", mark);
    expect((await favoritesFile()).favorites.map((f: { model: string }) => f.model)).toEqual(["claude-sonnet-5"]);
    mark = tty.text().length;
    type("\x06");
    await waitFor(() => tty.text().length > mark, "a redraw");
    expect((await favoritesFile()).favorites).toEqual([]);
    type("\x06");
    mark = tty.text().length;
    type("\r");
    await seen(`Switched to claude-sonnet-5 on ${b.host}.`, mark);
    mark = tty.text().length;
    type("/model\r");
    await seen("★ Favorites", mark);
    type("\x1b");
    await seen("Model unchanged (claude-sonnet-5).", mark);
    type("/exit\r");
    expect(await done).toBe(0);
  });
});

describe("external engines", () => {
  test("keep /model, favorites included, as their own", async () => {
    const fx = await engineFixture();
    try {
      const { host } = await openHost(fx.harness());
      for (const line of ["/model sonnet", "/model fav sonnet", "/model favs"]) expect((await host.dispatchLine(line)).kind).toBe("unknown");
      await host.close();
      await expect(readFile(join(fx.sb.home, "model-favorites.json"), "utf8")).rejects.toThrow();
    } finally {
      await fx.cleanup();
    }
  }, 30_000);
});

describe("provider switching and error hints", () => {
  test("switching to a fallback provider does not duplicate it in its own fallback chain", async () => {
    const failing = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/v1/models") return Response.json({ data: [{ id: "fb-model" }] });
        failingPosts++;
        return Response.json({ error: { message: "boom" } }, { status: 400 });
      },
    });
    let failingPosts = 0;
    try {
      await writeToml(
        toml({
          fallbacks: [],
          extra: `[[llm.fallback]]\nprovider = "anthropic"\nmodel = "fb-model"\nbase_url = "http://127.0.0.1:${failing.port}"\napi_key_env = "B_KEY"\n`,
        }),
      );
      const s = await start();
      await s.line("/model fb-model");
      await s.host.prompt("hello");
      expect(failingPosts).toBe(1);
    } finally {
      void failing.stop(true);
    }
  });

  test("ambiguous @provider in /model --force reports multiple matches", async () => {
    await writeToml(toml({ fallbacks: ["b", "c"] }));
    const s = await start();
    const out = await s.line("/model @127.0.0.1 custom-x --force");
    expect(out).toContain("Multiple configured providers match @127.0.0.1");
    expect(out).toContain(a.host);
    expect(out).toContain(b.host);
  });

  test("failed /models fetch reports a safe category without leaking body text", async () => {
    const secret = "SHOULD-NOT-APPEAR-IN-NOTE";
    const denied = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ error: { message: secret } }), { status: 401 });
      },
    });
    try {
      await writeToml(
        toml({
          fallbacks: [],
          extra: `[[llm.fallback]]\nprovider = "anthropic"\nmodel = "fb-auth"\nbase_url = "http://127.0.0.1:${denied.port}"\napi_key_env = "B_KEY"\n`,
        }),
      );
      const s = await start();
      const out = await s.line("/model");
      expect(out).toContain("HTTP 401: check API key");
      expect(out).not.toContain(secret);
    } finally {
      void denied.stop(true);
    }
  });

  test("switching to a fallback provider does not retry that same provider on transient error", async () => {
    let posts = 0;
    const flaky = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (req.method === "GET" && path === "/v1/models") return Response.json({ data: [{ id: "flaky-model" }] });
        posts++;
        return Response.json(
          { error: { message: "overloaded" } },
          { status: 529, headers: { "retry-after": "0" } },
        );
      },
    });
    try {
      await writeToml(
        toml({
          fallbacks: [],
          extra: `[[llm.fallback]]\nprovider = "anthropic"\nmodel = "flaky-model"\nbase_url = "http://127.0.0.1:${flaky.port}"\napi_key_env = "B_KEY"\n`,
        }),
      );
      const s = await start();
      await s.line("/model flaky-model");
      await s.host.prompt("hello");
      // One retry cycle from the HTTP adapter (MAX_RETRIES + 1 = 5 attempts), never doubled by a duplicate fallback entry.
      expect(posts).toBe(5);
    } finally {
      void flaky.stop(true);
    }
  });
});
