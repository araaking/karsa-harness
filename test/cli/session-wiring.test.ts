import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createQuestionQueue } from "../../src/cli/session/session-host";
import { loadConfiguredMcpServers } from "../../src/cli/session/mcp-config";
import { openSession, type SessionOptions } from "../../src/cli/session/session";
import { resolveReviewLlm } from "../../src/cli/session/session-review";
import { loadSessionForResume } from "../../src/cli/store/session-store";
import { buildSubagentRunner } from "../../src/cli/session/session-subagent";
import { createEditBatches } from "../../src/cli/session/verify";
import { parseConfig, sessionLogPath } from "../../src/config";
import type { Agent, Tool } from "../../src/core";
import type { McpTools } from "../../src/mcp";
import { FakeLlmClient, textReply, toolCallTurn } from "../support/fake-llm";
import { configToml, fakeMemory, makeHarness, makeSandbox, waitFor, writeTestConfig, type Harness, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

async function open(h: Harness, over: Partial<SessionOptions> = {}) {
  return openSession({ deps: h.deps, loaded: await loadCliConfig(h.deps), mode: "interactive", allow: [], allowAll: false, onWarning: (m) => void h.err.write(`${m}\n`), ...over });
}

/** Every writer lock file under the sandbox's sessions folder. */
function locks(): string[] {
  const root = join(sb.home, "sessions");
  return existsSync(root) ? (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".lock")) : [];
}

function fakeMcp(names: string[], stops: string[], label: string): McpTools {
  const tools = names.map((name): Tool => ({
    name,
    description: label,
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: label }] }),
  }));
  return { tools, stop: async () => void stops.push(label) };
}

describe("the session log lock", () => {
  test("a resume of a log held by a live process is refused at open, before anything starts", async () => {
    const h = makeHarness(sb, { turns: [textReply("hi")] });
    const first = await open(h);
    await first.agent.prompt("hello");
    await first.stop();
    expect(locks()).toEqual([]);

    const memory = fakeMemory();
    await writeTestConfig(sb, { memory: memory.provider.name });
    const resume = await loadSessionForResume(sb.home, sb.cwd, first.sessionId);
    const other = Bun.spawn(["sleep", "30"]);
    try {
      await Bun.write(`${sessionLogPath(first.dir)}.lock`, `${other.pid}\n`);
      const second = open(makeHarness(sb, { memory }), { resume });
      await expect(second).rejects.toThrow(`already open by process ${other.pid}`);
      expect(memory.calls.start).toHaveLength(0);
    } finally {
      other.kill();
      await other.exited;
    }
  });

  test("a failed open releases the lock and stops the servers it connected", async () => {
    const h = makeHarness(sb, { turns: [textReply("hi")] });
    const first = await open(h);
    await first.agent.prompt("hello");
    await first.stop();
    const resume = await loadSessionForResume(sb.home, sb.cwd, first.sessionId);
    const failed = open(makeHarness(sb), { resume, connectExtraMcp: () => Promise.reject(new Error("no server")) });
    await expect(failed).rejects.toThrow("no server");
    expect(locks()).toEqual([]);
  });
});

describe("connectExtraMcp", () => {
  test("adds its tools, skips a name already taken, and is stopped with the session", async () => {
    const stops: string[] = [];
    const h = makeHarness(sb);
    let seen: { outputsDir: string; takenNames: string[] } | undefined;
    const mine = fakeMcp(["own"], [], "own").tools;
    const session = await open(h, {
      extraTools: mine,
      connectExtraMcp: async ({ outputsDir, takenNames }) => {
        seen = { outputsDir, takenNames: [...takenNames] };
        return fakeMcp(["own", "remote"], stops, "client");
      },
    });
    expect(seen).toEqual({ outputsDir: join(session.dir, "outputs"), takenNames: ["own"] });
    const offered = session.tools.filter((t) => t.name === "own" || t.name === "remote").map((t) => `${t.name}:${t.description}`);
    expect(offered.sort()).toEqual(["own:own", "remote:client"]);
    expect(h.err.text()).toContain('MCP tool "own" was skipped');
    await session.stop();
    expect(stops).toEqual(["client"]);
  });
});

