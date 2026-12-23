// `/model`: the picker on a terminal, the numbered list elsewhere, and where the choices come from.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { buildSlashMenuItems } from "../../src/cli/frontends/chat/chat-slash";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost, type SessionHost } from "../../src/cli/session/session-host";
import { loadModelRegistry, pendingRegistryRefresh, readRegistryProviders } from "../../src/cli/store/models-cache";
import { appendSpend } from "../../src/cli/store/spend";
import { textReply } from "../support/fake-llm";
import { configToml, KEY_VALUE, makeHarness, makeSandbox, waitFor, writeTestConfig, type HarnessOptions, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";

let sb: Sandbox;
const hosts: SessionHost[] = [];
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  await sb.cleanup();
});

const DAY = 24 * 60 * 60 * 1000;

/** A session host over the sandbox; `clock.now` moves the time the caches see. */
async function start(options: HarnessOptions = {}) {
  const h = makeHarness(sb, options);
  const clock = { now: Date.UTC(2026, 11, 9, 10, 0, 0) };
  h.deps.now = () => (clock.now += 7);
  const host = await createSessionHost({
    deps: h.deps,
    loaded: await loadCliConfig(h.deps),
    session: { mode: "interactive", allow: [], allowAll: false },
    transport: { notice: () => {} },
    features: { checkpoints: false, review: false, steering: false },
  });
  hosts.push(host);
  const line = async (text: string): Promise<string> => {
    const r = await host.dispatchLine(text);
    if (r.kind !== "output") throw new Error(`expected output, got ${r.kind}`);
    return r.output;
  };
  return { h, host, clock, line };
}

/** A models.dev cache as a successful refresh leaves it. */
async function writeRegistry(providers: Record<string, { api?: string; models: string[] }>, models: object = {}) {
  await mkdir(join(sb.home, "cache"), { recursive: true });
  await Bun.write(join(sb.home, "cache", "models-dev.json"), JSON.stringify({ version: 1, fetchedAt: Date.UTC(2026, 11, 9), models, providers }));
}

const GREEK = async () => ["alpha-1", "beta-2", "gamma-3"];

