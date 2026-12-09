import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig, stringifyConfig } from "../../src/config";

const OPTS = { defaultMemoryProvider: "none" };
const base = '[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "http://localhost:1/v1"\n';

describe("llm time limits in the config", () => {
  test("unset by default (the adapters apply 180 s and 300 s)", () => {
    const c = parseConfig(base, OPTS);
    expect(c.llm.connectTimeoutS).toBeUndefined();
    expect(c.llm.idleTimeoutS).toBeUndefined();
  });

  test("connect_timeout_s and idle_timeout_s are read, fractions and 0 included, and survive a write", () => {
    const c = parseConfig(`${base}connect_timeout_s = 0.5\nidle_timeout_s = 0\n`, OPTS);
    expect(c.llm.connectTimeoutS).toBe(0.5);
    expect(c.llm.idleTimeoutS).toBe(0);
    const again = parseConfig(stringifyConfig(c), OPTS);
    expect(again.llm.connectTimeoutS).toBe(0.5);
    expect(again.llm.idleTimeoutS).toBe(0);
  });

  test("negative or non-numeric values are rejected, naming the key", () => {
    for (const key of ["connect_timeout_s", "idle_timeout_s"]) {
      expect(() => parseConfig(`${base}${key} = -1\n`, OPTS)).toThrow(ConfigError);
      expect(() => parseConfig(`${base}${key} = -1\n`, OPTS)).toThrow(`llm.${key}`);
      expect(() => parseConfig(`${base}${key} = "soon"\n`, OPTS)).toThrow(`llm.${key}`);
    }
  });
});
