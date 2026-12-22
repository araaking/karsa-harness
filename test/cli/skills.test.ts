import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const skillText = (name: string, description: string, body = "Do the thing.\n") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

async function putSkill(root: string, name: string, description: string, body?: string, files: Record<string, string> = {}) {
  await mkdir(join(root, name), { recursive: true });
  await Bun.write(join(root, name, "SKILL.md"), skillText(name, description, body));
  for (const [rel, content] of Object.entries(files)) await Bun.write(join(root, name, rel), content);
}

const userSkills = () => join(sb.home, "skills");
const projectSkills = () => join(sb.cwd, ".agents", "skills");

function firstUserText(h: ReturnType<typeof makeHarness>): string {
  const m = h.llm.requests[0]!.messages[0]!;
  return m.role === "user" ? m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n") : "";
}

describe("skills in the session", () => {
  test("the <skills> block is in the first user message only, with names and descriptions and no bodies", async () => {
    await putSkill(userSkills(), "deploy-site", "How to deploy the site", "SECRET BODY STEPS");
    await putSkill(projectSkills(), "write-tests", "Project test conventions");
    const h = makeHarness(sb, { turns: [textReply("a"), textReply("b")], stdin: scriptedStdin(["one", "two", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const first = firstUserText(h);
    expect(first).toContain("<skills>");
    expect(first).toContain("- deploy-site: How to deploy the site");
    expect(first).toContain("- write-tests: Project test conventions");
    expect(first).not.toContain("SECRET BODY STEPS");
    expect(first.indexOf("<environment>")).toBeLessThan(first.indexOf("<skills>"));
    // The second request carries the same history; the block is not added again.
    const second = JSON.stringify(h.llm.requests[1]!.messages);
    expect(second.match(/<skills>/g)).toHaveLength(1);
  });

  test("the system prompt has the one skills line, and the skill tools are offered", async () => {
    const h = makeHarness(sb, { turns: [textReply("a")] });
    await runCli(["run", "-p", "x"], h.deps);
    const req = h.llm.requests[0]!;
    expect(req.system).toContain("skill_view");
    expect(req.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "skill_view", "skills_list", "skill_manage", "subagent"]);
    // No skills on disk: no block.
    expect(firstUserText(h)).not.toContain("<skills>");
  });

  test("[skills] enabled = false: no block, no tools, no prompt line", async () => {
    await writeTestConfig(sb, { extra: "[skills]\nenabled = false\n" });
    await putSkill(userSkills(), "deploy-site", "How to deploy the site");
    const h = makeHarness(sb, { turns: [textReply("a")] });
    await runCli(["run", "-p", "x"], h.deps);
    const req = h.llm.requests[0]!;
    expect(req.system).not.toContain("skill");
    expect(req.tools.map((t) => t.name)).toEqual(["read", "write", "edit", "bash", "grep", "glob", "ls", "todo", "subagent"]);
    expect(firstUserText(h)).not.toContain("<skills>");
  });

  test("skill_view is allowed without asking, even unattended; progressive disclosure returns the body and a file", async () => {
    await putSkill(userSkills(), "deploy-site", "How to deploy", "STEP ONE: build\n", { "references/hosts.md": "HOST LIST" });
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "v1", name: "skill_view", args: { name: "deploy-site" } }]),
        toolCallTurn([{ id: "v2", name: "skill_view", args: { name: "deploy-site", file_path: "references/hosts.md" } }]),
        textReply("done"),
      ],
    });
    expect(await runCli(["run", "-p", "deploy"], h.deps)).toBe(0);
    const msgs = JSON.stringify(h.llm.requests[2]!.messages);
    expect(msgs).toContain("STEP ONE: build");
    expect(msgs).toContain("references/hosts.md");
    expect(msgs).toContain("HOST LIST");
    expect(msgs).not.toContain("Permission denied");
  });

  test("skill_manage asks like a normal tool: denied unattended, allowed with --allow, and it only writes the user folder", async () => {
    const create = { id: "m1", name: "skill_manage", args: { action: "create", name: "new-one", content: skillText("new-one", "Brand new") } };
    const denied = makeHarness(sb, { turns: [toolCallTurn([create]), textReply("ok")] });
    await runCli(["run", "-p", "save a skill"], denied.deps);
    expect(JSON.stringify(denied.llm.requests[1]!.messages)).toContain("Permission denied");
    expect(await Bun.file(join(userSkills(), "new-one", "SKILL.md")).exists()).toBe(false);

    const allowed = makeHarness(sb, { turns: [toolCallTurn([create]), textReply("ok")] });
    await runCli(["run", "-p", "save a skill", "--allow", "skill_manage"], allowed.deps);
    expect(await Bun.file(join(userSkills(), "new-one", "SKILL.md")).exists()).toBe(true);
    expect(await Bun.file(join(projectSkills(), "new-one", "SKILL.md")).exists()).toBe(false);
  });

  test("in chat the permission question offers 'always allow this tool', and always saves a tool rule", async () => {
    const create = { id: "m1", name: "skill_manage", args: { action: "create", name: "asked", content: skillText("asked", "Asked first") } };
    const h = makeHarness(sb, { turns: [toolCallTurn([create]), textReply("ok")], stdin: scriptedStdin(["save it", "a", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Permission needed (skill_manage): Skill create: asked");
    expect(h.out.text()).toContain("Always allow the tool `skill_manage` in this project");
    expect(await Bun.file(join(userSkills(), "asked", "SKILL.md")).exists()).toBe(true);
    const { permissionsPath } = await import("../../src/config");
    const saved = JSON.parse(await Bun.file(permissionsPath(sb.home, sb.cwd)).text()) as { rules: unknown[] };
    expect(saved.rules).toEqual([{ kind: "tool", tool: "skill_manage" }]);
  });

  test("patching a project skill is refused with a clear message", async () => {
    await putSkill(projectSkills(), "proj-skill", "Project skill", "keep me\n");
    const patch = { id: "p1", name: "skill_manage", args: { action: "patch", name: "proj-skill", old_text: "keep me", new_text: "changed" } };
    const h = makeHarness(sb, { turns: [toolCallTurn([patch]), textReply("ok")] });
    await runCli(["run", "-p", "x", "--allow", "skill_manage"], h.deps);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("never writes into the project");
    expect(await Bun.file(join(projectSkills(), "proj-skill", "SKILL.md")).text()).toContain("keep me");
  });

  test("an invalid skill is a warning on stderr (once), and the run goes on", async () => {
    await mkdir(join(userSkills(), "broken"), { recursive: true });
    await Bun.write(join(userSkills(), "broken", "SKILL.md"), "no frontmatter");
    await putSkill(userSkills(), "fine", "Fine skill");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "v", name: "skill_view", args: { name: "broken" } }]), textReply("ok")],
    });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text().match(/Skipped skill "broken"/g)).toHaveLength(1);
    expect(firstUserText(h)).toContain("- fine: Fine skill");
    expect(firstUserText(h)).not.toContain("broken");
  });

  test("symlinked project skill escaping .agents/skills is rejected", async () => {
    const { symlink } = await import("node:fs/promises");
    const outside = join(sb.root, "outside-skill");
    await mkdir(outside, { recursive: true });
    await Bun.write(join(outside, "SKILL.md"), skillText("escape", "Escaped skill"));
    await mkdir(projectSkills(), { recursive: true });
    await symlink(outside, join(projectSkills(), "escape"), "junction");

    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text()).toContain("Skipped skill");
    expect(firstUserText(h)).not.toContain("Escaped skill");
  });
});

