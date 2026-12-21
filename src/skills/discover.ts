// Finding skills on disk. A skill is a folder `<root>/<name>/SKILL.md`.

import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { errnoCode, errorMessage } from "../shared/errors";
import { parseFrontmatter } from "../shared/frontmatter";

export const SKILL_FILE = "SKILL.md";
export const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_DESCRIPTION_CHARS = 1024;
/** A SKILL.md larger than this is not read (it would flood the model anyway). */
export const MAX_SKILL_FILE_BYTES = 1024 * 1024;

export type SkillScope = "project" | "user";

export interface SkillRoot {
  dir: string;
  scope: SkillScope;
}

export interface Skill {
  name: string;
  description: string;
  /** Folder of the skill. */
  dir: string;
  /** Path of its SKILL.md. */
  file: string;
  scope: SkillScope;
  /** Frontmatter `platforms:` condition (absent = every platform). */
  platforms?: string[];
  /** Frontmatter `tools:` condition: tools that must exist for the skill to apply. */
  tools?: string[];
}

export interface DiscoverOptions {
  /** Current platform id (`process.platform` by default). */
  platform?: string;
  /** Tools available in this session; a skill with `tools:` applies only if all are present. */
  availableTools?: ReadonlySet<string>;
}

const PLATFORM_ALIASES: Record<string, string[]> = {
  win32: ["win32", "windows", "win"],
  darwin: ["darwin", "macos", "osx", "mac"],
  linux: ["linux"],
};

/**
 * True when the skill's `platforms:`/`tools:` conditions (if any) hold for this session.
 * Fail-closed: a condition that is PRESENT but empty, or that cannot be checked (no tool set
 * known), does not hold — a skill must never apply everywhere just because its condition
 * failed to parse or was never evaluated.
 */
export function skillApplies(skill: Pick<Skill, "platforms" | "tools">, opts: DiscoverOptions = {}): boolean {
  if (skill.platforms !== undefined) {
    if (skill.platforms.length === 0) return false;
    const platform = opts.platform ?? process.platform;
    const accepted = PLATFORM_ALIASES[platform] ?? [platform];
    if (!skill.platforms.some((p) => accepted.includes(p.toLowerCase()))) return false;
  }
  if (skill.tools !== undefined) {
    if (skill.tools.length === 0) return false;
    if (opts.availableTools === undefined) return false;
    if (!skill.tools.every((t) => opts.availableTools!.has(t))) return false;
  }
  return true;
}

function listValue(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  // Items may be quoted (`platforms: ["windows", 'linux']`): unquote each one, or it would
  // never match a platform/tool name and the skill would silently apply nowhere.
  const items = inner
    .split(",")
    .map((s) => {
      const t = s.trim();
      return t.length >= 2 && (t.startsWith('"') || t.startsWith("'")) && t.endsWith(t[0]!) ? t.slice(1, -1) : t;
    })
    .filter((s) => s !== "");
  return items;
}

export function isValidSkillName(name: string): boolean {
  return NAME_PATTERN.test(name);
}

export type SkillCheck = { ok: true; name: string; description: string } | { ok: false; error: string };

/** Checks the text of a SKILL.md: frontmatter, `name` equal to `expectedName`, `description`. */
export function checkSkillText(text: string, expectedName: string): SkillCheck {
  const fm = parseFrontmatter(text);
  if (!fm) return { ok: false, error: "SKILL.md must start with a frontmatter block (--- ... ---)." };
  const name = fm.meta.name;
  const description = fm.meta.description;
  if (name === undefined || name === "") return { ok: false, error: 'the frontmatter needs a "name".' };
  if (!isValidSkillName(name)) {
    return {
      ok: false,
      error: `the name "${name}" is not valid (lowercase letters, digits and hyphens, at most 64, starting with a letter or digit).`,
    };
  }
  if (name !== expectedName) return { ok: false, error: `the name "${name}" must equal the folder name "${expectedName}".` };
  if (description === undefined || description.trim() === "") {
    return { ok: false, error: 'the frontmatter needs a "description".' };
  }
  if (description.length > MAX_DESCRIPTION_CHARS) {
    return { ok: false, error: `the description is ${description.length} characters; the limit is ${MAX_DESCRIPTION_CHARS}.` };
  }
  return { ok: true, name, description: description.trim() };
}

