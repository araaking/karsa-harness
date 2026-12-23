import { describe, expect, test } from "bun:test";
import { buildLlmClient, priceOverrides } from "../../src/cli/session/llm";
import { buildLlmChain } from "../../src/cli/session/session-llm";
import type { Config, LlmConfig } from "../../src/config";
import { costOf } from "../../src/llm";
import type { LlmRequest } from "../../src/llm/types";
import { textReply } from "../support/fake-llm";
import { REQUEST, collect, fakeFetch, fixtureResponse } from "../llm/helpers";

describe("buildLlmClient: option mapping", () => {
  test("openai-compat: base_url, bearer key, max_tokens_param", async () => {
    const llm: LlmConfig = {
      provider: "openai-compat",
      model: "m",
      baseUrl: "http://localhost:9/v1",
      apiKeyEnv: "K",
      maxTokensParam: "max_completion_tokens",
    };
    const f = fakeFetch(() => fixtureResponse("openai-text.sse"));
    await collect(buildLlmClient(llm, "sk-abc", f.fetch), { ...REQUEST, maxTokens: 321 });
    const call = f.calls[0]!;
    expect(call.url).toBe("http://localhost:9/v1/chat/completions");
    expect(call.headers.authorization).toBe("Bearer sk-abc");
    expect(call.body.max_completion_tokens).toBe(321);
    expect(call.body.max_tokens).toBeUndefined();
  });

  test("openai-compat: an empty key sends no authorization header, and max_tokens is the default field", async () => {
    const llm: LlmConfig = { provider: "openai-compat", model: "m", baseUrl: "http://localhost:9/v1", apiKeyEnv: "" };
    const f = fakeFetch(() => fixtureResponse("openai-text.sse"));
    await collect(buildLlmClient(llm, "", f.fetch), { ...REQUEST, maxTokens: 5 });
    expect(Object.keys(f.calls[0]!.headers).map((k) => k.toLowerCase())).not.toContain("authorization");
    expect(f.calls[0]!.body.max_tokens).toBe(5);
  });

  test("anthropic: version, effort and auto_cache reach the request", async () => {
    const llm: LlmConfig = {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      baseUrl: "https://proxy.example.test",
      apiKeyEnv: "K",
      anthropicVersion: "2099-01-01",
      effort: "high",
      autoCache: false,
      eagerInputStreaming: false,
    };
    const f = fakeFetch(() => fixtureResponse("anthropic-text.sse"));
    await collect(buildLlmClient(llm, "sk-ant", f.fetch), { ...REQUEST, tools: [{ name: "t", description: "d", parameters: { type: "object" } }] });
    const call = f.calls[0]!;
    expect(call.url).toBe("https://proxy.example.test/v1/messages");
    expect(call.headers["x-api-key"]).toBe("sk-ant");
    expect(call.headers["anthropic-version"]).toBe("2099-01-01");
    expect(call.body.output_config).toEqual({ effort: "high" });
    expect(call.body.cache_control).toBeUndefined();
    expect(JSON.stringify(call.body.tools)).not.toContain("eager_input_streaming");
  });

  test("anthropic: defaults keep caching and eager streaming on", async () => {
    const llm: LlmConfig = { provider: "anthropic", model: "claude-sonnet-5-5", apiKeyEnv: "K" };
    const f = fakeFetch(() => fixtureResponse("anthropic-text.sse"));
    await collect(buildLlmClient(llm, "k", f.fetch), { ...REQUEST, tools: [{ name: "t", description: "d", parameters: { type: "object" } }] });
    const call = f.calls[0]!;
    expect(call.url).toBe("https://api.anthropic.com/v1/messages");
    expect(call.body.cache_control).toBeDefined();
    expect(JSON.stringify(call.body.tools)).toContain("eager_input_streaming");
    expect(call.body.output_config).toBeUndefined();
  });
});

describe("priceOverrides", () => {
  test("config pricing tables become cost overrides", () => {
    const overrides = priceOverrides({
      "my-local": { input: 2, output: 4 },
      "claude-sonnet-5-5": { input: 100, output: 100, cacheRead: 1 },
    });
    const u = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 };
    expect(costOf("my-local", { ...u, cacheRead: 0 })).toBeUndefined();
    expect(costOf("my-local", { ...u, cacheRead: 0 }, overrides)).toBe(6);
    expect(costOf("claude-sonnet-5-5", u, overrides)).toBe(201);
  });
});

describe("fallback entries keep their own limits (F1-13 / IMP-07)", () => {
  test("a fallback on another model never gets the primary's max_tokens or effort", async () => {
    const config = {
      llm: {
        provider: "openai-compat",
        model: "primary",
        baseUrl: "http://localhost:1/v1",
        apiKeyEnv: "",
        maxTokens: 5000,
        effort: "high",
        fallbacks: [{ provider: "openai-compat", model: "backup", baseUrl: "http://localhost:1/v1", maxTokens: 300 }],
      },
    } as unknown as Config;
    const seen: LlmRequest[] = [];
    const chain = buildLlmChain({
      config,
      apiKey: "",
      onWarning: () => {},
      deps: {
        env: {},
        createLlmClient: (llm) => ({
          async *stream(request) {
            seen.push(request);
            if (llm.model === "primary") yield { type: "error" as const, error: "overloaded", kind: "overloaded" as const };
            else yield* textReply("from backup");
          },
        }),
      },
    });
    await collect(chain.llm, { ...REQUEST, model: "primary", maxTokens: 5000, effort: "high" });
    expect(seen.map((r) => [r.model, r.maxTokens, r.effort])).toEqual([
      ["primary", 5000, "high"],
      ["backup", 300, undefined],
    ]);
  });
});