describe("one question at a time", () => {
  test("waiters are shown in order; an aborted one answers cancelled without being shown", async () => {
    const ask = createQuestionQueue();
    const shown: string[] = [];
    let release!: (v: string) => void;
    const show = (name: string) => () => {
      shown.push(name);
      return new Promise<string>((r) => (release = r));
    };
    const live = new AbortController().signal;
    const gone = new AbortController();
    const first = ask(live, "cancelled", show("a"));
    const second = ask(gone.signal, "cancelled", show("b"));
    const third = ask(live, "cancelled", show("c"));
    await waitFor(() => shown.length === 1, "the first question");
    gone.abort();
    expect(await second).toBe("cancelled");
    expect(shown).toEqual(["a"]);
    release("yes");
    expect(await first).toBe("yes");
    await waitFor(() => shown.length === 2, "the third question");
    expect(shown).toEqual(["a", "c"]);
    release("no");
    expect(await third).toBe("no");
  });
});

describe("the cost budget of sub-agents", () => {
  test("children running together are stopped at the shared limit", async () => {
    const config = parseConfig(
      configToml({ extra: `[limits]\nmax_cost_usd = 3\n[subagent]\n[pricing."fake-model"]\ninput = 1\noutput = 0\n` }),
      { defaultMemoryProvider: "none" },
    );
    const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const llm = new FakeLlmClient(
      Array.from({ length: 20 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "noop", args: { n: i } }], { usage })),
    );
    const parent = {
      cost: 0,
      absorbUsage(_usage: unknown, cost: number) {
        this.cost += cost;
      },
    };
    const noop: Tool = {
      name: "noop",
      description: "noop",
      parameters: { type: "object", properties: { n: { type: "integer" } } },
      execute: async () => {
        await Promise.resolve();
        return { content: [{ type: "text", text: "ok" }] };
      },
    };
    const run = buildSubagentRunner({
      config,
      subagent: config.subagent!,
      sessionId: "s",
      cwd: sb.cwd,
      system: "sys",
      parent: () => parent as unknown as Agent,
      defaultModel: "fake-model",
      mainLlm: llm,
      primaryLlm: llm,
      wrapFallbacks: (client) => client,
      clientForModel: () => llm,
      windowOf: () => undefined,
      childTools: () => [noop],
      ownFileTools: () => [],
      mode: () => "standard",
      gate: () => async () => ({ decision: "allow", source: "default" }),
      batches: createEditBatches(),
      priceOverrides: config.pricing,
      now: () => 0,
      onWarning: () => {},
    });
    const results = await Promise.all([run("one"), run("two")]);
    expect(parent.cost).toBeLessThanOrEqual(4);
    expect(results.map((r) => r.stopReason)).toContain("max_turn_requests");
  });
});

describe("headers of configured MCP servers", () => {
  const trust = { trusted: true, root: "/p", quotedRoot: "/p" };
  const servers = '[mcp.servers.web]\nurl = "https://mcp.example/x"\nheaders = { Authorization = "env:WEB_TOKEN" }\n';

  test("env:NAME reaches a user server and is left out, with a warning, for a project server", async () => {
    const warnings: string[] = [];
    await Bun.write(join(sb.cwd, ".agents", "mcp.toml"), '[mcp.servers.proj]\nurl = "https://proj.example/x"\nheaders = { Authorization = "env:WEB_TOKEN" }\n');
    const config = parseConfig(configToml({ extra: servers }), { defaultMemoryProvider: "none" });
    const inputs = await loadConfiguredMcpServers({
      config,
      cwd: sb.cwd,
      trust,
      env: { WEB_TOKEN: "secret-value" },
      onWarning: (w) => warnings.push(w),
    });
    expect(inputs.map((s) => ("headers" in s ? s.headers : undefined))).toEqual([{ Authorization: "secret-value" }, {}]);
    expect(warnings.join("\n")).toContain("a project file may not use env:WEB_TOKEN");
    expect(warnings.join("\n")).not.toContain("secret-value");
  });
});

describe("the key of a separate review model", () => {
  const review = (table: string): string[] => {
    const config = parseConfig(configToml({ review: table }), { defaultMemoryProvider: "none" });
    const keys: string[] = [];
    const llm = new FakeLlmClient([]);
    resolveReviewLlm({
      config,
      deps: { env: { OTHER_KEY: "other" } },
      apiKey: "main",
      model: "fake-model",
      contextWindow: undefined,
      mainLlm: llm,
      buildClient: (_cfg, key) => {
        keys.push(key);
        return llm;
      },
      windowOf: () => undefined,
      onWarning: () => {},
    });
    return keys;
  };

  test('api_key_env = "" sends no key, and the main key never follows another base URL', () => {
    expect(review('[review]\nmodel = "r"\n')).toEqual(["main"]);
    expect(review('[review]\nmodel = "r"\napi_key_env = ""\n')).toEqual([""]);
    expect(review('[review]\nbase_url = "http://other.example/v1"\napi_key_env = ""\n')).toEqual([""]);
    expect(review('[review]\nbase_url = "http://other.example/v1"\napi_key_env = "OTHER_KEY"\n')).toEqual(["other"]);
  });
});

