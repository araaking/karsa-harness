// `karsa skills`: list, add, remove, inspect snapshots, or undo curator runs.

import { randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { projectSkillsDir, resolveHome, skillsBackupsDir, skillsDir } from "../../config";
import { stripTerminalControls } from "../../shared/terminal-text";
import {
  acceptPendingSkill,
  checkSkillText,
  createSkillManageTool,
  discoverSkills,
  isValidSkillName,
  listPendingSkills,
  MAX_SKILL_CONTENT_CHARS,
  parseFrontmatter,
  rejectPendingSkill,
  SKILL_FILE,
  type Skill,
} from "../../skills";
import { CliError, errorMessage, type CliDeps } from "../deps";
import { listSnapshots, restoreLatestSnapshot } from "../store/skill-snapshots";
import { resolveFolderTrust } from "../session/session-toolset";

export const SKILLS_HELP = `Usage: karsa skills [subcommand] [options]

Manages reusable skills in ~/.karsa/skills (and inspects trusted project .agents/skills).

Subcommands:
  snapshots              List pre-curator snapshots, newest first (default)
  undo [name]            Restore the newest (or named) snapshot
  list                   List installed user and trusted project skills
  add <path-or-url>      Install a skill from a local folder, SKILL.md file, or http(s) URL
  remove <name>          Remove a user skill from ~/.karsa/skills
  pending                List skill changes made by a background review, waiting for you
  accept <name>          Put a pending change into ~/.karsa/skills
  reject <name>          Throw a pending change away

Options for add:
      --force            Replace an existing user skill with the same name
  -h, --help             Show this help
`;

function copySkillDirSafe(srcDir: string, destDir: string, rootReal: string): void {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir)) {
    const src = join(srcDir, entry);
    const lst = lstatSync(src);
    if (lst.isSymbolicLink()) {
      const realTarget = realpathSync(src);
      const rel = relative(rootReal, realTarget);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        throw new CliError(`Refusing to copy symlink "${src}" pointing outside the skill folder.`);
      }
    }
    const st = statSync(src);
    const dest = join(destDir, entry);
    if (st.isDirectory()) copySkillDirSafe(src, dest, rootReal);
    else if (st.isFile()) cpSync(src, dest);
  }
}

/** Moves `staged` to `dest`, keeping what is there until the new folder is in place. */
function replaceDir(staged: string, dest: string): void {
  if (!existsSync(dest)) return renameSync(staged, dest);
  const aside = `${staged}.old`;
  renameSync(dest, aside);
  try {
    renameSync(staged, dest);
  } catch (e) {
    renameSync(aside, dest);
    throw e;
  }
  rmSync(aside, { recursive: true, force: true });
}

export async function listInstalledSkills(opts: {
  home: string;
  cwd: string;
  projectTrusted: boolean;
  platform?: string;
  onWarning?: (m: string) => void;
}): Promise<Skill[]> {
  const roots = [
    ...(opts.projectTrusted ? [{ dir: projectSkillsDir(opts.cwd), scope: "project" as const }] : []),
    { dir: skillsDir(opts.home), scope: "user" as const },
  ];
  return discoverSkills(roots, opts.onWarning ?? (() => {}), opts.platform ? { platform: opts.platform } : {});
}

export function formatSkillsList(skills: readonly Skill[], opts: { untrustedProjectSkills?: boolean } = {}): string {
  const lines: string[] = [];
  if (skills.length === 0) {
    lines.push("No skills found.");
    lines.push("Install one with: karsa skills add <folder|SKILL.md|https://...>");
  } else {
    for (const s of skills) {
      lines.push(`  ${s.name}  [${s.scope}]  ${s.description}`);
    }
  }
  if (opts.untrustedProjectSkills) {
    lines.push("warning: Project skills in .agents/skills are not loaded because this folder is not trusted.");
  }
  return lines.join("\n");
}

