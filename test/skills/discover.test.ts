import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  checkSkillText,
  createSkillsContextProvider,
  discoverSkills,
  findSkill,
  MAX_INDEX_CHARS,
  parseFrontmatter,
  renderSkillsBlock,
  type Skill,
} from "../../src/skills";
import { makeSkillSandbox, putSkill, skillMd, type SkillSandbox } from "./helpers";

describe("parseFrontmatter", () => {
  test("reads single-line key: value pairs, ignores unknown keys, strips quotes", () => {
    const fm = parseFrontmatter(`---\nname: a-skill\ndescription: "Does a thing: well"\nlicense: MIT\ntags: [x, y]\n---\nBody here\n`);
    expect(fm?.meta).toEqual({ name: "a-skill", description: "Does a thing: well", license: "MIT", tags: "[x, y]" });
    expect(fm?.body).toBe("Body here\n");
  });

  test("single quotes, extra spaces, CRLF and a BOM are fine", () => {
    const fm = parseFrontmatter("﻿---\r\nname:   x \r\ndescription: 'it''s'\r\n---\r\nB");
    expect(fm?.meta.name).toBe("x");
    expect(fm?.meta.description).toBe("it''s");
  });

  test("indented lines and comments inside the block are ignored", () => {
    const fm = parseFrontmatter("---\nname: x\n  continued: no\n# note\ndescription: d\n---\n");
    expect(fm?.meta).toEqual({ name: "x", description: "d" });
  });

  test("no frontmatter, or one that never closes, is undefined", () => {
    expect(parseFrontmatter("just text")).toBeUndefined();
    expect(parseFrontmatter("---\nname: x\n")).toBeUndefined();
    expect(parseFrontmatter(" ---\nname: x\n---")).toBeDefined(); // leading space is tolerated on the fence
  });
});

describe("checkSkillText", () => {
  test("valid", () => {
    expect(checkSkillText(skillMd("deploy-app", "Deploys"), "deploy-app")).toEqual({ ok: true, name: "deploy-app", description: "Deploys" });
  });
  test.each([
    ["no frontmatter", "text", "frontmatter"],
    ["no name", "---\ndescription: d\n---\n", "name"],
    ["no description", "---\nname: x\n---\n", "description"],
    ["empty description", "---\nname: x\ndescription:\n---\n", "description"],
    ["uppercase name", "---\nname: Bad\ndescription: d\n---\n", "not valid"],
    ["leading hyphen", "---\nname: -bad\ndescription: d\n---\n", "not valid"],
    ["too long name", `---\nname: ${"a".repeat(65)}\ndescription: d\n---\n`, "not valid"],
    ["folder mismatch", "---\nname: other\ndescription: d\n---\n", "must equal the folder"],
    ["description over 1024", `---\nname: x\ndescription: ${"d".repeat(1025)}\n---\n`, "1024"],
  ])("rejects %s", (_label, text, fragment) => {
    const r = checkSkillText(text, "x");
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain(fragment);
  });
  test("a 64-character name and a 1024-character description are fine", () => {
    const name = "a".repeat(64);
    expect(checkSkillText(`---\nname: ${name}\ndescription: ${"d".repeat(1024)}\n---\n`, name).ok).toBe(true);
  });
});

