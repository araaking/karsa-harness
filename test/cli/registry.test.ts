import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadModelRegistry, pendingRegistryRefresh, registryCacheExists, REGISTRY_RETRY_MS } from "../../src/cli/store/models-cache";
import { mergePriceOverrides } from "../../src/cli/session/llm";
import { modelRegistryCachePath } from "../../src/config";
import {
  parseModelsDevRegistry,
  registryContextWindow,
  registryPriceOverrides,
} from "../../src/llm/registry";
import { makeTmp } from "../tools/helpers";

const legacy = JSON.stringify({
  anthropic: {
    models: {
      "claude-x": {
        limit: { context: 200_000, output: 8192 },
        cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
      },
      broken: { limit: { context: "many" } },
    },
  },
  openai: {
    models: {
      "gpt-y": {
        limit: { context: 128_000 },
        cost: { input: 2.5, output: 10 },
      },
    },
  },
});

const newer = JSON.stringify({
  prov: {
    models: {
      "m-new": {
        limit: { context: 1_000_000 },
        cost: {
          text: {
            input: { price: 1.25, cache: { read: 0.125, write: 1.5625 } },
            output: { price: 10 },
          },
        },
      },
    },
  },
});

describe("parseModelsDevRegistry", () => {
  test("legacy flat shape: context + prices, broken models skipped", () => {
    const reg = parseModelsDevRegistry(legacy);
    expect(registryContextWindow(reg, "claude-x")).toBe(200_000);
    expect(registryPriceOverrides(reg)["claude-x"]).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      cacheWrite: 3.75,
    });
    expect(registryPriceOverrides(reg)["gpt-y"]).toEqual({ input: 2.5, output: 10 });
    expect(reg.has("broken")).toBe(false);
  });

  test("newer nested shape: cost.text.*.price and cache split", () => {
    const reg = parseModelsDevRegistry(newer);
    expect(registryContextWindow(reg, "m-new")).toBe(1_000_000);
    expect(registryPriceOverrides(reg)["m-new"]).toEqual({
      input: 1.25,
      output: 10,
      cacheRead: 0.125,
      cacheWrite: 1.5625,
    });
  });

  test("garbage in, empty registry out (never throws)", () => {
    expect(parseModelsDevRegistry("not json").size).toBe(0);
    expect(parseModelsDevRegistry('{"a":1}').size).toBe(0);
    expect(parseModelsDevRegistry("[]").size).toBe(0);
  });

  test("mergePriceOverrides: config wins field-by-field over registry", () => {
    const merged = mergePriceOverrides(
      { m: { input: 1, output: 2, cacheRead: 0.1 } },
      { m: { input: 9, output: 9 } },
    );
    expect(merged.m).toEqual({ input: 9, output: 9, cacheRead: 0.1 });
  });
});