describe("/model without a terminal: a numbered list", () => {
  test("the provider's section holds the current model, the configured ones, then the listed ones, each once", async () => {
    await writeTestConfig(sb, { extra: '[models]\nfast = "beta-2"\nstrong = "strong-model"\n\n[pricing."beta-2"]\ninput = 1.5\noutput = 6\n' });
    const { line } = await start({ listModels: GREEK });
    const out = await line("/model");
    expect(out).toContain("Current model: fake-model on localhost:1");
    expect(out).toContain("localhost:1 (primary)");
    const ids = [...out.matchAll(/^\s*\d+\. (\S+)/gm)].map((m) => m[1]);
    expect(ids).toEqual(["fake-model", "beta-2", "strong-model", "alpha-1", "gamma-3"]);
    expect(out).toMatch(/1\. fake-model .*current.*100k ctx/);
    expect(out).toMatch(/beta-2 .*\$1\.5\/\$6 per M/);
  });

  test("/model <n> picks by the number shown", async () => {
    const { host, line } = await start({ listModels: GREEK });
    await line("/model");
    expect(await line("/model 3")).toContain("Switched to beta-2 on localhost:1.");
    expect(host.session.agent.model).toBe("beta-2");
    // The numbers still mean what was listed, though the current model changed.
    expect(await line("/model 4")).toContain("Switched to gamma-3 on localhost:1.");
    const out = await line("/model 99");
    expect(out).toContain("No model number 99");
    expect(host.session.agent.model).toBe("gamma-3");
  });

  test("/model <text> picks the one match, and lists several with their numbers", async () => {
    const { host, line } = await start({ listModels: GREEK });
    expect(await line("/model GAMMA")).toContain("Switched to gamma-3 on localhost:1.");
    const many = await line("/model a-");
    expect(many).toContain('match "a-"');
    expect(many).toMatch(/\d+\. alpha-1/);
    expect(many).toMatch(/\d+\. beta-2/);
    expect(host.session.agent.model).toBe("gamma-3");
    const number = Number(/(\d+)\. alpha-1/.exec(many)![1]);
    expect(await line(`/model ${number}`)).toContain("Switched to alpha-1 on localhost:1.");
  });

  test("an id only the provider lists needs no --force; an id nobody lists is refused as before", async () => {
    const { host, line } = await start({ listModels: GREEK });
    expect(await line("/model alpha-1")).toContain("Switched to alpha-1 on localhost:1.");
    const refused = await line("/model nothing-like-it");
    expect(refused).toContain('Unknown model "nothing-like-it"');
    expect(refused).toContain("--force");
    expect(await line("/model nothing-like-it --force")).toContain("Switched to nothing-like-it on localhost:1.");
    expect(host.session.agent.model).toBe("nothing-like-it");
  });

  test("at most 30 entries, with a hint to filter", async () => {
    const { line } = await start({ listModels: async () => Array.from({ length: 80 }, (_, i) => `bulk-${i}`) });
    const out = await line("/model");
    expect([...out.matchAll(/^\s*\d+\. /gm)]).toHaveLength(30);
    expect(out).toContain("30 of 81");
    expect(out).toContain("/model <text>");
    expect([...(await line("/model bulk-")).matchAll(/^\s*\d+\. /gm)]).toHaveLength(30);
  });

  test("a lone loose match is taken for a search word, not for something typed like an id", async () => {
    const { host, line } = await start({ listModels: async () => ["claude-sonnet-4-5", "gpt-4o"] });
    const typo = await line("/model claude-sonet");
    expect(typo).toContain('Unknown model "claude-sonet"');
    expect(typo).toMatch(/closest:\n.*\n\s+1\. claude-sonnet-4-5/);
    expect(host.session.agent.model).toBe("fake-model");
    expect(await line("/model sonet")).toContain("Switched to claude-sonnet-4-5 on localhost:1.");
    expect(host.modelCompletions("claude-sonet")).toEqual([]);
  });

  test("an id that holds terminal controls or spaces is not offered", async () => {
    const { line } = await start({ listModels: async () => ["ok-1", "bad\x1b[2J", "has space", "ok-2"] });
    const out = await line("/model");
    expect(out).not.toContain("\x1b");
    expect(out).not.toContain("has space");
    expect([...out.matchAll(/^\s*\d+\. (\S+)/gm)].map((m) => m[1])).toEqual(["fake-model", "ok-1", "ok-2"]);
  });

  test("recently used models come in a section before the provider's; ones it does not offer are left out of it", async () => {
    const entry = { surface: "chat" as const, session: "s", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0, kind: "prompt" as const };
    await appendSpend(sb.home, { ...entry, t: Date.UTC(2026, 11, 8), model: "gamma-3" });
    await appendSpend(sb.home, { ...entry, t: Date.UTC(2026, 11, 9), model: "other-provider-model" });
    const { line } = await start({ listModels: GREEK });
    const out = await line("/model");
    expect(out.indexOf("Recently used")).toBeLessThan(out.indexOf("localhost:1 (primary)"));
    const ids = [...out.matchAll(/^\s*\d+\. (\S+)/gm)].map((m) => m[1]);
    expect(ids).toEqual(["gamma-3", "fake-model", "alpha-1", "beta-2", "gamma-3"]);
  });

  test("a known id is switched to without asking the provider", async () => {
    let calls = 0;
    const { line } = await start({ listModels: async () => (calls++, ["alpha-1"]) });
    await line("/model fake-model");
    expect(calls).toBe(0);
  });
});