describe("discoverSkills", () => {
  let sb: SkillSandbox;
  beforeEach(async () => {
    sb = await makeSkillSandbox();
  });
  afterEach(() => sb.cleanup());

  test("finds skills in both roots, sorted by name", async () => {
    await putSkill(sb.user, "zeta");
    await putSkill(sb.project, "alpha");
    await putSkill(sb.user, "mid");
    const found = await sb.skills.list();
    expect(found.map((s) => `${s.name}:${s.scope}`)).toEqual(["alpha:project", "mid:user", "zeta:user"]);
    expect(sb.warnings).toEqual([]);
  });

  test("the same name in both roots: the project wins", async () => {
    await putSkill(sb.user, "shared", { description: "from user" });
    await putSkill(sb.project, "shared", { description: "from project" });
    const found = await sb.skills.list();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ scope: "project", description: "from project" });
    expect((await findSkill(sb.skills.roots, "shared", () => {}))?.scope).toBe("project");
  });

  test("an invalid project skill is skipped with a warning, and the user skill of that name is used", async () => {
    await putSkill(sb.project, "shared", { text: "no frontmatter at all" });
    await putSkill(sb.user, "shared", { description: "from user" });
    const found = await sb.skills.list();
    expect(found).toHaveLength(1);
    expect(found[0]!.scope).toBe("user");
    expect(sb.warnings).toHaveLength(1);
    expect(sb.warnings[0]).toContain("shared");
  });

  test("invalid skills never crash: bad name, name/folder mismatch, missing description, big file, folder without SKILL.md", async () => {
    await putSkill(sb.user, "good");
    await putSkill(sb.user, "mismatch", { text: skillMd("other") });
    await putSkill(sb.user, "nodesc", { text: "---\nname: nodesc\n---\nx" });
    await putSkill(sb.user, "Bad_Name");
    await putSkill(sb.user, "huge", { text: skillMd("huge", "d", "x".repeat(1024 * 1024 + 10)) });
    await mkdir(join(sb.user, "empty-folder"));
    await writeFile(join(sb.user, "stray-file.md"), "x");
    const found = await sb.skills.list();
    expect(found.map((s) => s.name)).toEqual(["good"]);
    expect(sb.warnings).toHaveLength(4);
    expect(sb.warnings.join("\n")).toContain("mismatch");
    expect(sb.warnings.join("\n")).toContain("Bad_Name");
    expect(sb.warnings.join("\n")).not.toContain("empty-folder");
  });

  test("missing roots are fine", async () => {
    expect(await discoverSkills([{ dir: join(sb.root, "nope"), scope: "user" }], () => {})).toEqual([]);
  });
});

describe("the <skills> index block", () => {
  const skill = (name: string, description: string): Skill => ({
    name,
    description,
    dir: `/s/${name}`,
    file: `/s/${name}/SKILL.md`,
    scope: "user",
  });

  test("no skills means no block", async () => {
    expect(renderSkillsBlock([])).toBeUndefined();
    expect(await createSkillsContextProvider({ discover: async () => [] }).blocks()).toEqual([]);
  });

  test("one tagged block, name: description only, sorted, with the skill_view instruction", () => {
    const block = renderSkillsBlock([skill("b-skill", "Second"), skill("a-skill", "First one\nacross lines")])!;
    expect(block.startsWith("<skills>\n")).toBe(true);
    expect(block.endsWith("</skills>")).toBe(true);
    expect(block).toContain("skill_view(name)");
    const lines = block.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toEqual(["- a-skill: First one across lines", "- b-skill: Second"]);
  });

  test("the block never exceeds the cap and says how many skills were left out", () => {
    const many = Array.from({ length: 300 }, (_, i) => skill(`skill-${String(i).padStart(3, "0")}`, "d".repeat(100)));
    const block = renderSkillsBlock(many)!;
    expect(block.length).toBeLessThanOrEqual(MAX_INDEX_CHARS);
    const listed = block.split("\n").filter((l) => l.startsWith("- ")).length;
    expect(listed).toBeGreaterThan(10);
    expect(listed).toBeLessThan(300);
    expect(block).toContain(`(${300 - listed} more skills not listed`);
    // The first ones are the listed ones (sorted).
    expect(block).toContain("- skill-000:");
    expect(block).not.toContain("- skill-299:");
  });

  test("a small cap still gives a valid block; everything fitting means no note", () => {
    const three = [skill("a", "x"), skill("b", "y"), skill("c", "z")];
    expect(renderSkillsBlock(three, 10_000)).not.toContain("not listed");
    const tiny = renderSkillsBlock(three, 230)!;
    expect(tiny.length).toBeLessThanOrEqual(230);
    expect(tiny).toContain("more skill");
  });

  test("the provider reads the disk when asked and yields exactly one block", async () => {
    const sb = await makeSkillSandbox();
    try {
      await putSkill(sb.user, "one", { description: "First" });
      await putSkill(sb.project, "two", { description: "Second" });
      const blocks = await sb.skills.contextProvider.blocks();
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toContain("- one: First");
      expect(blocks[0]).toContain("- two: Second");
    } finally {
      await sb.cleanup();
    }
  });
});
