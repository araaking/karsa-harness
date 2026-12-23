import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEditBatches } from "../../src/cli/session/verify";
import { createMemorySink } from "../../src/core";
import { buildMainAgent } from "../../src/cli/session/session-agent";
import { buildCompactionSummarizer, resolveCompactionLlm } from "../../src/cli/session/session-compaction";
import { buildLlmChain, buildVariantLlmConfig } from "../../src/cli/session/session-llm";
import { resolveReviewLlm } from "../../src/cli/session/session-review";
import { buildSubagentRunner } from "../../src/cli/session/session-subagent";
import { createToolsetBuilder, filterToolsForMode } from "../../src/cli/session/session-toolset";
import { createCheckpointController } from "../../src/cli/session/session-checkpoints";
import { createCommandRegistry } from "../../src/cli/session/session-commands";
import { shellBaseEnv } from "../../src/cli/session/session-env";
import type { Tool } from "../../src/core";
import type { LlmClient } from "../../src/llm";
import { FakeLlmClient, errorTurn, textReply, toolCallTurn } from "../support/fake-llm";
import { configToml } from "./helpers";
import { parseConfig } from "../../src/config";

const tool = (name: string, readOnly?: boolean): Tool =>
  ({ name, description: name, parameters: { type: "object", properties: {} }, ...(readOnly ? { readOnly } : {}), execute: async () => ({ content: [] }) }) as unknown as Tool;

describe("buildCompactionSummarizer", () => {
  test("returns the structured summary and the usage of the call", async () => {
    const llm = new FakeLlmClient([textReply("## Goal\nship it")]);
    const compact = buildCompactionSummarizer({ llm, model: () => "m1" });
    const r = await compact("summarize this", new AbortController().signal);
    expect(r?.summary).toBe("## Goal\nship it");
    expect(r?.usage).toEqual({ input: 10, output: 5, cacheRead: 0, cacheWrite: 0 });
    expect(llm.requests[0]!.model).toBe("m1");
    expect(llm.requests[0]!.tools).toEqual([]);
    expect(JSON.stringify(llm.requests[0]!.messages)).toContain("summarize this");
  });

  test("an LLM error and a thrown error yield undefined; an empty answer yields only its usage", async () => {
    const err = buildCompactionSummarizer({ llm: new FakeLlmClient([errorTurn("boom")]), model: () => "m" });
    expect(await err("p", new AbortController().signal)).toBeUndefined();
    // F1-19: the call was billed, so its usage is handed back; the empty summary makes compaction fall
    // back to the deterministic one.
    const empty = buildCompactionSummarizer({ llm: new FakeLlmClient([textReply("   ")]), model: () => "m" });
    expect(await empty("p", new AbortController().signal)).toEqual({
      summary: "",
      usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
      model: "m",
    });
    const throwing = buildCompactionSummarizer({
      llm: { stream: () => { throw new Error("x"); } } as never,
      model: () => "m",
    });
    expect(await throwing("p", new AbortController().signal)).toBeUndefined();
  });

  test("the model is read at call time", async () => {
    const llm = new FakeLlmClient([textReply("a"), textReply("b")]);
    let m = "first";
    const compact = buildCompactionSummarizer({ llm, model: () => m });
    await compact("p", new AbortController().signal);
    m = "second";
    await compact("p", new AbortController().signal);
    expect(llm.requests.map((r) => r.model)).toEqual(["first", "second"]);
  });
});