export async function installSkillSource(opts: {
  source: string;
  home: string;
  cwd: string;
  force?: boolean;
  signal?: AbortSignal;
}): Promise<{ name: string; dest: string }> {
  const userRoot = skillsDir(opts.home);
  const src = opts.source.trim();
  if (src === "") throw new CliError("Provide a local folder, SKILL.md file, or http(s) URL.", 2);

  if (/^https?:\/\//i.test(src)) {
    // Reuse skill_manage's guarded import_url implementation (SSRF checks, DNS rebinding guard, byte caps).
    const tool = createSkillManageTool({
      roots: [{ dir: userRoot, scope: "user" }],
      userRoot,
      onWarning: () => {},
    });
    const res = await tool.execute("cli-skill-add", { action: "import_url", url: src }, opts.signal ?? new AbortController().signal);
    const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("\n").trim();
    if (res.isError) throw new CliError(text || "Could not import skill from URL.");
    const details = res.details as { name?: unknown } | undefined;
    const name = typeof details?.name === "string" ? details.name : "imported";
    return { name, dest: join(userRoot, name) };
  }

  const abs = isAbsolute(src) ? src : resolve(opts.cwd, src);
  if (!existsSync(abs)) throw new CliError(`Skill source not found: ${abs}`);
  const info = statSync(abs);

  let skillFile: string;
  let isDir = false;
  if (info.isDirectory()) {
    isDir = true;
    skillFile = join(abs, SKILL_FILE);
    if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
      throw new CliError(`No ${SKILL_FILE} found in ${abs}.`);
    }
  } else if (info.isFile()) {
    skillFile = abs;
  } else {
    throw new CliError(`Skill source must be a folder or a ${SKILL_FILE} file: ${abs}`);
  }

  const text = readFileSync(skillFile, "utf8");
  if (text.length > MAX_SKILL_CONTENT_CHARS) {
    throw new CliError(`${skillFile} exceeds the ${MAX_SKILL_CONTENT_CHARS} character limit.`);
  }
  const fm = parseFrontmatter(text);
  const name = fm?.meta.name?.trim() || (isDir ? basename(abs) : "");
  if (!name) throw new CliError(`${skillFile} must start with frontmatter defining "name" and "description".`);
  const check = checkSkillText(text, name);
  if (!check.ok) throw new CliError(`${skillFile}: ${check.error}`);

  const dest = join(userRoot, name);
  if (existsSync(dest)) {
    const destReal = realpathSync(dest);
    const absReal = realpathSync(abs);
    const sameTarget = absReal === destReal || (!isDir && dirname(absReal) === destReal);
    if (sameTarget) {
      throw new CliError(`Skill "${name}" is already installed at ${dest}.`);
    }
    const below = relative(destReal, absReal);
    if (below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below)) {
      throw new CliError(`The source ${abs} is inside ${dest}, which it would replace. Copy it somewhere else first.`);
    }
    if (!opts.force) {
      throw new CliError(`Skill "${name}" already exists at ${dest}. Pass --force to replace it.`);
    }
  }
  mkdirSync(userRoot, { recursive: true });
  // Copied beside the target first: a copy that fails leaves the installed skill as it was.
  const staged = join(userRoot, `.${name}.new-${randomUUID().slice(0, 8)}`);
  try {
    if (isDir) {
      copySkillDirSafe(abs, staged, realpathSync(abs));
    } else {
      mkdirSync(staged);
      cpSync(skillFile, join(staged, SKILL_FILE));
    }
    replaceDir(staged, dest);
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
  return { name, dest };
}

export function removeUserSkill(home: string, name: string): string {
  if (!isValidSkillName(name)) {
    throw new CliError(`Invalid skill name "${name}".`, 2);
  }
  const dest = join(skillsDir(home), name);
  if (!existsSync(dest)) throw new CliError(`User skill "${name}" not found in ${skillsDir(home)}.`);
  rmSync(dest, { recursive: true, force: true });
  return dest;
}

