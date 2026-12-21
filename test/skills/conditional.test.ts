import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createSkills, discoverSkills, type SkillRoot } from "../../src/skills";
import { makeSkillSandbox, putSkill, skillMd, textOf, type SkillSandbox } from "./helpers";

let sb: SkillSandbox;
beforeEach(async () => {
  sb = await makeSkillSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const roots = (): SkillRoot[] => [
  { dir: sb.project, scope: "project" },
  { dir: sb.user, scope: "user" },
];

function withCondition(platform: string, tools: string[] = []) {
  return createSkills({
    projectRoot: sb.project,
    userRoot: sb.user,
    onWarning: () => {},
    platform,
    availableTools: new Set(tools),
  });
}

describe("conditional skills (platforms: / tools:)", () => {
  test("a platform condition filters discovery; aliases count", async () => {
    await putSkill(sb.user, "win-only", {
      text: "---\nname: win-only\ndescription: Windows only\nplatforms: [windows]\n---\nSteps.\n",
    });
    await putSkill(sb.user, "everywhere");
    const onLinux = await discoverSkills(roots(), () => {}, { platform: "linux" });
    expect(onLinux.map((s) => s.name)).toEqual(["everywhere"]);
    const onWindows = await discoverSkills(roots(), () => {}, { platform: "win32" });
    expect(onWindows.map((s) => s.name)).toEqual(["everywhere", "win-only"]);
    expect(onWindows[1]!.platforms).toEqual(["windows"]);
  });

  test("a tools condition needs every named tool present", async () => {
    await putSkill(sb.user, "needs-bash", {
      text: "---\nname: needs-bash\ndescription: Needs bash\ntools: [bash, read]\n---\nSteps.\n",
    });
    const without = await discoverSkills(roots(), () => {}, { availableTools: new Set(["read"]) });
    expect(without.map((s) => s.name)).toEqual([]);
    const withAll = await discoverSkills(roots(), () => {}, { availableTools: new Set(["read", "bash"]) });
    expect(withAll.map((s) => s.name)).toEqual(["needs-bash"]);
  });

  test("an inapplicable project skill does not shadow the user skill of the same name", async () => {
    await putSkill(sb.project, "dual", {
      text: "---\nname: dual\ndescription: Project (mac only)\nplatforms: [macos]\n---\nP\n",
    });
    await putSkill(sb.user, "dual", { description: "User (all)" });
    const found = await discoverSkills(roots(), () => {}, { platform: "linux" });
    expect(found).toHaveLength(1);
    expect(found[0]!.description).toBe("User (all)");
  });

  test("skills_list shows only the skills that apply here", async () => {
    await putSkill(sb.user, "alpha");
    await putSkill(sb.user, "win-only", {
      text: "---\nname: win-only\ndescription: Windows only\nplatforms: [win32]\n---\nSteps.\n",
    });
    const list = withCondition("linux").tools.find((t) => t.name === "skills_list")!;
    const res = await list.execute("c1", {});
    expect(textOf(res)).toContain("alpha: About alpha");
    expect(textOf(res)).not.toContain("win-only");
  });
});

describe("skill_manage delete", () => {
  const manage = () => sb.skills.tools.find((t) => t.name === "skill_manage")!;

  test("deletes a user skill folder", async () => {
    const dir = await putSkill(sb.user, "mine");
    const res = await manage().execute("c1", { action: "delete", name: "mine" });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('Deleted skill "mine"');
    await expect(stat(dir)).rejects.toThrow();
  });

  test("refuses to delete a project skill, and errors on a missing one", async () => {
    await putSkill(sb.project, "proj");
    const refused = await manage().execute("c1", { action: "delete", name: "proj" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("never deletes project skills");
    const missing = await manage().execute("c2", { action: "delete", name: "ghost" });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("not found");
  });
});

describe("skill_manage import_url", () => {
  let server: Server;
  let base = "";

  beforeEach(async () => {
    server = createServer((req, res) => {
      if (req.url === "/skill.md") {
        res.writeHead(200, { "content-type": "text/markdown" });
        res.end(skillMd("imported-skill", "From the web"));
      } else if (req.url === "/go") {
        res.writeHead(302, { location: "/skill.md" });
        res.end();
      } else if (req.url === "/not-a-skill") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("just some text");
      } else {
        res.writeHead(404);
        res.end("nope");
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (typeof addr !== "object" || addr === null) throw new Error("no port");
    base = `http://127.0.0.1:${addr.port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // These tests talk to a local server on 127.0.0.1, which import_url refuses by default (BUG-05);
  // the test-only switch lets them through, the refusal itself is tested in skill-manage-safety.test.ts.
  const manage = () =>
    createSkills({ projectRoot: sb.project, userRoot: sb.user, onWarning: () => {}, allowPrivateHosts: true }).tools.find(
      (t) => t.name === "skill_manage",
    )!;

  test("imports a SKILL.md from a URL under its frontmatter name", async () => {
    const res = await manage().execute("c1", { action: "import_url", name: "", url: `${base}/skill.md` });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('Imported skill "imported-skill"');
    const found = await discoverSkills(roots(), () => {});
    expect(found.map((s) => s.name)).toEqual(["imported-skill"]);
    expect(join(sb.user, "imported-skill", "SKILL.md")).toBeDefined();
  });

  test("a real HTTP redirect is followed hop by hop", async () => {
    const res = await manage().execute("c1", { action: "import_url", name: "", url: `${base}/go` });
    expect(res.isError).toBeUndefined();
    expect(textOf(res)).toContain('Imported skill "imported-skill"');
  });

  test("a mismatched given name, a non-skill body, and a 404 import nothing", async () => {
    const mismatch = await manage().execute("c1", { action: "import_url", name: "other-name", url: `${base}/skill.md` });
    expect(mismatch.isError).toBe(true);
    expect(textOf(mismatch)).toContain("not \"other-name\"");
    const notSkill = await manage().execute("c2", { action: "import_url", name: "", url: `${base}/not-a-skill` });
    expect(notSkill.isError).toBe(true);
    expect(textOf(notSkill)).toContain("not a SKILL.md");
    const missing = await manage().execute("c3", { action: "import_url", name: "", url: `${base}/nope` });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toContain("404");
    expect(await discoverSkills(roots(), () => {})).toEqual([]);
  });
});
