import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  acceptPendingSkill,
  createSkillManageTool,
  discoverSkills,
  listPendingSkills,
  pendingSkillsDir,
  rejectPendingSkill,
  stagedSkillManage,
} from "../../src/skills";
import type { Tool } from "../../src/core";
import { makeSkillSandbox, putSkill, skillMd, textOf, type SkillSandbox } from "./helpers";

let sb: SkillSandbox;
let staged: Tool;
beforeEach(async () => {
  sb = await makeSkillSandbox();
  staged = stagedSkillManage(sb.skills.tools.find((t) => t.name === "skill_manage")!)!;
});
afterEach(async () => {
  await sb.cleanup();
});

const run = (args: Record<string, unknown>) => staged.execute("1", args);
const view = (name: string) => sb.skills.tools.find((t) => t.name === "skill_view")!.execute("v", { name });
const names = async () => (await discoverSkills(sb.skills.roots, () => {})).map((s) => s.name);
const live = (name: string, rel = "SKILL.md") => readFile(join(sb.user, name, rel), "utf8");

describe("pending skills", () => {
  test("a new skill is not listed or loadable until accepted; a later patch edits the pending copy", async () => {
    const created = await run({ action: "create", name: "greet", content: skillMd("greet") });
    expect(textOf(created)).toContain("karsa skills accept greet");
    expect((await run({ action: "patch", name: "greet", old_text: "Steps.", new_text: "Say hi." })).isError).toBeUndefined();
    expect(await names()).toEqual([]);
    expect((await view("greet")).isError).toBe(true);
    expect(await listPendingSkills(sb.user)).toEqual([
      { name: "greet", kind: "new", path: join(pendingSkillsDir(sb.user), "greet"), files: ["SKILL.md"] },
    ]);
    await acceptPendingSkill(sb.user, "greet");
    expect(await names()).toEqual(["greet"]);
    expect(await live("greet")).toContain("Say hi.");
    expect(await listPendingSkills(sb.user)).toEqual([]);
  });

  test("changes to an existing skill leave it untouched; accept lays them over it, reject drops them", async () => {
    await putSkill(sb.user, "deploy", { files: { "keep.md": "kept" } });
    await run({ action: "patch", name: "deploy", old_text: "Steps.", new_text: "One." });
    await run({ action: "patch", name: "deploy", old_text: "One.", new_text: "Two." });
    await run({ action: "write_file", name: "deploy", file_path: "references/a.md", content: "note" });
    expect(await live("deploy")).toContain("Steps.");
    expect((await listPendingSkills(sb.user))[0]).toMatchObject({ kind: "change", files: ["SKILL.md", "references/a.md"] });
    await acceptPendingSkill(sb.user, "deploy");
    expect(await live("deploy")).toContain("Two.");
    expect(await live("deploy", "references/a.md")).toBe("note");
    expect(await live("deploy", "keep.md")).toBe("kept");

    await run({ action: "patch", name: "deploy", old_text: "Two.", new_text: "Three." });
    await rejectPendingSkill(sb.user, "deploy");
    expect(await live("deploy")).toContain("Two.");
    expect(await listPendingSkills(sb.user)).toEqual([]);
  });

  test("a deletion waits too", async () => {
    await putSkill(sb.user, "old");
    await run({ action: "delete", name: "old" });
    expect(await names()).toEqual(["old"]);
    expect((await run({ action: "patch", name: "old", old_text: "Steps.", new_text: "x" })).isError).toBe(true);
    expect((await listPendingSkills(sb.user))[0]).toMatchObject({ name: "old", kind: "delete" });
    await acceptPendingSkill(sb.user, "old");
    expect(await names()).toEqual([]);
  });

  test("an unknown or unsafe name is refused; a tool from elsewhere cannot be staged", async () => {
    await expect(acceptPendingSkill(sb.user, "nope")).rejects.toThrow(/nothing is pending/);
    await expect(rejectPendingSkill(sb.user, "../skills")).rejects.toThrow(/nothing is pending/);
    expect(stagedSkillManage({ ...staged })).toBeUndefined();
  });
});

test("import_url ends at its total deadline even when the server keeps the body open", async () => {
  const body = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new TextEncoder().encode("---\n")) });
  const tool = createSkillManageTool({
    roots: sb.skills.roots,
    userRoot: sb.user,
    onWarning: () => {},
    lookup: async () => ["8.8.8.8"],
    fetch: async () => new Response(body),
    importDeadlineMs: 30,
  });
  const result = await tool.execute("i", { action: "import_url", url: "https://example.com/SKILL.md" });
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain("longer than 0.03 s");
});