describe("/model: the provider's list", () => {
  test("is asked with the configured endpoint and key, and cached for a day", async () => {
    const queries: unknown[] = [];
    const { line, clock } = await start({ listModels: async (q) => (queries.push(q), ["alpha-1"]) });
    await line("/model");
    expect(queries).toEqual([{ provider: "openai-compat", baseUrl: "http://localhost:1/v1", apiKey: KEY_VALUE }]);
    clock.now += DAY - 60_000;
    expect(await line("/model")).toContain("alpha-1");
    expect(queries).toHaveLength(1);
    clock.now += 120_000;
    await line("/model");
    expect(queries).toHaveLength(2);
    const cache = await readFile(join(sb.home, "cache", "provider-models.json"), "utf8");
    expect(cache).toContain("alpha-1");
    expect(cache).not.toContain(KEY_VALUE);
    expect(cache).not.toContain("localhost");
  });

  test("another endpoint has its own cache entry", async () => {
    const first = await start({ listModels: async () => ["alpha-1"] });
    await first.line("/model");
    await Bun.write(join(sb.home, "config.toml"), configToml().replace("localhost:1/", "localhost:2/"));
    const second = await start({ listModels: async () => ["beta-2"] });
    const out = await second.line("/model");
    expect(out).toContain("beta-2");
    expect(out).not.toContain("alpha-1");
  });

  const failing = async (): Promise<string[]> => {
    throw new Error(`401 for ${KEY_VALUE}`);
  };

  test("when it cannot be fetched, the models.dev entries of that provider are used", async () => {
    await writeRegistry({ mine: { api: "http://localhost:1/v1", models: ["from-registry"] }, other: { api: "https://elsewhere.example/v1", models: ["not-mine"] } });
    const { line } = await start({ listModels: failing });
    const out = await line("/model");
    expect(out).toContain("from-registry");
    expect(out).not.toContain("not-mine");
    expect(out).toContain("could not be fetched");
    expect(out).not.toContain(KEY_VALUE);
    expect(await line("/model from-reg")).toContain("Switched to from-registry on localhost:1.");
  });

  test("and when models.dev has nothing either, only the configured models", async () => {
    await writeTestConfig(sb, { extra: '[models]\nfast = "beta-2"\n' });
    const { line } = await start({ listModels: failing });
    const out = await line("/model");
    expect([...out.matchAll(/^\s*\d+\. (\S+)/gm)].map((m) => m[1])).toEqual(["fake-model", "beta-2"]);
    expect(out).toContain("could not be fetched");
    expect(out).not.toContain(KEY_VALUE);
  });

  test("a provider that never answers is given up on after about 3 seconds", async () => {
    const { line } = await start({ listModels: () => new Promise<string[]>(() => {}) });
    const from = Date.now();
    expect(await line("/model")).toContain("could not be fetched");
    expect(Date.now() - from).toBeLessThan(4000);
  });

  test("the models.dev refresh keeps which provider offers what, without models that cannot call tools", async () => {
    const body = JSON.stringify({ deepseek: { api: "https://api.deepseek.com", models: { "deep-1": { limit: { context: 1000 } }, "embed-1": { tool_call: false } } } });
    await loadModelRegistry(sb.home, async () => body, () => 1);
    await pendingRegistryRefresh(sb.home);
    expect(readRegistryProviders(sb.home)).toEqual({ deepseek: { api: "https://api.deepseek.com", models: ["deep-1"] } });
  });
});

