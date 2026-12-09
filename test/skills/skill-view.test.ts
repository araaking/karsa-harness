import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Tool } from "../../src/core";
import { makeSkillSandbox, putSkill, skillMd, textOf, type SkillSandbox } from "./helpers";

let sb: SkillSandbox;
let view: Tool;
beforeEach(async () => {
  sb = await makeSkillSandbox();
  view = sb.skills.tools.find((t) => t.name === "skill_view")!;
});
afterEach(() => sb.cleanup());

const run = (params: unknown) => view.execute("id", params);

describe("skill_view", () => {
  test("describe gives the action and the resource", () => {
    expect(view.describe!({ name: "a" })).toEqual({ action: "skill_view", resource: "a", summary: "View skill a" });
    expect(view.describe!({ name: "a", file_path: "references/x.md" })).toMatchObject({
      action: "skill_view",
      resource: "a/references/x.md",
    });
    expect(() => view.describe!(null)).not.toThrow();
    expect(view.readOnly).toBe(true);
  });

  test("without file_path: the whole SKILL.md and the list of the other files", async () => {
    await putSkill(sb.user, "deploy", {
      body: "Step 1.\nStep 2.\n",
      files: { "references/api.md": "api", "scripts/run.sh": "echo", "templates/a/b.txt": "t" },
    });
    const r = await run({ name: "deploy" });
    expect(r.isError).toBeUndefined();
    const text = textOf(r);
    expect(text).toContain("name: deploy");
    expect(text).toContain("Step 2.");
    expect(text).toContain("references/api.md\nscripts/run.sh\ntemplates/a/b.txt");
    expect(text).not.toContain("SKILL.md\n"); // SKILL.md itself is not listed
  });

  test("a skill without other files has no file list", async () => {
    await putSkill(sb.user, "solo");
    expect(textOf(await run({ name: "solo" }))).not.toContain("Other files");
  });

  test("the project skill is the one returned when both roots have the name", async () => {
    await putSkill(sb.user, "dup", { body: "USER BODY" });
    await putSkill(sb.project, "dup", { body: "PROJECT BODY" });
    expect(textOf(await run({ name: "dup" }))).toContain("PROJECT BODY");
  });

  test("with file_path: that file; a missing file is an error that says how to list files", async () => {
    await putSkill(sb.user, "s", { files: { "references/a.md": "hello ref" } });
    expect(textOf(await run({ name: "s", file_path: "references/a.md" }))).toBe("hello ref");
    const missing = await run({ name: "s", file_path: "references/none.md" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("skill_view");
  });

  test("an unknown skill lists what exists", async () => {
    await putSkill(sb.user, "known-one");
    const r = await run({ name: "nope" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("known-one");
    const none = await makeSkillSandbox();
    try {
      const tool = none.skills.tools[0]!;
      expect(textOf(await tool.execute("i", { name: "nope" }))).toContain("no skills");
    } finally {
      await none.cleanup();
    }
  });

  test("a bad name and bad parameters are errors, not exceptions", async () => {
    expect((await run({ name: "../x" })).isError).toBe(true);
    expect((await run({ name: "UP" })).isError).toBe(true);
    expect((await run({})).isError).toBe(true);
    expect((await run("text")).isError).toBe(true);
    expect((await run({ name: "a", file_path: 3 })).isError).toBe(true);
  });

  test("a supporting file over the cap is cut with a clear marker (lines)", async () => {
    const lines = Array.from({ length: 2500 }, (_, i) => `line ${i + 1}`).join("\n");
    await putSkill(sb.user, "big", { files: { "references/long.md": lines } });
    const text = textOf(await run({ name: "big", file_path: "references/long.md" }));
    expect(text).toContain("line 2000");
    expect(text).not.toContain("line 2001");
    expect(text).toContain("[truncated: showing the first 2000 of 2500 lines");
  });

  test("a supporting file over the cap is cut with a clear marker (bytes)", async () => {
    const big = "x".repeat(200) + "\n";
    await putSkill(sb.user, "wide", { files: { "references/wide.md": big.repeat(400) } }); // 80 KB
    const text = textOf(await run({ name: "wide", file_path: "references/wide.md" }));
    expect(Buffer.byteLength(text)).toBeLessThan(52 * 1024);
    expect(text).toContain("[truncated:");
    expect(text).toContain("50 KB");
  });

  test("a file far larger than the read limit is cut and still marked", async () => {
    await putSkill(sb.user, "huge", { files: { "references/h.md": "y\n".repeat(400_000) } }); // 800 KB
    const text = textOf(await run({ name: "huge", file_path: "references/h.md" }));
    expect(text).toContain("[truncated:");
  });

  test("binary files are refused", async () => {
    await putSkill(sb.user, "bin");
    await writeFile(join(sb.user, "bin", "blob.dat"), Buffer.from([1, 2, 0, 3]));
    const r = await run({ name: "bin", file_path: "blob.dat" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("binary");
  });

  test("the list of files is capped", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 230; i++) files[`references/f${String(i).padStart(3, "0")}.md`] = "x";
    await putSkill(sb.user, "many", { files });
    const text = textOf(await run({ name: "many" }));
    expect(text).toContain("references/f199.md");
    expect(text).not.toContain("references/f200.md");
    expect(text).toContain("and 30 more");
  });
});

describe("skill_view: path traversal", () => {
  beforeEach(async () => {
    await putSkill(sb.user, "s", { files: { "references/ok.md": "fine" } });
    await writeFile(join(sb.root, "secret.txt"), "TOP SECRET");
    await writeFile(join(sb.user, "other-note.md"), "sibling");
    await putSkill(sb.user, "other", { files: { "private.md": "OTHER SKILL" } });
  });

  test.each([
    ["parent", "../secret.txt"],
    ["deep parent", "references/../../secret.txt"],
    ["sibling skill", "../other/private.md"],
    ["backslash parent", "..\\..\\secret.txt"],
    ["absolute posix", "/etc/passwd"],
    ["absolute windows", "C:\\Windows\\win.ini"],
    ["drive relative", "C:secret.txt"],
    ["stream marker", "references/ok.md:hidden"],
    ["dot segment", "./references/ok.md"],
    ["empty segment", "references//ok.md"],
    ["NUL", "references/ok.md\0.txt"],
  ])("%s is refused", async (_label, file_path) => {
    const r = await run({ name: "s", file_path });
    expect(r.isError).toBe(true);
    expect(textOf(r)).not.toContain("TOP SECRET");
    expect(textOf(r)).not.toContain("OTHER SKILL");
  });

  test("a link inside the skill that leads outside is refused", async () => {
    try {
      await symlink(sb.root, join(sb.user, "s", "escape"), "junction");
    } catch {
      return; // links cannot be created here; nothing to prove
    }
    const r = await run({ name: "s", file_path: "escape/secret.txt" });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("outside");
    expect(textOf(r)).not.toContain("TOP SECRET");
  });

  test("a normal nested path still works", async () => {
    await mkdir(join(sb.user, "s", "a", "b"), { recursive: true });
    await writeFile(join(sb.user, "s", "a", "b", "c.md"), "deep");
    expect(textOf(await run({ name: "s", file_path: "a/b/c.md" }))).toBe("deep");
    expect(textOf(await run({ name: "s", file_path: "a\\b\\c.md" }))).toBe("deep");
  });

  test("an invalid skill is not offered", async () => {
    await putSkill(sb.user, "broken", { text: skillMd("other-name") });
    expect((await run({ name: "broken" })).isError).toBe(true);
  });
});