describe("loadModelRegistry cache", () => {
  let tmp: Awaited<ReturnType<typeof makeTmp>>;
  beforeEach(async () => {
    tmp = await makeTmp();
  });
  afterEach(async () => {
    await tmp.cleanup();
  });

  /** Loads, waits for the refresh that load may have started, and loads again. */
  async function loadRefreshed(dir: string, fetcher: () => Promise<string>, now: () => number) {
    await loadModelRegistry(dir, fetcher, now);
    await pendingRegistryRefresh(dir);
    return loadModelRegistry(dir, fetcher, now);
  }

  test("a cold cache answers at once, fetches in the background, then serves the fresh cache", async () => {
    let calls = 0;
    let resolveFetch!: (body: string) => void;
    const fetcher = () => {
      calls++;
      return new Promise<string>((resolve) => (resolveFetch = resolve));
    };
    const now = () => 1_000_000;
    expect((await loadModelRegistry(tmp.dir, fetcher, now)).size).toBe(0);
    expect((await loadModelRegistry(tmp.dir, fetcher, now)).size).toBe(0);
    resolveFetch(legacy);
    await pendingRegistryRefresh(tmp.dir);
    expect(registryCacheExists(tmp.dir)).toBe(true);
    expect((await loadModelRegistry(tmp.dir, fetcher, now)).size).toBe(2);
    expect(calls).toBe(1);
    expect(modelRegistryCachePath(tmp.dir)).toContain("models-dev.json");
  });

  test("a failed first fetch is not repeated until the retry window has passed", async () => {
    let t = 1_000_000;
    let calls = 0;
    const failing = async (): Promise<string> => {
      calls++;
      throw new Error("offline");
    };
    expect((await loadRefreshed(tmp.dir, failing, () => t)).size).toBe(0);
    t += REGISTRY_RETRY_MS - 1;
    await loadModelRegistry(tmp.dir, failing, () => t);
    expect(calls).toBe(1);
    t += 2;
    await loadRefreshed(tmp.dir, failing, () => t);
    expect(calls).toBe(2);
    t += REGISTRY_RETRY_MS + 1;
    expect((await loadRefreshed(tmp.dir, async () => legacy, () => t)).size).toBe(2);
  });

  test("stale cache returns immediately without waiting for refresh, then updates in background", async () => {
    let t = 1_000_000;
    const now = () => t;
    await loadRefreshed(tmp.dir, async () => legacy, now);
    t += 25 * 60 * 60 * 1000; // >24h later: stale

    let resolveFetch!: (body: string) => void;
    let calls = 0;
    const slowFetcher = () => {
      calls++;
      return new Promise<string>((resolve) => {
        resolveFetch = resolve;
      });
    };

    const stale = await loadModelRegistry(tmp.dir, slowFetcher, now);
    expect(stale.size).toBe(2);
    expect(calls).toBe(1);
    // Duplicate stale load reuses the single in-flight refresh.
    await loadModelRegistry(tmp.dir, slowFetcher, now);
    expect(calls).toBe(1);

    resolveFetch(newer);
    await pendingRegistryRefresh(tmp.dir);
    expect(pendingRegistryRefresh(tmp.dir)).toBeUndefined();

    const updated = await loadModelRegistry(tmp.dir, slowFetcher, now);
    expect(updated.has("m-new")).toBe(true);
    expect(calls).toBe(1); // fresh now: no new fetch
  });

  test("stale cache refetches; fetcher failure falls back to stale cache, then empty", async () => {
    let t = 1_000_000;
    const now = () => t;
    await loadRefreshed(tmp.dir, async () => legacy, now);
    t += 25 * 60 * 60 * 1000; // >24h later: stale
    const failing = async (): Promise<string> => {
      throw new Error("offline");
    };
    const stale = await loadModelRegistry(tmp.dir, failing, now);
    await pendingRegistryRefresh(tmp.dir);
    expect(stale.size).toBe(2);
    const empty = await loadModelRegistry(join2(tmp.dir), failing, now);
    expect(empty.size).toBe(0);
    const noFetcher = await loadModelRegistry(join2(tmp.dir), undefined, now);
    expect(noFetcher.size).toBe(0);
  });

  test("cache file stores compact version 1 schema and ignores prototype keys", async () => {
    const evil = JSON.stringify({
      prov: {
        models: {
          __proto__: { limit: { context: 999 }, cost: { input: 1, output: 1 } },
          "cache-only-write": {
            limit: { context: 64_000 },
            cost: { text: { input: { price: 1, cache: { write: { price: 2 } } }, output: { price: 3 } } },
          },
        },
      },
    });
    const reg = await loadRefreshed(tmp.dir, async () => evil, () => 1_000_000);
    expect(Object.prototype.hasOwnProperty.call(reg, "__proto__")).toBe(false);
    expect(registryPriceOverrides(reg)["cache-only-write"]).toEqual({ input: 1, output: 3, cacheWrite: 2 });
    const saved = await Bun.file(modelRegistryCachePath(tmp.dir)).json();
    expect(saved.version).toBe(1);
    expect(saved.body).toBeUndefined();
  });
});

function join2(dir: string): string {
  return `${dir}-empty`;
}
