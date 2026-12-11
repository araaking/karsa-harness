import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "../../src/core";
import { MAX_SKILL_CONTENT_CHARS, MAX_SUPPORT_FILE_BYTES, replaceOnce } from "../../src/skills";
import { makeSkillSandbox, putSkill, skillMd, textOf, type SkillSandbox } from "./helpers";

let sb: SkillSandbox;
let manage: Tool;
beforeEach(async () => {
  sb = await makeSkillSandbox();
  manage = sb.skills.tools.find((t) => t.name === "skill_manage")!;
});
afterEach(() => sb.cleanup());

const run = (params: unknown) => manage.execute("id", params);
const read = (path: string) => readFile(path, "utf8");

/** Every file under `dir`, relative, so a test can prove nothing else was written. */
async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string, prefix: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(join(d, e.name), rel);
      else out.push(rel);
    }
  }
  await walk(dir, "");
  return out.sort();
}

describe("skill_manage: describe and permission shape", () => {
  test("describe gives action and resource; it is not read-only or irreversible", () => {
    expect(manage.describe!({ action: "create", name: "a" })).toEqual({
      action: "skill_manage",
      resource: "a",
      summary: "Skill create: a",
    });
    expect(manage.describe!({ action: "write_file", name: "a", file_path: "references/x.md" }).resource).toBe("a/references/x.md");
    expect(() => manage.describe!(undefined)).not.toThrow();
    expect(manage.readOnly).toBeUndefined();
    expect(manage.irreversible).toBeUndefined();
  });
});

describe("skill_manage: create", () => {
  test("creates <userRoot>/<name>/SKILL.md with the given content", async () => {
    const text = skillMd("new-skill", "Does new things", "Do this.\n");
    const r = await run({ action: "create", name: "new-skill", content: text });
    expect(r.isError).toBeUndefined();
    expect(await read(join(sb.user, "new-skill", "SKILL.md"))).toBe(text);
    // And discovery sees it right away.
    expect((await sb.skills.list()).map((s) => s.name)).toEqual(["new-skill"]);
  });

  test("never writes into the project folder", async () => {
    await run({ action: "create", name: "x", content: skillMd("x") });
    expect(await tree(sb.project)).toEqual([]);
    expect(await tree(join(sb.root, "project"))).toEqual([]);
  });

  test("fails when the skill already exists, and leaves it untouched", async () => {
    await putSkill(sb.user, "dup", { body: "ORIGINAL" });
    const r = await run({ action: "create", name: "dup", content: skillMd("dup", "d", "REPLACEMENT") });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("already exists");
    expect(await read(join(sb.user, "dup", "SKILL.md"))).toContain("ORIGINAL");
  });

  test("fails when a project skill of that name exists (it would hide the new one)", async () => {
    await putSkill(sb.project, "mine", {});
    const r = await run({ action: "create", name: "mine", content: skillMd("mine") });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("project");
    expect(await tree(sb.user)).toEqual([]);
  });

  test.each([
    ["no content", undefined, "needs content"],
    ["empty content", "  ", "needs content"],
    ["no frontmatter", "just text", "frontmatter"],
    ["name mismatch", skillMd("other"), "must equal the folder"],
    ["no description", "---\nname: v\n---\nx", "description"],
  ])("validates the frontmatter: %s", async (_label, content, fragment) => {
    const r = await run({ action: "create", name: "v", ...(content !== undefined ? { content } : {}) });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain(fragment);
    expect(await tree(sb.user)).toEqual([]);
  });

  test("an invalid name is refused before anything is written", async () => {
    for (const name of ["Bad", "../escape", "a/b", "", "-x", "x".repeat(65)]) {
      const r = await run({ action: "create", name, content: skillMd("x") });
      expect(r.isError).toBe(true);
    }
    expect(await tree(sb.user)).toEqual([]);
    expect(await tree(sb.root)).toEqual([]);
  });

  test("content over the limit is refused", async () => {
    const r = await run({ action: "create", name: "big", content: skillMd("big", "d", "x".repeat(MAX_SKILL_CONTENT_CHARS)) });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("limit");
  });
});

