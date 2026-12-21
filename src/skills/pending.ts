// Skill changes made by an unattended review, waiting for the user. They live beside the skills
// folder, where discovery never looks: `<name>/` holds only the files that change (laid over the
// skill when accepted), and `<name>.delete` stands for a deletion (names cannot contain a dot).

import { lstat, mkdir, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWriteFile } from "../shared/atomic-file";
import { checkSkillText, isValidSkillName, SKILL_FILE } from "./discover";
import { isSymlink, resolveInSkill } from "./files";

export function pendingSkillsDir(userRoot: string): string {
  return join(dirname(userRoot), "skills-pending");
}

export interface PendingSkill {
  name: string;
  kind: "new" | "change" | "delete";
  /** The pending folder, or the deletion marker. */
  path: string;
  /** Paths inside the skill that accepting would write. */
  files: string[];
}

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

export function deletionMarker(pendingRoot: string, name: string): string {
  return join(pendingRoot, `${name}.delete`);
}

export async function markPendingDeletion(pendingRoot: string, name: string): Promise<string> {
  await rm(join(pendingRoot, name), { recursive: true, force: true });
  await mkdir(pendingRoot, { recursive: true });
  const marker = deletionMarker(pendingRoot, name);
  await writeFile(marker, "");
  return marker;
}

async function regularFiles(dir: string, prefix = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...(await regularFiles(join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

async function pendingSkill(userRoot: string, name: string): Promise<PendingSkill | undefined> {
  if (!isValidSkillName(name)) return undefined;
  const root = pendingSkillsDir(userRoot);
  const marker = deletionMarker(root, name);
  if (await exists(marker)) return { name, kind: "delete", path: marker, files: [] };
  const path = join(root, name);
  if (!(await lstat(path).then((s) => s.isDirectory(), () => false))) return undefined;
  const files = await regularFiles(path);
  if (files.length === 0) return undefined;
  const live = await exists(join(userRoot, name, SKILL_FILE));
  return { name, kind: live ? "change" : "new", path, files };
}

export async function listPendingSkills(userRoot: string): Promise<PendingSkill[]> {
  const entries = await readdir(pendingSkillsDir(userRoot)).catch(() => []);
  const names = [...new Set(entries.map((e) => e.replace(/\.delete$/, "")))].sort();
  const found = await Promise.all(names.map((name) => pendingSkill(userRoot, name)));
  return found.filter((p) => p !== undefined);
}

async function required(userRoot: string, name: string): Promise<PendingSkill> {
  const found = await pendingSkill(userRoot, name);
  if (!found) throw new Error(`nothing is pending for a skill named "${name}" (see \`karsa skills pending\`)`);
  return found;
}

export async function acceptPendingSkill(userRoot: string, name: string): Promise<PendingSkill> {
  const pending = await required(userRoot, name);
  const live = join(userRoot, name);
  if (pending.kind === "delete") {
    // A linked skill folder: remove the link, never what it points at.
    if (await isSymlink(live)) await unlink(live);
    else await rm(live, { recursive: true, force: true });
    await unlink(pending.path);
    return pending;
  }
  if (pending.files.includes(SKILL_FILE)) {
    const check = checkSkillText(await readFile(join(pending.path, SKILL_FILE), "utf8"), name);
    if (!check.ok) throw new Error(`the pending SKILL.md is not valid: ${check.error}`);
  } else if (pending.kind === "new") {
    throw new Error(`the skill "${name}" it changes no longer exists; reject it`);
  }
  await mkdir(live, { recursive: true });
  const writes: { from: string; to: string }[] = [];
  for (const file of pending.files) {
    const target = await resolveInSkill(live, file);
    if (!target.ok) throw new Error(target.error);
    if (await isSymlink(target.abs)) throw new Error(`"${file}" is a symbolic link; Karsa will not write through it`);
    writes.push({ from: join(pending.path, file), to: target.abs });
  }
  for (const { from, to } of writes) {
    await mkdir(dirname(to), { recursive: true });
    await atomicWriteFile(to, await readFile(from));
  }
  await rm(pending.path, { recursive: true, force: true });
  return pending;
}

export async function rejectPendingSkill(userRoot: string, name: string): Promise<PendingSkill> {
  const pending = await required(userRoot, name);
  await rm(pending.path, { recursive: true, force: true });
  return pending;
}