export async function skillsCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(SKILLS_HELP);
    return 0;
  }
  const sub = positionals[0] ?? "snapshots";
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const backups = skillsBackupsDir(home);

  if (sub === "list") {
    if (positionals.length > 1) throw new CliError("Usage: karsa skills list", 2);
    const trust = resolveFolderTrust({ cwd: deps.cwd, home, deps, onWarning: () => {} });
    const hasProj = existsSync(projectSkillsDir(deps.cwd));
    const list = await listInstalledSkills({
      home,
      cwd: deps.cwd,
      projectTrusted: trust.trusted,
      ...(deps.platform ? { platform: deps.platform } : {}),
      onWarning: (m) => void deps.stderr.write(`warning: ${m}\n`),
    });
    deps.stdout.write(`${formatSkillsList(list, { untrustedProjectSkills: !trust.trusted && hasProj })}\n`);
    return 0;
  }

  if (sub === "add") {
    const source = positionals[1];
    if (!source || positionals.length !== 2) {
      throw new CliError("Usage: karsa skills add <folder|SKILL.md|url> [--force]", 2);
    }
    const installed = await installSkillSource({
      source,
      home,
      cwd: deps.cwd,
      force: values.force === true,
    });
    deps.stdout.write(`Installed skill "${installed.name}" to ${installed.dest}.\n`);
    return 0;
  }

  if (sub === "remove") {
    const name = positionals[1];
    if (!name || positionals.length !== 2) throw new CliError("Usage: karsa skills remove <name>", 2);
    const removed = removeUserSkill(home, name);
    deps.stdout.write(`Removed skill "${name}" (${removed}).\n`);
    return 0;
  }

  if (sub === "pending") {
    if (positionals.length > 1) throw new CliError("Usage: karsa skills pending", 2);
    const pending = await listPendingSkills(skillsDir(home));
    if (pending.length === 0) deps.stdout.write("No pending skill changes.\n");
    for (const p of pending) {
      const files = p.files.length > 0 ? ` (${stripTerminalControls(p.files.join(", "))})` : "";
      deps.stdout.write(`${p.name}  ${p.kind}${files}  ${p.path}\n`);
    }
    return 0;
  }

  if (sub === "accept" || sub === "reject") {
    const name = positionals[1];
    if (!name || positionals.length !== 2) throw new CliError(`Usage: karsa skills ${sub} <name>`, 2);
    try {
      if (sub === "accept") {
        const { kind } = await acceptPendingSkill(skillsDir(home), name);
        deps.stdout.write(kind === "delete" ? `Deleted skill "${name}".\n` : `Accepted skill "${name}".\n`);
      } else {
        await rejectPendingSkill(skillsDir(home), name);
        deps.stdout.write(`Rejected the pending change to skill "${name}".\n`);
      }
    } catch (e) {
      throw new CliError(errorMessage(e), 1);
    }
    return 0;
  }

  if (
    (sub !== "snapshots" && sub !== "undo") ||
    (sub === "snapshots" && positionals.length > 1) ||
    (sub === "undo" && positionals.length > 2)
  ) {
    throw new CliError("Usage: karsa skills [list|add <src>|remove <name>|pending|accept <name>|reject <name>|snapshots|undo [name]]", 2);
  }
  if (sub === "undo") {
    try {
      const restored = restoreLatestSnapshot(skillsDir(home), backups, {
        now: deps.now,
        ...(positionals[1] !== undefined ? { name: positionals[1] } : {}),
      });
      deps.stdout.write(
        `Restored skill snapshot ${restored.name} (${restored.skillCount} skills). The previous library was kept aside under ${backups}.\n`,
      );
    } catch (e) {
      throw new CliError(errorMessage(e), 1);
    }
    return 0;
  }
  const snapshots = listSnapshots(backups);
  if (snapshots.length === 0) {
    deps.stdout.write("No skill snapshots yet. (One is taken automatically before each curator review.)\n");
    return 0;
  }
  for (const s of snapshots) deps.stdout.write(`${s.name}  ${s.skillCount} skills\n`);
  return 0;
}
