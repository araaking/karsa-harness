// F1-03..F1-09 and F2-14/F1-16 config keys: what they parse to, and that the new behaviour is off by default.

import { describe, expect, test } from "bun:test";
import { parseConfig, stringifyConfig, DEFAULT_SEARCH, DEFAULT_STOP_GATE } from "../../src/config";

const base = `[llm]\nprovider = "anthropic"\nmodel = "m"\napi_key_env = "K"\n`;
const parse = (extra = "") => parseConfig(base + extra, { defaultMemoryProvider: "none" });

describe("core loop config", () => {
  test("nothing is switched on by default (K6, K7, G2)", () => {
    const config = parse();
    for (const key of ["toolConcurrency", "maxParallel", "lengthContinuations", "repetitionGuard", "maxWallS", "maxTotalTokens"]) {
      expect(config.limits).not.toHaveProperty(key);
    }
    expect(config.stopGate).toBeUndefined();
    expect(DEFAULT_STOP_GATE).toEqual({ todos: false, verify: "off", maxNudges: 2 });
    expect(config.search).toBeUndefined();
    expect(DEFAULT_SEARCH.backend).toBe("builtin");
    expect(config.sessions?.historyTool).toBeUndefined();
    expect(config.mcp?.deferred).toBeUndefined();
  });

  test("the limits parse and survive a round trip", () => {
    const config = parse(
      `[limits]\ntool_concurrency = "safe"\nmax_parallel = 3\nlength_continuations = 2\nrepetition_guard = "abort"\n` +
        `max_wall_s = 90\nmax_total_tokens = 5000\nwrap_up_at = 0.5\n[search]\nbackend = "auto"\n`,
    );
    expect(config.limits).toMatchObject({
      toolConcurrency: "safe",
      maxParallel: 3,
      lengthContinuations: 2,
      repetitionGuard: "abort",
      maxWallS: 90,
      maxTotalTokens: 5000,
      wrapUpAt: 0.5,
    });
    expect(config.search).toEqual({ backend: "auto" });
    expect(parseConfig(stringifyConfig(config), { defaultMemoryProvider: "none" }).limits).toEqual(config.limits);
  });

  test("wrong values are refused", () => {
    expect(() => parse(`[limits]\ntool_concurrency = "fast"\n`)).toThrow("tool_concurrency");
    expect(() => parse(`[limits]\nmax_parallel = 0\n`)).toThrow("max_parallel");
    expect(() => parse(`[limits]\nwrap_up_at = 0\n`)).toThrow("wrap_up_at");
    expect(() => parse(`[sessions]\nhistory_tool = "yes"\n`)).toThrow("history_tool");
  });
});
