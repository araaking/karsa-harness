import { describe, expect, test } from "bun:test";
import {
  ConfigError,
  parseConfig,
  stringifyConfig,
  type Config,
} from "../../src/config";

const OPTS = { defaultMemoryProvider: "none" };
const BASE = `
[llm]
provider = "openai-compat"
model = "m1"
base_url = "http://localhost:8080/v1"
api_key_env = ""
`;

function keyOf(text: string): string | undefined {
  try {
    parseConfig(text, OPTS);
    return undefined;
  } catch (e) {
    if (e instanceof ConfigError) return e.key;
    throw e;
  }
}

describe("v0.4 config sections", () => {
  test("absent sections stay absent (runtime defaults apply)", () => {
    const c = parseConfig(BASE, OPTS);
    expect(c.compaction).toBeUndefined();
    expect(c.mode).toBeUndefined();
    expect(c.ui).toBeUndefined();
    expect(c.subagent).toBeUndefined();
    expect(c.telegram).toBeUndefined();
    expect(c.limits.parallelTools).toBeUndefined();
    expect(c.review.model).toBeUndefined();
  });

  test("all documented keys are read", () => {
    const c = parseConfig(
      `${BASE}
[limits]
parallel_tools = true
[compaction]
enabled = false
threshold_fraction = 0.5
keep_recent = 8
[mode]
default = "parallel"
[ui]
show_thinking = true
[subagent]
enabled = false
model = "sub-m"
max_turns = 3
[review]
model = "rev-m"
provider = "anthropic"
api_key_env = "REV_KEY"
context_window = 50000
curator_interval = 7
[telegram]
token_env = "TG_TOKEN"
allowed_chat_ids = [1, -2]
cwd = "/tmp/work"
`,
      OPTS,
    );
    expect(c.limits.parallelTools).toBe(true);
    expect(c.compaction).toEqual({ enabled: false, thresholdFraction: 0.5, keepRecent: 8 });
    expect(c.mode).toEqual({ default: "parallel" });
    expect(c.ui).toEqual({ showThinking: true });
    expect(c.subagent).toEqual({ enabled: false, model: "sub-m", maxTurns: 3 });
    expect(c.review.model).toBe("rev-m");
    expect(c.review.provider).toBe("anthropic");
    expect(c.review.apiKeyEnv).toBe("REV_KEY");
    expect(c.review.contextWindow).toBe(50000);
    expect(c.review.curatorInterval).toBe(7);
    expect(c.telegram).toEqual({ tokenEnv: "TG_TOKEN", allowedChatIds: [1, -2], cwd: "/tmp/work" });
  });

  test("partial sections materialize with defaults", () => {
    const c = parseConfig(`${BASE}\n[compaction]\nkeep_recent = 9\n[mode]\n`, OPTS);
    expect(c.compaction).toEqual({ enabled: true, thresholdFraction: 0.85, keepRecent: 9 });
    expect(c.mode).toEqual({ default: "standard" });
  });

  test("validation names the offending key", () => {
    expect(keyOf(`${BASE}\n[compaction]\nthreshold_fraction = 0\n`)).toBe("compaction.threshold_fraction");
    expect(keyOf(`${BASE}\n[compaction]\nthreshold_fraction = 1.5\n`)).toBe("compaction.threshold_fraction");
    expect(keyOf(`${BASE}\n[compaction]\nkeep_recent = 0\n`)).toBe("compaction.keep_recent");
    expect(keyOf(`${BASE}\n[compaction]\nnope = true\n`)).toBe("compaction.nope");
    expect(keyOf(`${BASE}\n[mode]\ndefault = "fast"\n`)).toBe("mode.default");
    expect(keyOf(`${BASE}\n[ui]\nshow_thinking = "yes"\n`)).toBe("ui.show_thinking");
    expect(keyOf(`${BASE}\n[subagent]\nmax_turns = 0\n`)).toBe("subagent.max_turns");
    expect(keyOf(`${BASE}\n[telegram]\nallowed_chat_ids = ["a"]\n`)).toBe("telegram.allowed_chat_ids");
    expect(keyOf(`${BASE}\n[telegram]\ntoken_env = "not a name"\n`)).toBe("telegram.token_env");
    expect(keyOf(`${BASE}\n[review]\nmodel = ""\n`)).toBe("review.model");
    expect(keyOf(`${BASE}\n[review]\nprovider = "nope"\n`)).toBe("review.provider");
    expect(keyOf(`${BASE}\n[review]\ncurator_interval = -1\n`)).toBe("review.curator_interval");
    expect(keyOf(`${BASE}\n[limits]\nparallel_tools = "yes"\n`)).toBe("limits.parallel_tools");
    expect(keyOf(`${BASE}\n[extra]\n`)).toBe("(top level).extra");
  });

  test("a config carrying the new sections round-trips", () => {
    const full: Config = {
      ...parseConfig(BASE, OPTS),
      limits: { maxTurns: 9, parallelTools: true },
      review: {
        enabled: false,
        memoryInterval: 3,
        skillInterval: 0,
        maxIterations: 5,
        onExit: false,
        exitTimeoutS: 12.5,
        autoAcceptSkills: false,
        model: "rev-m",
        provider: "anthropic",
        apiKeyEnv: "REV_KEY",
        contextWindow: 50000,
        curatorInterval: 7,
      },
      compaction: { enabled: false, thresholdFraction: 0.5, keepRecent: 8 },
      mode: { default: "parallel" },
      ui: { showThinking: true },
      subagent: { enabled: false, model: "sub-m", maxTurns: 3 },
      telegram: { tokenEnv: "TG_TOKEN", allowedChatIds: [1, 2], cwd: "/tmp/work" },
    };
    expect(parseConfig(stringifyConfig(full), OPTS)).toEqual(full);
  });
});
