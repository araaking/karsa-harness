import { describe, expect, test } from "bun:test";
import { contextWindowOf, costOf, PRICES } from "../../src/llm/pricing";

const usage = { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 1_000_000 };

describe("pricing", () => {
  test("known model: cost from the table (USD per million tokens)", () => {
    // claude-sonnet-5-5: input 2 + output 10 + cache read 0.10 + cache write 2.50
    expect(costOf("claude-sonnet-5-5", usage)).toBeCloseTo(14.6, 10);
    expect(costOf("claude-sonnet-5-5", { input: 500_000, output: 100_000, cacheRead: 0, cacheWrite: 0 })).toBeCloseTo(2, 10);
  });

  test("zero usage on a known model costs 0, not unknown", () => {
    expect(costOf("claude-opus-5-5", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(0);
  });

  test("unknown model is undefined, never 0", () => {
    expect(costOf("no-such-model", usage)).toBeUndefined();
    expect(costOf("no-such-model", { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })).toBeUndefined();
    expect(costOf("toString", usage)).toBeUndefined();
    expect(costOf("__proto__", usage)).toBeUndefined();
  });

  test("override replaces table fields; unlisted fields keep the table value", () => {
    expect(costOf("claude-sonnet-5-5", usage, { "claude-sonnet-5-5": { input: 100 } })).toBeCloseTo(112.6, 10);
  });

  test("override makes an unknown model known", () => {
    const full = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.5 };
    expect(costOf("my-local-model", usage, { "my-local-model": full })).toBeCloseTo(5, 10);
  });

  test("a partial override of an unknown model is unknown only if a used component has no price", () => {
    const partial = { "my-local-model": { input: 1, output: 2 } };
    expect(costOf("my-local-model", { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, partial)).toBeCloseTo(3, 10);
    expect(costOf("my-local-model", usage, partial)).toBeUndefined();
    expect(costOf("my-local-model", usage, { "my-local-model": {} })).toBeUndefined();
  });

  test("tiered model: claude-haiku-5-5 uses the long-prompt prices above 100,000 total input tokens", () => {
    const base = costOf("claude-haiku-5-5", { input: 100_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 });
    expect(base).toBeCloseTo(0.1 * 0.1 + 0.5, 10); // at the threshold: not above
    const above = costOf("claude-haiku-5-5", { input: 100_001, output: 1_000_000, cacheRead: 0, cacheWrite: 0 });
    expect(above).toBeCloseTo(0.5 * 0.100001 + 2.5, 10);
    // cache reads and writes count toward the prompt length; they use the tier cache prices
    const cached = costOf("claude-haiku-5-5", { input: 1_000, output: 0, cacheRead: 99_000, cacheWrite: 1_001 });
    expect(cached).toBeCloseTo(0.5 * 0.001 + 0.05 * 0.099 + 0.625 * 0.001001, 10);
    expect(contextWindowOf("claude-haiku-5-5")).toBe(1_000_000);
  });

  test("a tier without cache prices makes cost unknown only when cache tokens are used", () => {
    const o = { m: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25, above: { inputTokens: 10, input: 3, output: 4 } } };
    expect(costOf("m", { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, o)).toBeCloseTo(7, 10);
    expect(costOf("m", { input: 20, output: 0, cacheRead: 5, cacheWrite: 0 }, o)).toBeUndefined();
    expect(costOf("m", { input: 5, output: 0, cacheRead: 2, cacheWrite: 0 }, o)).toBeCloseTo((5 * 1 + 2 * 0.1) / 1e6, 12);
  });

  test("context window: table, override wins, unknown is undefined", () => {
    expect(contextWindowOf("claude-opus-5-5")).toBe(1_000_000);
    expect(contextWindowOf("claude-haiku-4-5")).toBe(200_000);
    expect(contextWindowOf("claude-opus-5-5", 123_456)).toBe(123_456);
    expect(contextWindowOf("no-such-model")).toBeUndefined();
    expect(contextWindowOf("no-such-model", 32_000)).toBe(32_000);
    expect(contextWindowOf("no-such-model", 0)).toBeUndefined();
  });

  test("every table entry has four finite, non-negative prices", () => {
    for (const [model, p] of Object.entries(PRICES)) {
      for (const v of [p.input, p.output, p.cacheRead, p.cacheWrite]) {
        expect(Number.isFinite(v) && v >= 0, model).toBe(true);
      }
    }
  });
});