describe("skill_manage: patch", () => {
  test("replaces text that matches exactly once in SKILL.md", async () => {
    await putSkill(sb.user, "p", { body: "alpha\nbeta\ngamma\n" });
    const r = await run({ action: "patch", name: "p", old_text: "beta", new_text: "BETA $& $1" });
    expect(r.isError).toBeUndefined();
    expect(await read(join(sb.user, "p", "SKILL.md"))).toBe(skillMd("p", undefined, "alpha\nBETA $& $1\ngamma\n"));
  });

  test("zero matches and several matches are errors; the file is unchanged", async () => {
    const before = skillMd("p", undefined, "x x\n");
    await putSkill(sb.user, "p", { text: before });
    const none = await run({ action: "patch", name: "p", old_text: "zzz", new_text: "y" });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toContain("0 matches");
    const many = await run({ action: "patch", name: "p", old_text: "x", new_text: "y" });
    expect(many.isError).toBe(true);
    expect(textOf(many)).toContain("2 places");
    expect(await read(join(sb.user, "p", "SKILL.md"))).toBe(before);
  });

  test("identical, empty and missing old_text/new_text are errors", async () => {
    await putSkill(sb.user, "p");
    expect((await run({ action: "patch", name: "p", old_text: "Steps.", new_text: "Steps." })).isError).toBe(true);
    expect((await run({ action: "patch", name: "p", old_text: "", new_text: "a" })).isError).toBe(true);
    expect((await run({ action: "patch", name: "p", old_text: "Steps." })).isError).toBe(true);
  });

  test("patches a supporting file with file_path", async () => {
    await putSkill(sb.user, "p", { files: { "references/n.md": "one two" } });
    await run({ action: "patch", name: "p", file_path: "references/n.md", old_text: "two", new_text: "2" });
    expect(await read(join(sb.user, "p", "references", "n.md"))).toBe("one 2");
  });

  test("a patch that would break the frontmatter is refused and writes nothing", async () => {
    const before = skillMd("p", "Keep me");
    await putSkill(sb.user, "p", { text: before });
    const r = await run({ action: "patch", name: "p", old_text: "name: p", new_text: "name: renamed" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("nothing was written");
    const r2 = await run({ action: "patch", name: "p", old_text: "description: Keep me\n", new_text: "" });
    expect(r2.isError).toBe(true);
    expect(await read(join(sb.user, "p", "SKILL.md"))).toBe(before);
  });

  test("keeps CRLF line endings", async () => {
    await putSkill(sb.user, "p", { text: skillMd("p", "d", "a\nb\n").replace(/\n/g, "\r\n") });
    await run({ action: "patch", name: "p", old_text: "a\nb", new_text: "a\nB\nc" });
    expect(await read(join(sb.user, "p", "SKILL.md"))).toBe(skillMd("p", "d", "a\nB\nc\n").replace(/\n/g, "\r\n"));
  });

  test("a project skill is refused with a clear message and stays untouched", async () => {
    const before = skillMd("proj", "d", "keep\n");
    await putSkill(sb.project, "proj", { text: before });
    const r = await run({ action: "patch", name: "proj", old_text: "keep", new_text: "changed" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("project");
    expect(textOf(r)).toContain("never writes into the project");
    expect(await read(join(sb.project, "proj", "SKILL.md"))).toBe(before);
  });

  test("when a project skill hides a user skill of the same name, the user copy is not patched either", async () => {
    await putSkill(sb.project, "both", { body: "P" });
    await putSkill(sb.user, "both", { body: "U" });
    const r = await run({ action: "patch", name: "both", old_text: "U", new_text: "X" });
    expect(r.isError).toBe(true);
    expect(await read(join(sb.user, "both", "SKILL.md"))).toContain("U");
  });

  test("a missing skill or file is an error", async () => {
    expect((await run({ action: "patch", name: "ghost", old_text: "a", new_text: "b" })).isError).toBe(true);
    await putSkill(sb.user, "p");
    expect((await run({ action: "patch", name: "p", file_path: "nothing.md", old_text: "a", new_text: "b" })).isError).toBe(true);
  });

  test("traversal through file_path is refused", async () => {
    await putSkill(sb.user, "p");
    await writeFile(join(sb.root, "outside.txt"), "outside");
    for (const file_path of ["../../outside.txt", "..\\..\\..\\outside.txt", join(sb.root, "outside.txt"), "x:y"]) {
      const r = await run({ action: "patch", name: "p", file_path, old_text: "outside", new_text: "pwned" });
      expect(r.isError).toBe(true);
    }
    expect(await read(join(sb.root, "outside.txt"))).toBe("outside");
  });
});

describe("skill_manage: write_file", () => {
  test("creates and overwrites a supporting file, including new folders", async () => {
    await putSkill(sb.user, "w");
    const r = await run({ action: "write_file", name: "w", file_path: "references/deep/notes.md", content: "v1" });
    expect(r.isError).toBeUndefined();
    expect(await read(join(sb.user, "w", "references", "deep", "notes.md"))).toBe("v1");
    await run({ action: "write_file", name: "w", file_path: "references/deep/notes.md", content: "v2" });
    expect(await read(join(sb.user, "w", "references", "deep", "notes.md"))).toBe("v2");
  });

  test("SKILL.md can never be written with write_file (any spelling)", async () => {
    const before = skillMd("w", "d", "keep\n");
    await putSkill(sb.user, "w", { text: before });
    for (const file_path of ["SKILL.md", "skill.md", "Skill.MD"]) {
      const r = await run({ action: "write_file", name: "w", file_path, content: "---\nname: w\n---\n" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("patch");
    }
    expect(await read(join(sb.user, "w", "SKILL.md"))).toBe(before);
  });

  test("the skill must exist; a project skill is refused", async () => {
    const missing = await run({ action: "write_file", name: "ghost", file_path: "references/a.md", content: "x" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("create");
    await putSkill(sb.project, "proj");
    const proj = await run({ action: "write_file", name: "proj", file_path: "references/a.md", content: "x" });
    expect(proj.isError).toBe(true);
    expect(await tree(join(sb.project, "proj"))).toEqual(["SKILL.md"]);
  });

  test("needs file_path and content; the size limit applies", async () => {
    await putSkill(sb.user, "w");
    expect((await run({ action: "write_file", name: "w", content: "x" })).isError).toBe(true);
    expect((await run({ action: "write_file", name: "w", file_path: "a.md" })).isError).toBe(true);
    const big = await run({ action: "write_file", name: "w", file_path: "a.md", content: "x".repeat(MAX_SUPPORT_FILE_BYTES + 1) });
    expect(big.isError).toBe(true);
    expect(await tree(join(sb.user, "w"))).toEqual(["SKILL.md"]);
  });

  test("path traversal and odd paths are refused; nothing is written outside the skill", async () => {
    await putSkill(sb.user, "w");
    await putSkill(sb.user, "victim");
    for (const file_path of [
      "../victim/SKILL.md",
      "../../outside.md",
      "..\\..\\outside.md",
      "/abs/outside.md",
      "C:\\outside.md",
      "a/../../outside.md",
      "notes.md:stream",
      "a//b.md",
      "./a.md",
      "",
    ]) {
      const r = await run({ action: "write_file", name: "w", file_path, content: "PWNED" });
      expect(r.isError).toBe(true);
    }
    expect(await tree(sb.root)).toEqual(["home/skills/victim/SKILL.md", "home/skills/w/SKILL.md"]);
    expect(await read(join(sb.user, "victim", "SKILL.md"))).not.toContain("PWNED");
  });

  test("a link inside the skill that leads outside is not written through", async () => {
    await putSkill(sb.user, "w");
    const outside = join(sb.root, "elsewhere");
    await mkdir(outside);
    try {
      await symlink(outside, join(sb.user, "w", "escape"), "junction");
    } catch {
      return; // links cannot be created here; nothing to prove
    }
    const r = await run({ action: "write_file", name: "w", file_path: "escape/pwn.md", content: "PWNED" });
    expect(r.isError).toBe(true);
    expect(await readdir(outside)).toEqual([]);
  });
});

describe("skill_manage: input checks", () => {
  test("unknown action, missing fields and a non-object are errors", async () => {
    expect((await run({ action: "delete", name: "a" })).isError).toBe(true);
    expect((await run({ name: "a" })).isError).toBe(true);
    expect((await run({ action: "create" })).isError).toBe(true);
    expect((await run(null)).isError).toBe(true);
  });

  test("the schema lists every action, including delete and import_url", () => {
    const action = (manage.parameters as { properties: { action: { enum: string[] } } }).properties.action.enum;
    expect(action).toEqual(["create", "patch", "write_file", "delete", "import_url"]);
  });

  test("the user folder is created on demand", async () => {
    await mkdir(join(sb.root, "fresh"), { recursive: true });
    const { createSkills } = await import("../../src/skills");
    const s = createSkills({ projectRoot: join(sb.root, "fresh", "p"), userRoot: join(sb.root, "fresh", "home", "skills"), onWarning: () => {} });
    const tool = s.tools.find((t) => t.name === "skill_manage")!;
    const r = await tool.execute("i", { action: "create", name: "first", content: skillMd("first") });
    expect(r.isError).toBeUndefined();
    expect((await stat(join(sb.root, "fresh", "home", "skills", "first", "SKILL.md"))).isFile()).toBe(true);
  });
});

describe("replaceOnce", () => {
  test("exact single match, replacement text is literal", () => {
    expect(replaceOnce("a b c", "b", "$& X")).toEqual({ ok: true, updated: "a $& X c" });
  });
  test("overlapping matches count as several", () => {
    const r = replaceOnce("aaa", "aa", "b");
    expect(r.ok).toBe(false);
  });
});
