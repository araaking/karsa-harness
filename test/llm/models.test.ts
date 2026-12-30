import { describe, expect, test } from "bun:test";
import { keyCheckStatus, listModelIds } from "../../src/llm/models";
import type { FetchFn, FetchInit } from "../../src/llm/http";

function fakeFetch(response: () => Response, calls: { url: string; init: FetchInit }[] = []): FetchFn {
  return async (url, init) => {
    calls.push({ url, init });
    return response();
  };
}

const json = (data: unknown, status = 200) => () => new Response(JSON.stringify(data), { status });

describe("listModelIds", () => {
  test("openai-compat: GETs {base}/models with a bearer key and reads ids, deduplicated", async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    const ids = await listModelIds(
      "openai-compat",
      "https://openrouter.ai/api/v1/",
      "sk-test",
      fakeFetch(json({ data: [{ id: "a" }, { id: "b" }, { id: "a" }, { nope: 1 }, "x"] }), calls),
    );
    expect(ids).toEqual(["a", "b"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/models");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.headers.authorization).toBe("Bearer sk-test");
    expect(calls[0]!.init.body).toBeUndefined();
    // A redirect must not carry the key to another host.
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test("openai-compat without a key sends no authorization header (local servers)", async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    await listModelIds("openai-compat", "http://localhost:11434/v1", "", fakeFetch(json({ data: [] }), calls));
    expect(calls[0]!.init.headers.authorization).toBeUndefined();
  });

  test("anthropic: defaults to /v1/models with x-api-key and the version header", async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    const ids = await listModelIds("anthropic", undefined, "sk-ant", fakeFetch(json({ data: [{ id: "claude-x" }] }), calls));
    expect(ids).toEqual(["claude-x"]);
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/models?limit=1000");
    expect(calls[0]!.init.headers["x-api-key"]).toBe("sk-ant");
    expect(calls[0]!.init.headers["anthropic-version"]).toBeTruthy();
  });

  test("anthropic with a /v1 base does not double the version path", async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    await listModelIds("anthropic", "https://proxy.example/v1", "k", fakeFetch(json({ data: [] }), calls));
    expect(calls[0]!.url).toBe("https://proxy.example/v1/models?limit=1000");
  });

  test("a non-2xx response throws a readable error and never echoes the key", async () => {
    const fetchFn = fakeFetch(() => new Response(JSON.stringify({ error: { message: "bad key sk-secret-123" } }), { status: 401 }));
    await expect(listModelIds("openai-compat", "https://x.test/v1", "sk-secret-123", fetchFn)).rejects.toThrow("401");
    await expect(listModelIds("openai-compat", "https://x.test/v1", "sk-secret-123", fetchFn)).rejects.not.toThrow("sk-secret-123");
  });

  test("network failure and non-JSON responses throw instead of returning ids", async () => {
    const boom: FetchFn = async () => {
      throw new Error("connect refused");
    };
    await expect(listModelIds("openai-compat", "http://x.test/v1", "", boom)).rejects.toThrow("Could not list models");
    await expect(listModelIds("openai-compat", "http://x.test/v1", "", fakeFetch(() => new Response("nope", { status: 200 })))).rejects.toThrow(
      "not JSON",
    );
  });

  test("openai-compat without a base URL cannot list", async () => {
    await expect(listModelIds("openai-compat", undefined, "", fakeFetch(json({ data: [] })))).rejects.toThrow("needs a base URL");
  });
});

describe("keyCheckStatus", () => {
  test("GETs the address with the key and reports only the status", async () => {
    const calls: { url: string; init: FetchInit }[] = [];
    const status = await keyCheckStatus("https://openrouter.ai/api/v1/key", "sk-test", fakeFetch(json({ error: "no" }, 401), calls));
    expect(status).toBe(401);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/key");
    expect(calls[0]!.init.method).toBe("GET");
    expect(calls[0]!.init.headers.authorization).toBe("Bearer sk-test");
    expect(calls[0]!.init.redirect).toBe("error");
  });

  test("does not follow a redirect", async () => {
    let followed = 0;
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(String(++followed)) });
    const first = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.redirect(`http://127.0.0.1:${other.port}/`, 302) });
    try {
      await expect(keyCheckStatus(`http://127.0.0.1:${first.port}/key`, "sk-fake")).rejects.toThrow();
      expect(followed).toBe(0);
    } finally {
      await first.stop(true);
      await other.stop(true);
    }
  });

  test("gives up after its limit", async () => {
    const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
    try {
      await expect(keyCheckStatus(`http://127.0.0.1:${silent.port}/key`, "sk-fake", undefined, 50)).rejects.toThrow();
    } finally {
      await silent.stop(true);
    }
  });
});