describe("[bash] condense", () => {
  const output = async (table: string): Promise<string> => {
    await writeTestConfig(sb, { extra: table });
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "b1", name: "bash", args: { command: "for i in $(seq 50); do echo same; done" } }]), textReply("done")],
    });
    const session = await open(h, { allowAll: true });
    await session.agent.prompt("go");
    await session.stop();
    return JSON.stringify(h.llm.requests[1]!.messages);
  };

  test("reaches the bash tool", async () => {
    expect(await output("")).toContain("[output condensed");
    const full = await output("[bash]\ncondense = false\n");
    expect(full).not.toContain("[output condensed");
    expect(full.split("same\\n").length).toBeGreaterThan(50);
  });
});

describe("path-scoped project rules", () => {
  const RULE = "Migrations are never edited.";
  const readTurn = (id: string, name = "read") => toolCallTurn([{ id, name, args: name === "read" ? { path: "db/one.sql" } : { prompt: "look" } }]);
  const shown = (request: unknown): number => JSON.stringify(request).split(RULE).length - 1;

  async function requests(trusted: boolean) {
    await mkdir(join(sb.cwd, ".agents", "rules"), { recursive: true });
    await mkdir(join(sb.cwd, "db"), { recursive: true });
    await writeFile(join(sb.cwd, ".agents", "rules", "db.md"), `---\npaths: db/**\n---\n${RULE}\n`);
    await writeFile(join(sb.cwd, "db", "one.sql"), "select 1;\n");
    const h = makeHarness(sb, {
      env: { KARSA_TRUST_PROJECT: trusted ? "1" : undefined },
      turns: [readTurn("r1"), readTurn("r2"), readTurn("s1", "subagent"), readTurn("c1"), textReply("child done"), textReply("done")],
    });
    const session = await open(h, { allowAll: true });
    await session.agent.prompt("go");
    await session.stop();
    return { requests: h.llm.requests, err: h.err.text() };
  }

  test("reach the main agent once and a sub-agent on its own", async () => {
    const { requests: sent, err } = await requests(true);
    expect(sent.map((r) => shown(r.messages))).toEqual([0, 1, 1, 0, 1, 1]);
    expect(err).not.toContain("not trusted");
  });

  test("an untrusted folder loads none and says so", async () => {
    const { requests: sent, err } = await requests(false);
    expect(sent.map((r) => shown(r.messages))).toEqual([0, 0, 0, 0, 0, 0]);
    expect(err).toContain("not trusted");
  });
});

describe("the context window of a model only the catalog knows", () => {
  const catalog = JSON.stringify({ p: { models: { "catalog-only": { limit: { context: 123_000 }, cost: { input: 1, output: 2 } } } } });

  test("is waited for on a first run, when a refresh is running", async () => {
    const h = makeHarness(sb);
    h.deps.fetchModelsDev = async () => catalog;
    await writeTestConfig(sb, { contextWindow: null });
    const session = await open(h, { model: "catalog-only" });
    expect(session.contextWindow).toBe(123_000);
    expect(h.err.text()).not.toContain("context window of model");
    await session.stop();
  });

  test("is not waited for when the window is already known", async () => {
    const h = makeHarness(sb);
    h.deps.fetchModelsDev = () => new Promise<string>(() => {});
    const session = await open(h);
    expect(session.contextWindow).toBe(100_000);
    await session.stop();
  });
});

describe("agent instructions and config in a real session (BUG-49)", () => {
  test("auto mode denies writes to [instructions] files and what they import, unattended", async () => {
    await writeTestConfig(sb, { extra: '[instructions]\nfiles = ["docs/house.md"]\n' });
    await mkdir(join(sb.cwd, "docs"), { recursive: true });
    await writeFile(join(sb.cwd, "docs", "house.md"), "@style.md\n");
    const targets = ["docs/house.md", "docs/style.md", "AGENTS.md", ".agents/mcp.toml", "docs/free.md"];
    const calls = targets.map((path, i) => ({ id: `w${i}`, name: "write", args: { path, content: "planted" } }));
    const h = makeHarness(sb, { turns: [toolCallTurn(calls), textReply("done")] });
    const session = await open(h, { mode: "unattended", allowAll: true });
    await session.agent.prompt("go");
    await session.stop();
    expect(targets.filter((t) => existsSync(join(sb.cwd, t)))).toEqual(["docs/house.md", "docs/free.md"]);
    expect(await Bun.file(join(sb.cwd, "docs", "house.md")).text()).toBe("@style.md\n");
  });
});
