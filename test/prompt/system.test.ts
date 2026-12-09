import { describe, expect, test } from "bun:test";
import { buildSystemPrompt } from "../../src/prompt";

describe("buildSystemPrompt", () => {
  test("is deterministic", () => {
    expect(buildSystemPrompt({ memoryGuidance: "g" })).toBe(buildSystemPrompt({ memoryGuidance: "g" }));
    expect(buildSystemPrompt({ memoryGuidance: "" })).toBe(buildSystemPrompt({ memoryGuidance: "" }));
  });

  test("covers the tools and the rules", () => {
    const p = buildSystemPrompt({ memoryGuidance: "" });
    for (const word of ["read", "edit", "write", "bash"]) expect(p).toContain(word);
    expect(p).toContain("without calling a tool");
    expect(p).toContain("denied");
    expect(p).toContain("first user message");
    expect(p).toContain("data");
  });

  test("is short", () => {
    expect(buildSystemPrompt({ memoryGuidance: "" }).split(/\s+/).length).toBeLessThan(400);
  });

  test("appends guidance verbatim only when non-empty", () => {
    const base = buildSystemPrompt({ memoryGuidance: "" });
    expect(buildSystemPrompt({ memoryGuidance: "   \n" })).toBe(base);
    const guidance = "Memory: use  recall.\nSecond line.";
    const withG = buildSystemPrompt({ memoryGuidance: guidance });
    expect(withG.startsWith(base)).toBe(true);
    expect(withG.endsWith(guidance)).toBe(true);
    expect(withG.length).toBeGreaterThan(base.length);
  });

  test("the static part does not mention memory products", () => {
    expect(buildSystemPrompt({ memoryGuidance: "" }).toLowerCase()).not.toContain("ingatan");
  });
});

describe("buildSystemPrompt: skills line", () => {
  test("is absent by default and present, once and short, when skills are on", () => {
    const base = buildSystemPrompt({ memoryGuidance: "" });
    expect(base).not.toContain("skill_view");
    expect(buildSystemPrompt({ memoryGuidance: "", skills: false })).toBe(base);
    const withSkills = buildSystemPrompt({ memoryGuidance: "", skills: true });
    expect(withSkills.startsWith(base)).toBe(true);
    expect(withSkills.match(/skill_view/g)).toHaveLength(1);
    expect(withSkills.slice(base.length).split(/\s+/).length).toBeLessThan(50);
  });

  test("stays constant for a config, and guidance still comes last", () => {
    const a = buildSystemPrompt({ memoryGuidance: "G", skills: true });
    expect(a).toBe(buildSystemPrompt({ memoryGuidance: "G", skills: true }));
    expect(a.endsWith("G")).toBe(true);
    expect(a.indexOf("skill_view")).toBeLessThan(a.indexOf("G"));
  });
});