describe("toolset", () => {
  const inputs = (extra: Partial<Parameters<typeof createToolsetBuilder>[0]> = {}) => ({
    config: { skills: { enabled: false } } as never,
    home: "/nonexistent-home",
    cwd: "/nonexistent-cwd",
    projectTrusted: false,
    base: [tool("read", true), tool("write"), tool("grep", true)],
    memoryTools: [tool("recall", true), tool("remember")],
    extraTools: [tool("mcp_x")],
    subagentTool: tool("subagent"),
    subagentToolName: "subagent",
    onWarning: () => {},
    ...extra,
  });

  test('buildToolset("minimal") offers only readOnly tools', () => {
    const b = createToolsetBuilder(inputs());
    const minimal = b.buildToolset("minimal");
    expect(minimal.offered.map((t) => t.name)).toEqual(["read", "grep", "recall"]);
    expect(minimal.offered.every((t) => t.readOnly === true)).toBe(true);
    // The gate still knows every tool.
    expect(minimal.all.map((t) => t.name)).toContain("write");
  });

  test("standard and parallel offer everything; childTools never contain the subagent tool", () => {
    const b = createToolsetBuilder(inputs());
    for (const mode of ["standard", "parallel"] as const) {
      const ts = b.buildToolset(mode);
      expect(ts.offered.map((t) => t.name)).toEqual(["read", "write", "grep", "recall", "remember", "mcp_x", "subagent"]);
      expect(ts.childTools.map((t) => t.name)).not.toContain("subagent");
    }
  });

  test("switching mode is a pure recomputation (same inputs, same result)", () => {
    const b = createToolsetBuilder(inputs());
    const a = b.buildToolset("minimal");
    b.buildToolset("standard");
    expect(b.buildToolset("minimal").offered.map((t) => t.name)).toEqual(a.offered.map((t) => t.name));
  });

  test("filterToolsForMode matches", () => {
    expect(filterToolsForMode([tool("a", true), tool("b")], "minimal").map((t) => t.name)).toEqual(["a"]);
  });
});

describe("buildLlmChain", () => {
  const cfg = (extra: string) => parseConfig(configToml({ llmExtra: extra }), { defaultMemoryProvider: "none" });

  test("without fallbacks the llm is the primary client", () => {
    const fake = new FakeLlmClient([]);
    const config = cfg("");
    const chain = buildLlmChain({ config, deps: { env: { FAKE_API_KEY: "k" }, createLlmClient: () => fake }, apiKey: "k", onWarning: () => {} });
    expect(chain.llm).toBe(fake);
    expect(chain.primary).toBe(fake);
  });

  test("buildVariantLlmConfig does not leak base_url across providers", () => {
    const config = cfg("");
    const v = buildVariantLlmConfig(config.llm, { provider: "anthropic", model: "claude-x" });
    expect(v.baseUrl).toBeUndefined();
    expect(v.contextWindow).toBeUndefined();
    expect(v.model).toBe("claude-x");
  });
});

describe("small factories", () => {
  test("shellBaseEnv hides secrets and KARSA_TRUST_PROJECT", () => {
    const env = shellBaseEnv({ A: "1", SECRET_KEY: "s", KARSA_TRUST_PROJECT: "1" }, ["secret_key"]);
    expect(env).toEqual({ A: "1" });
  });

  test("command registry is case-insensitive and ignores a leading slash", async () => {
    const r = createCommandRegistry();
    r.register("/Plan", () => ({ handled: true, prompt: "plan it" }));
    expect(r.has("plan")).toBe(true);
    expect(await r.run("PLAN", "")).toEqual({ handled: true, prompt: "plan it" });
    expect(r.names()).toEqual(["plan"]);
  });

  test("checkpoint controller can be built (no git needed until used)", () => {
    const c = createCheckpointController({ home: "/nonexistent", sessionId: "s", cwd: "/nonexistent", onWarning: () => {} });
    expect(typeof c.onPromptStart).toBe("function");
  });
});

