import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, MAX_TIMEOUT_S, parseConfig, stringifyConfig, writeConfig } from "../../src/config";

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

describe("upper bound on every *_timeout_s (BUG-37)", () => {
  test("the bound is 24 h and 0 stays allowed where it meant off", () => {
    expect(MAX_TIMEOUT_S).toBe(86_400);
    const c = parseConfig(`${base}idle_timeout_s = 86400\nconnect_timeout_s = 0\n`, OPTS);
    expect(c.llm.idleTimeoutS).toBe(86_400);
  });

  test("values that would overflow setTimeout are rejected with the key and the limit", () => {
    const cases: [string, string][] = [
      ["llm.idle_timeout_s", `${base}idle_timeout_s = 99999999\n`],
      ["llm.connect_timeout_s", `${base}connect_timeout_s = 86401\n`],
      ["bash.max_timeout_s", `${base}[bash]\nmax_timeout_s = 3000000\n`],
      ["bash.timeout_s", `${base}[bash]\ntimeout_s = 3000000\nmax_timeout_s = 3000000\n`],
      ["verify.timeout_s", `${base}[verify]\ncommand = "true"\ntimeout_s = 3000000\n`],
      ["review.exit_timeout_s", `${base}[review]\nexit_timeout_s = 3000000\n`],
    ];
    for (const [key, toml] of cases) {
      let err: unknown;
      try {
        parseConfig(toml, OPTS);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as ConfigError).message).toContain(key);
      expect((err as ConfigError).message).toContain("86400");
    }
  });
});

describe("config.toml file mode", () => {
  test.skipIf(process.platform === "win32")("writeConfig creates and rewrites config.toml as 0600", async () => {
    const dir = mkdtempSync(join(tmpdir(), "karsa-mode-"));
    try {
      const file = join(dir, "karsa", "config.toml");
      const config = parseConfig(base, OPTS);
      await writeConfig(file, config);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // An older world-readable file is tightened when rewritten.
      chmodSync(file, 0o644);
      await writeConfig(file, config);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
