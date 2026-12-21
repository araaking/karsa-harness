// P1 config keys: [limits] loop_guard, [compaction] keep_recent_tokens/model/fallback/prune,
// [subagent] fallback, [review] fallback.
import { describe, expect, test } from "bun:test";
import { ConfigError, parseConfig, stringifyConfig } from "../../src/config";

const OPTS = { defaultMemoryProvider: "default-mem" };
const MINIMAL = `
[llm]
provider = "openai-compat"
model = "m1"
base_url = "http://localhost:8080/v1"
api_key_env = ""
`;

function keyError(text: string): string | undefined {
  try {
    parseConfig(text, OPTS);
  } catch (e) {
    return e instanceof ConfigError ? e.key : String(e);
  }
  return undefined;
}

describe("P1 config keys", () => {
  test("defaults: nothing new is set", () => {
    const c = parseConfig(MINIMAL, OPTS);
    expect(c.limits.loopGuard).toBeUndefined();
    expect(c.compaction).toBeUndefined();
    expect(c.subagent).toBeUndefined();
    expect(c.review.fallback).toBeUndefined();
  });

  test("all new keys parse and round-trip", () => {
    const text = `${MINIMAL}
[limits]
loop_guard = "strict"
[compaction]
keep_recent_tokens = 20000
model = "cheap-model"
fallback = "none"
prune = false
[subagent]
fallback = "inherit"
[review]
fallback = "none"
`;
    const c = parseConfig(text, OPTS);
    expect(c.limits.loopGuard).toBe("strict");
    expect(c.compaction).toMatchObject({ keepRecentTokens: 20000, model: "cheap-model", fallback: "none", prune: false });
    expect(c.subagent?.fallback).toBe("inherit");
    expect(c.review.fallback).toBe("none");
    const again = parseConfig(stringifyConfig(c), OPTS);
    expect(again.limits.loopGuard).toBe("strict");
    expect(again.compaction).toEqual(c.compaction);
    expect(again.subagent?.fallback).toBe("inherit");
    expect(again.review.fallback).toBe("none");
  });

  test("invalid values name the key", () => {
    expect(keyError(`${MINIMAL}[limits]\nloop_guard = "loud"\n`)).toBe("limits.loop_guard");
    expect(keyError(`${MINIMAL}[compaction]\nkeep_recent_tokens = 0\n`)).toBe("compaction.keep_recent_tokens");
    expect(keyError(`${MINIMAL}[compaction]\nmodel = " "\n`)).toBe("compaction.model");
    expect(keyError(`${MINIMAL}[compaction]\nfallback = "x"\n`)).toBe("compaction.fallback");
    expect(keyError(`${MINIMAL}[compaction]\nprune = "yes"\n`)).toBe("compaction.prune");
    expect(keyError(`${MINIMAL}[subagent]\nfallback = "all"\n`)).toBe("subagent.fallback");
    expect(keyError(`${MINIMAL}[review]\nfallback = 1\n`)).toBe("review.fallback");
  });
});