/** `karsa chat` on a fake terminal. */
function chat(options: HarnessOptions) {
  const tty = fakeTty(100);
  const h = makeHarness(sb, { ...options, stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const done = runCli(["chat"], h.deps);
  const seen = (text: string, from = 0) =>
    waitFor(() => tty.text().indexOf(text, from) >= 0, text, 4000).catch((e) => {
      throw new Error(`${(e as Error).message}\n${JSON.stringify(tty.text().slice(-1500))}\nstderr: ${h.err.text()}`);
    });
  const type = (text: string) => void tty.stdin.write(text);
  /** Waits until the session is open: the composer's meta line names it. */
  const ready = () => seen("sess0001");
  return { tty, h, done, seen, type, ready };
}

describe("/model in chat on a terminal", () => {
  test("opens a picker: type to filter, Enter switches, Esc leaves the model alone", async () => {
    const c = chat({ listModels: GREEK, turns: [textReply("ANSWERED")] });
    await c.ready();
    c.type("/model\r");
    await c.seen("Switch model");
    await c.seen("alpha-1");
    expect(c.tty.text()).toContain("current");
    expect(c.tty.text()).toContain("type to filter");
    c.type("gam");
    await c.seen("Filter:");
    c.type("\r");
    await c.seen("Switched to gamma-3 on localhost:1.");
    c.type("hi\r");
    await c.seen("ANSWERED");
    await c.seen("Ask anything", c.tty.text().indexOf("ANSWERED"));
    expect(c.h.llm.requests[0]!.model).toBe("gamma-3");

    const mark = c.tty.text().length;
    c.type("/model\r");
    await c.seen("Switch model", mark);
    c.type("\x1b[B");
    c.type("\x1b");
    await c.seen("Model unchanged (gamma-3).", mark);
    c.type("/exit\r");
    expect(await c.done).toBe(0);
  });

  test("the dropdown after `/model ` completes a model; a number stays a number", async () => {
    const c = chat({ listModels: GREEK });
    await c.ready();
    c.type("/model\r");
    await c.seen("Switch model");
    c.type("\x1b");
    await c.seen("Model unchanged");
    c.type("/model bet");
    await c.seen("/model beta-2");
    c.type("\r");
    await c.seen("Switched to beta-2 on localhost:1.");
    const mark = c.tty.text().length;
    c.type("/model 2");
    await c.seen("/model 2", mark);
    c.type("\r");
    // The second of the list (the current model is first), not the first id holding a "2".
    await c.seen("Switched to fake-model on localhost:1.", mark);
    c.type("/exit\r");
    expect(await c.done).toBe(0);
  });
});

describe("the slash dropdown", () => {
  test("offers what the session completes after `/model `, and nothing without a session", () => {
    const models = (partial: string) => (partial === "bet" ? [{ id: "beta-2", hint: "1M ctx" }] : []);
    expect(buildSlashMenuItems("/model bet", [], models)).toEqual([
      { name: "model beta-2", label: "/model beta-2", description: "1M ctx", insertText: "/model beta-2" },
    ]);
    expect(buildSlashMenuItems("/model bet", [])).toEqual([]);
  });

  test("a known id typed in full is not replaced by a longer one", async () => {
    await writeTestConfig(sb, { extra: '[models]\nfast = "beta-2-mini"\n\n[pricing."beta-9"]\ninput = 1\noutput = 1\n' });
    const { host } = await start({ listModels: GREEK });
    const ids = (partial: string) => host.modelCompletions(partial).map((m) => m.id);
    expect(ids("beta-2")).toEqual(["beta-2-mini"]);
    expect(ids("fake-model")).toEqual(["fake-model"]);
    expect(ids("12")).toEqual([]);
    expect(ids("--f")).toEqual([]);
    // "gpt-4o" is in the built-in price table: known, so Enter must send it as typed.
    expect(ids("gpt-4o")).toEqual([]);
  });
});

describe("karsa run", () => {
  test("-p /model prints the list and calls no model", async () => {
    const h = makeHarness(sb, { listModels: GREEK });
    expect(await runCli(["run", "-p", "/model"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Current model: fake-model");
    expect(h.out.text()).toContain("alpha-1");
    expect(h.out.text()).toContain("--model <id>");
    expect(h.llm.requests).toHaveLength(0);
  });

  test("-p /model fav and favs work, and an @ filter is part of the command", async () => {
    const run = async (prompt: string) => {
      const h = makeHarness(sb, { listModels: GREEK });
      expect(await runCli(["run", "-p", prompt], h.deps)).toBe(0);
      expect(h.llm.requests).toHaveLength(0);
      return h.out.text();
    };
    expect(await run("/model fav beta-2")).toContain("Added beta-2 (localhost:1) to favorites.");
    expect(await run("/model favs")).toContain("1. beta-2 ★");
    expect(await run("/model @localhost alp")).toContain("Switched to alpha-1 on localhost:1.");
    expect(await run("/model unfav beta-2")).toContain("Removed beta-2");
  });

  test("a prompt that only begins with /model goes to the model", async () => {
    const h = makeHarness(sb, { turns: [textReply("fine")] });
    expect(await runCli(["run", "-p", "/model is broken in my app"], h.deps)).toBe(0);
    expect(h.llm.requests).toHaveLength(1);
  });
});