describe("structure", () => {
  test("buildCompactionSummarizer returns the model that answered", async () => {
    const llm = new FakeLlmClient([textReply("ok")]);
    const compact = buildCompactionSummarizer({ llm, model: () => "cheap-m" });
    const r = await compact("p", new AbortController().signal);
    expect(r?.model).toBe("cheap-m");
  });

  test("resolveCompactionLlm respects compaction.model and compaction.fallback", async () => {
    const fbToml = `
[[llm.fallback]]
provider = "openai-compat"
model = "fb-model"
base_url = "https://fb.example/v1"
api_key_env = "FB_KEY"
`;
    const primary = new FakeLlmClient([errorTurn("rate limited", [])]);
    const fallback = new FakeLlmClient([textReply("## Goal\nfrom fallback")]);
    const cheap = new FakeLlmClient([errorTurn("server down", [])]);
    const makeClient = (cfg: { model: string }) =>
      cfg.model === "fb-model" ? fallback : cfg.model === "cheap-m" ? cheap : primary;

    const configInherit = parseConfig(
      configToml({
        llmExtra: fbToml,
        extra: `[compaction]\nmodel = "cheap-m"\n`,
      }),
      { defaultMemoryProvider: "none" },
    );
    const chain1 = buildLlmChain({
      config: configInherit,
      deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never },
      apiKey: "k",
      onWarning: () => {},
    });
    const r1 = resolveCompactionLlm({ config: configInherit, chain: chain1, apiKey: "k", mainModel: () => "main-m" });
    expect(r1.model()).toBe("cheap-m");
    const s1 = await buildCompactionSummarizer(r1)("sum", new AbortController().signal);
    expect(s1?.summary).toBe("## Goal\nfrom fallback");
    expect(s1?.model).toBe("fb-model");

    // fallback = "none" with no model override uses chain.primary (no fallback).
    const configNone = parseConfig(
      configToml({
        llmExtra: fbToml,
        extra: `[compaction]\nfallback = "none"\n`,
      }),
      { defaultMemoryProvider: "none" },
    );
    const chain2 = buildLlmChain({
      config: configNone,
      deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never },
      apiKey: "k",
      onWarning: () => {},
    });
    const r2 = resolveCompactionLlm({ config: configNone, chain: chain2, apiKey: "k", mainModel: () => "main-m" });
    expect(r2.llm).toBe(chain2.primary);
  });

  test("resolveReviewLlm respects review.fallback for same provider and skips main fallbacks across providers", async () => {
    const fbToml = `
[[llm.fallback]]
provider = "openai-compat"
model = "fb-model"
base_url = "https://fb.example/v1"
api_key_env = "FB_KEY"
`;
    const primary = new FakeLlmClient([errorTurn("overloaded")]);
    const fallback = new FakeLlmClient([textReply("ok-fb")]);
    const reviewModel = new FakeLlmClient([errorTurn("overloaded")]);
    const otherProvider = new FakeLlmClient([errorTurn("overloaded")]);
    const makeClient = (cfg: { provider: string; model: string }) =>
      cfg.provider === "anthropic" ? otherProvider : cfg.model === "fb-model" ? fallback : cfg.model === "rev-m" ? reviewModel : primary;

    const collect = async (c: LlmClient) => {
      const out = [];
      for await (const ev of c.stream({ model: "rev-m", system: "", messages: [], tools: [] }, new AbortController().signal)) out.push(ev);
      return out;
    };

    // No override + fallback = "none" -> primary directly.
    const cfgNone = parseConfig(configToml({ llmExtra: fbToml, review: `[review]\nfallback = "none"\n` }), { defaultMemoryProvider: "none" });
    const cNone = buildLlmChain({ config: cfgNone, deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never }, apiKey: "k", onWarning: () => {} });
    const revNone = resolveReviewLlm({
      config: cfgNone,
      deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" } },
      mainLlm: cNone.llm,
      primaryLlm: cNone.primary,
      wrapFallbacks: cNone.wrapFallbacks,
      model: "main-m",
      contextWindow: undefined,
      apiKey: "k",
      buildClient: cNone.buildClient,
      windowOf: () => undefined,
      onWarning: () => {},
    });
    expect(revNone.llm).toBe(cNone.primary);

    // Model override on same provider + default inherit -> wraps with fallback chain.
    const cfgInherit = parseConfig(configToml({ llmExtra: fbToml, review: `[review]\nmodel = "rev-m"\n` }), { defaultMemoryProvider: "none" });
    const cInherit = buildLlmChain({ config: cfgInherit, deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never }, apiKey: "k", onWarning: () => {} });
    const revInherit = resolveReviewLlm({
      config: cfgInherit,
      deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" } },
      mainLlm: cInherit.llm,
      primaryLlm: cInherit.primary,
      wrapFallbacks: cInherit.wrapFallbacks,
      model: "main-m",
      contextWindow: undefined,
      apiKey: "k",
      buildClient: cInherit.buildClient,
      windowOf: () => undefined,
      onWarning: () => {},
    });
    expect((await collect(revInherit.llm)).at(-1)?.type).toBe("done");

    // Different provider -> never attaches main's fallback chain.
    const cfgOther = parseConfig(
      configToml({ llmExtra: fbToml, review: `[review]\nprovider = "anthropic"\nmodel = "claude-x"\napi_key_env = "ANTH_KEY"\n` }),
      { defaultMemoryProvider: "none" },
    );
    const cOther = buildLlmChain({ config: cfgOther, deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never }, apiKey: "k", onWarning: () => {} });
    const revOther = resolveReviewLlm({
      config: cfgOther,
      deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk", ANTH_KEY: "ak" } },
      mainLlm: cOther.llm,
      primaryLlm: cOther.primary,
      wrapFallbacks: cOther.wrapFallbacks,
      model: "main-m",
      contextWindow: undefined,
      apiKey: "k",
      buildClient: cOther.buildClient,
      windowOf: () => undefined,
      onWarning: () => {},
    });
    expect(revOther.llm).toBe(otherProvider);
  });

  test("buildSubagentRunner respects subagent.fallback (inherit and none)", async () => {
    const fbToml = `
[[llm.fallback]]
provider = "openai-compat"
model = "fb-model"
base_url = "https://fb.example/v1"
api_key_env = "FB_KEY"
`;
    const primary = new FakeLlmClient([errorTurn("overloaded")]);
    const fallback = new FakeLlmClient([textReply("child-fb")]);
    const subModel = new FakeLlmClient([errorTurn("overloaded")]);
    const makeClient = (cfg: { model: string }) =>
      cfg.model === "fb-model" ? fallback : cfg.model === "sub-m" ? subModel : primary;

    const cfgInherit = parseConfig(configToml({ llmExtra: fbToml, extra: `[subagent]\nmodel = "sub-m"\n` }), { defaultMemoryProvider: "none" });
    const c1 = buildLlmChain({ config: cfgInherit, deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never }, apiKey: "k", onWarning: () => {} });
    const run1 = buildSubagentRunner({
      config: cfgInherit,
      subagent: cfgInherit.subagent!,
      sessionId: "s",
      cwd: "/tmp",
      system: "sys",
      parent: () => undefined,
      defaultModel: "main-m",
      mainLlm: c1.llm,
      primaryLlm: c1.primary,
      wrapFallbacks: c1.wrapFallbacks,
      clientForModel: (m) => c1.buildClient(buildVariantLlmConfig(cfgInherit.llm, { model: m }), "k"),
      windowOf: () => undefined,
      childTools: () => [],
      ownFileTools: () => [],
      mode: () => "standard",
      gate: () => undefined,
      batches: createEditBatches(),
      priceOverrides: {},
      now: () => 0,
      onWarning: () => {},
    });
    const out1 = await run1("do it");
    // A child's answer reaches the parent framed as untrusted data (F1-12).
    expect(out1.text).toMatch(/^<karsa-untrusted-\w+ source="subagent:\w+">\n.*\nchild-fb\n<\/karsa-untrusted-/);

    const cfgNone = parseConfig(configToml({ llmExtra: fbToml, extra: `[subagent]\nfallback = "none"\n` }), { defaultMemoryProvider: "none" });
    const c2 = buildLlmChain({ config: cfgNone, deps: { env: { FAKE_API_KEY: "k", FB_KEY: "fbk" }, createLlmClient: makeClient as never }, apiKey: "k", onWarning: () => {} });
    const run2 = buildSubagentRunner({
      config: cfgNone,
      subagent: cfgNone.subagent!,
      sessionId: "s",
      cwd: "/tmp",
      system: "sys",
      parent: () => undefined,
      defaultModel: "main-m",
      mainLlm: c2.llm,
      primaryLlm: c2.primary,
      wrapFallbacks: c2.wrapFallbacks,
      clientForModel: (m) => c2.buildClient(buildVariantLlmConfig(cfgNone.llm, { model: m }), "k"),
      windowOf: () => undefined,
      childTools: () => [],
      ownFileTools: () => [],
      mode: () => "standard",
      gate: () => undefined,
      batches: createEditBatches(),
      priceOverrides: {},
      now: () => 0,
      onWarning: () => {},
    });
    const out2 = await run2("do it");
    expect(out2.stopReason).toBe("error");
  });

  test("buildMainAgent wires limits.loop_guard and compaction.prune", async () => {
    const dir = mkdtempSync(join(tmpdir(), "karsa-main-agent-"));
    try {
      const failingTool: Tool = {
        name: "fail",
        description: "always fails",
        parameters: { type: "object", properties: { n: { type: "integer" } } },
        execute: async () => ({ content: [{ type: "text", text: "nope" }], isError: true }),
      };
      const config = parseConfig(
        configToml({ extra: `[limits]\nloop_guard = "strict"\n\n[compaction]\nprune = false\n` }),
        { defaultMemoryProvider: "none" },
      );
      const turns = [
        ...Array.from({ length: 10 }, (_, i) => toolCallTurn([{ id: `c${i}`, name: "fail", args: { n: i } }])),
        textReply("unreachable"),
      ];
      const llm = new FakeLlmClient(turns);
      const agent = buildMainAgent({
        llm,
        model: "m",
        system: "sys",
        tools: [failingTool],
        sessionId: "s1",
        sink: createMemorySink(),
        cwd: dir,
        config,
        contextWindow: 100_000,
        mode: "standard",
        explicitMode: false,
        gate: async () => ({ decision: "allow", source: "default" }),
        memory: { tools: [], guidance: "", onTurnEnd: async () => {}, stop: async () => {} },
        providers: [],
        priceOverrides: {},
        now: () => 0,
        onWarning: () => {},
      });
      const r = await agent.prompt("go");
      expect(r.stopReason).toBe("max_turn_requests");
      expect(r.detail).toBe("loop_detected");

      // With prune = false, large old tool output is sent in full.
      const big = "p".repeat(9000);
      const bigTool: Tool = {
        name: "big",
        description: "big",
        parameters: { type: "object", properties: { n: { type: "integer" } } },
        execute: async () => ({ content: [{ type: "text", text: big }] }),
      };
      const llm2 = new FakeLlmClient([
        ...Array.from({ length: 8 }, (_, i) => toolCallTurn([{ id: `b${i}`, name: "big", args: { n: i } }])),
        textReply("done"),
      ]);
      const agent2 = buildMainAgent({
        llm: llm2,
        model: "m",
        system: "sys",
        tools: [bigTool],
        sessionId: "s2",
        sink: createMemorySink(),
        cwd: dir,
        config,
        contextWindow: 100_000,
        mode: "standard",
        explicitMode: false,
        gate: async () => ({ decision: "allow", source: "default" }),
        memory: { tools: [], guidance: "", onTurnEnd: async () => {}, stop: async () => {} },
        providers: [],
        priceOverrides: {},
        now: () => 0,
        onWarning: () => {},
      });
      await agent2.prompt("go");
      const lastToolTexts = llm2.requests
        .at(-1)!
        .messages.filter((m) => m.role === "tool")
        .map((m) => m.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
      expect(lastToolTexts.every((t) => t.length === 9000)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("openSession stays a thin composition and web.ts has no Session cast", async () => {
    const root = new URL("../../src/cli/", import.meta.url);
    const session = await Bun.file(new URL("session/session.ts", root)).text();
    expect(session.split("\n").length).toBeLessThan(350);
    const web = await Bun.file(new URL("frontends/web/web.ts", root)).text();
    expect(web).not.toContain("as unknown as Session");
  });
});
