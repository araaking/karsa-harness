import { describe, expect, test } from "bun:test";
import {
  ConfigError,
  DEFAULT_REVIEW,
  DEFAULT_SKILLS,
  parseConfig,
  parseSessionFolder,
  pickSessionFolder,
  projectSkillsDir,
  reviewLogPath,
  sessionDir,
  sessionsRoot,
  skillsDir,
  stringifyConfig,
} from "../../src/config";
import { join } from "node:path";

const OPTS = { defaultMemoryProvider: "none" };
const BASE = `
[llm]
provider = "openai-compat"
model = "m1"
base_url = "http://localhost:8080/v1"
api_key_env = ""
`;

describe("config: [skills] and [review]", () => {
  test("defaults when the tables are absent", () => {
    const c = parseConfig(BASE, OPTS);
    expect(c.skills).toEqual({ enabled: true });
    expect(c.review).toEqual({
      enabled: true,
      memoryInterval: 10,
      skillInterval: 10,
      maxIterations: 8,
      onExit: true,
      exitTimeoutS: 60,
      autoAcceptSkills: false,
    });
    expect(c.skills).toEqual(DEFAULT_SKILLS);
    expect(c.review).toEqual(DEFAULT_REVIEW);
  });

  test("every key is read", () => {
    const c = parseConfig(
      `${BASE}
[skills]
enabled = false

[review]
enabled = false
memory_interval = 3
skill_interval = 0
max_iterations = 5
on_exit = false
exit_timeout_s = 12.5
`,
      OPTS,
    );
    expect(c.skills.enabled).toBe(false);
    expect(c.review).toEqual({ enabled: false, memoryInterval: 3, skillInterval: 0, maxIterations: 5, onExit: false, exitTimeoutS: 12.5, autoAcceptSkills: false });
  });

  test("unknown keys and bad values are errors that name the key", () => {
    const bad = (extra: string, key: string) => {
      try {
        parseConfig(BASE + extra, OPTS);
        throw new Error("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(ConfigError);
        expect((e as ConfigError).key).toBe(key);
      }
    };
    bad("\n[review]\nnudge = 1\n", "review.nudge");
    bad("\n[skills]\nroots = []\n", "skills.roots");
    bad("\n[review]\nmemory_interval = -1\n", "review.memory_interval");
    bad("\n[review]\nmemory_interval = 1.5\n", "review.memory_interval");
    bad("\n[review]\nmax_iterations = 0\n", "review.max_iterations");
    bad('\n[review]\nenabled = "yes"\n', "review.enabled");
    bad("\n[review]\nexit_timeout_s = -5\n", "review.exit_timeout_s");
    expect(() => parseConfig("review = 3\n" + BASE, OPTS)).toThrow(/review must be a table/);
  });

  test("only non-default values are written, and they round-trip", () => {
    const plain = parseConfig(BASE, OPTS);
    expect(stringifyConfig(plain)).not.toContain("[review]");
    expect(stringifyConfig(plain)).not.toContain("[skills]");
    const custom = parseConfig(`${BASE}\n[review]\nmemory_interval = 4\n[skills]\nenabled = false\n`, OPTS);
    const text = stringifyConfig(custom);
    expect(text).toContain("memory_interval = 4");
    expect(text).not.toContain("max_iterations");
    expect(parseConfig(text, OPTS)).toEqual(custom);
  });
});

describe("paths: skills, reviews and session lookup", () => {
  test("skill roots and review log paths", () => {
    expect(skillsDir("/h")).toBe(join("/h", "skills"));
    expect(projectSkillsDir("/p")).toBe(join("/p", ".agents", "skills"));
    expect(reviewLogPath("/s/dir", 3)).toBe(join("/s/dir", "reviews", "3.jsonl"));
  });

  test("sessionsRoot is the parent of every session folder of that cwd", () => {
    const dir = sessionDir("/h", "/work/app", "abcd1234", Date.UTC(2026, 11, 9, 10, 0, 0));
    expect(join(sessionsRoot("/h", "/work/app"), "20261209T100000_abcd1234")).toBe(dir);
  });

  test("parseSessionFolder splits stamp and id", () => {
    expect(parseSessionFolder("20261209T100000_abcd1234")).toEqual({ stamp: "20261209T100000", id: "abcd1234" });
    expect(parseSessionFolder("permissions.json")).toBeUndefined();
    expect(parseSessionFolder("20261209T100000")).toBeUndefined();
  });

  test("pickSessionFolder: last is the newest, an id matches exactly, errors are clear", () => {
    const names = ["20261208T090000_aaaa", "20261209T100000_bbbb", "20261209T100000_aaab", "notes.txt", "20261207T000000_cccc"];
    expect(pickSessionFolder(names, "last")).toEqual({ ok: true, name: "20261209T100000_bbbb" });
    expect(pickSessionFolder(names, "cccc")).toEqual({ ok: true, name: "20261207T000000_cccc" });
    expect(pickSessionFolder(names, "20261208T090000_aaaa")).toEqual({ ok: true, name: "20261208T090000_aaaa" });
    const missing = pickSessionFolder(names, "zzzz");
    expect(!missing.ok && missing.error).toContain("zzzz");
    expect(pickSessionFolder(names, "bbb").ok).toBe(false); // no prefix matching
    const none = pickSessionFolder(["notes.txt"], "last");
    expect(!none.ok && none.error).toContain("no sessions");
    expect(pickSessionFolder([], "last").ok).toBe(false);
  });

  test("an id that appears twice must be given as the folder name", () => {
    const names = ["20261208T090000_same", "20261209T100000_same"];
    const r = pickSessionFolder(names, "same");
    expect(!r.ok && r.error).toContain("more than one");
    expect(pickSessionFolder(names, "20261208T090000_same").ok).toBe(true);
  });
});
