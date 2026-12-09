import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSkills, type Skills } from "../../src/skills";

export interface SkillSandbox {
  root: string;
  /** `<project>/.agents/skills` */
  project: string;
  /** `<home>/skills` */
  user: string;
  warnings: string[];
  skills: Skills;
  cleanup(): Promise<void>;
}

export async function makeSkillSandbox(): Promise<SkillSandbox> {
  const root = await mkdtemp(join(tmpdir(), "karsa-skills-"));
  const project = join(root, "project", ".agents", "skills");
  const user = join(root, "home", "skills");
  await mkdir(project, { recursive: true });
  await mkdir(user, { recursive: true });
  const warnings: string[] = [];
  const skills = createSkills({ projectRoot: project, userRoot: user, onWarning: (m) => warnings.push(m) });
  return { root, project, user, warnings, skills, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export function skillMd(name: string, description = `About ${name}`, body = "Steps.\n"): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

/** Writes `<root>/<name>/SKILL.md` (and any extra files, relative to the skill folder). */
export async function putSkill(
  root: string,
  name: string,
  opts: { text?: string; description?: string; body?: string; files?: Record<string, string> } = {},
): Promise<string> {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), opts.text ?? skillMd(name, opts.description, opts.body), "utf8");
  for (const [rel, content] of Object.entries(opts.files ?? {})) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content, "utf8");
  }
  return dir;
}

export function textOf(result: { content: { type: string; text?: string }[] }): string {
  return result.content.map((c) => c.text ?? "").join("\n");
}