describe("karsa skills add --force (BUG-68)", () => {
  async function add(...args: string[]) {
    const h = makeHarness(sb);
    const code = await runCli(["skills", "add", ...args], h.deps);
    return { code, out: h.out.text(), err: h.err.text() };
  }
  const installed = (file: string) => Bun.file(join(userSkills(), "mine", file));

  test.skipIf(process.platform === "win32")("a copy that fails leaves the old skill whole and no temp folder", async () => {
    await putSkill(userSkills(), "mine", "Old one", "OLD BODY\n", { "notes.md": "old notes" });
    await putSkill(sb.root, "mine", "New one", "NEW BODY\n");
    await Bun.write(join(sb.root, "outside.txt"), "not part of the skill");
    await symlink(join(sb.root, "outside.txt"), join(sb.root, "mine", "leak"));
    const run = await add(join(sb.root, "mine"), "--force");
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("Refusing to copy symlink");
    expect(await installed("SKILL.md").text()).toContain("OLD BODY");
    expect(await installed("notes.md").text()).toBe("old notes");
    expect(await readdir(userSkills())).toEqual(["mine"]);
  });

  test("a copy that works replaces the whole folder and leaves nothing else behind", async () => {
    await putSkill(userSkills(), "mine", "Old one", "OLD BODY\n", { "notes.md": "old notes" });
    await putSkill(sb.root, "mine", "New one", "NEW BODY\n");
    expect((await add(join(sb.root, "mine"), "--force")).code).toBe(0);
    expect(await installed("SKILL.md").text()).toContain("NEW BODY");
    expect(await installed("notes.md").exists()).toBe(false);
    expect(await readdir(userSkills())).toEqual(["mine"]);
  });

  test("a source inside the installed skill is refused", async () => {
    await putSkill(userSkills(), "mine", "Old one", "OLD BODY\n");
    await putSkill(join(userSkills(), "mine", "draft"), "mine", "Draft", "DRAFT BODY\n");
    const run = await add(join(userSkills(), "mine", "draft", "mine"), "--force");
    expect(run.code).not.toBe(0);
    expect(run.err).toContain("inside");
    expect(await installed("SKILL.md").text()).toContain("OLD BODY");
    expect(await installed("draft/mine/SKILL.md").exists()).toBe(true);
  });
});