export type LoadResult = { kind: "skill"; skill: Skill } | { kind: "invalid"; error: string } | { kind: "absent" };

/** Loads `<root.dir>/<name>/SKILL.md`. `absent` when there is no such file; `invalid` when it breaks the rules. */
export async function loadSkill(root: SkillRoot, name: string): Promise<LoadResult> {
  if (!isValidSkillName(name)) return { kind: "absent" };
  const dir = join(root.dir, name);
  const file = join(dir, SKILL_FILE);
  let text: string;
  try {
    const s = await stat(file);
    if (!s.isFile()) return { kind: "absent" };
    if (root.scope === "project") {
      // Never let a symlinked project skill read files outside `.agents/skills` into the prompt.
      const realRoot = await realpath(root.dir);
      const realFile = await realpath(file);
      const rel = relative(realRoot, realFile);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        return { kind: "invalid", error: `${file} resolves outside the project skills folder.` };
      }
    }
    if (s.size > MAX_SKILL_FILE_BYTES) {
      return { kind: "invalid", error: `${file} is larger than ${MAX_SKILL_FILE_BYTES} bytes.` };
    }
    text = await readFile(file, "utf8");
  } catch (e) {
    if (errnoCode(e) === "ENOENT" || errnoCode(e) === "ENOTDIR") return { kind: "absent" };
    return { kind: "invalid", error: `cannot read ${file}: ${errorMessage(e)}` };
  }
  const check = checkSkillText(text, name);
  if (!check.ok) return { kind: "invalid", error: `${file}: ${check.error}` };
  const fm = parseFrontmatter(text);
  const platforms = fm ? listValue(fm.meta.platforms) : undefined;
  const tools = fm ? listValue(fm.meta.tools) : undefined;
  return {
    kind: "skill",
    skill: {
      name,
      description: check.description,
      dir,
      file,
      scope: root.scope,
      ...(platforms ? { platforms } : {}),
      ...(tools ? { tools } : {}),
    },
  };
}

async function folderNames(dir: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const name of entries) {
    try {
      if ((await stat(join(dir, name))).isDirectory()) out.push(name);
    } catch {
      // a broken link or a folder we cannot see: not a skill
    }
  }
  return out.sort();
}

/**
 * Every valid skill under the roots, sorted by name. `roots` is in precedence order: a name that
 * is already taken by an earlier root is skipped. A skill that breaks the rules is skipped with
 * a warning; nothing here throws.
 */
export async function discoverSkills(
  roots: readonly SkillRoot[],
  onWarning: (message: string) => void,
  opts: DiscoverOptions = {},
): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  for (const root of roots) {
    for (const folder of await folderNames(root.dir)) {
      if (found.has(folder)) continue;
      if (!isValidSkillName(folder)) {
        // Only complain about folders that look like skills.
        try {
          if ((await stat(join(root.dir, folder, SKILL_FILE))).isFile()) {
            onWarning(`Skipped skill folder "${folder}" in ${root.dir}: the folder name is not a valid skill name.`);
          }
        } catch {
          // not a skill folder at all
        }
        continue;
      }
      const loaded = await loadSkill(root, folder);
      // A skill whose conditions do not hold here is simply absent (it does not shadow a
      // lower-precedence skill of the same name either).
      if (loaded.kind === "skill" && skillApplies(loaded.skill, opts)) found.set(folder, loaded.skill);
      else if (loaded.kind === "invalid") onWarning(`Skipped skill "${folder}": ${loaded.error}`);
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** The skill the model would get for `name`: the first root with a valid one. Invalid ones warn and are skipped. */
export async function findSkill(
  roots: readonly SkillRoot[],
  name: string,
  onWarning: (message: string) => void,
  opts: DiscoverOptions = {},
): Promise<Skill | undefined> {
  for (const root of roots) {
    const loaded = await loadSkill(root, name);
    if (loaded.kind === "skill" && skillApplies(loaded.skill, opts)) return loaded.skill;
    if (loaded.kind === "invalid") onWarning(`Skipped skill "${name}": ${loaded.error}`);
  }
  return undefined;
}
