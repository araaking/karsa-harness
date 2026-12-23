// Protected targets: places where a write is code execution in disguise. A `.git` folder holds hooks
// and the repo config (`core.fsmonitor`, `diff.external`, aliases … run programs the next time a
// built-in `git status` / `git diff` is allowed), and Karsa's own data folder holds its permission
// rules. They behave like secret files for the "always ask" shortcuts: no session grant, no saved
// "always in this folder" rule and no `--allow-all` covers them. Only an explicit config rule or
// `--allow` flag can.
//
// The same goes for what an agent loads from a project: its `.agents/` folder (MCP servers to start,
// skills, rules, commands) and its instruction files. Writing one turns "may edit" into "may steer the
// next session", so no `--allow` flag covers these either.

import path from "node:path";
import { DEFAULT_INSTRUCTIONS } from "../config";
import { isProtectedPath, realExistingSync, segmentKey } from "../core";

/** Name of Karsa's own data folder (core must not contain it, so the permission layer owns it). */
export const KARSA_DATA_SEGMENT = ".karsa";
export const PROTECTED_EXTRA_SEGMENTS: readonly string[] = [KARSA_DATA_SEGMENT];

/** Lexical check on a path or `rev:path` fragment. */
export function isProtected(p: string): boolean {
  return isProtectedPath(p, PROTECTED_EXTRA_SEGMENTS);
}

const segmentsOf = (p: string): string[] => p.split(/[\\/]/).map(segmentKey).filter((seg) => seg !== "");

/** `.agents` as a path segment, or its Windows short name. */
const inAgentsFolder = (p: string): boolean => segmentsOf(p).some((seg) => seg === ".agents" || /^agents~\d+$/.test(seg));

/** Does the path end in one of the names project instructions are read from (`docs/rules.md` included)? */
function isInstructionFile(p: string, instructionNames: readonly string[]): boolean {
  const file = segmentsOf(p);
  return [...DEFAULT_INSTRUCTIONS.files, ...instructionNames].some((name) => {
    const tail = segmentsOf(name);
    return tail.length > 0 && tail.every((seg, i) => file[file.length - tail.length + i] === seg);
  });
}

/** Lexical check: agent config by its folder, or an instruction file by its name. */
export function isAgentConfigPath(p: string, instructionNames: readonly string[]): boolean {
  return inAgentsFolder(p) || isInstructionFile(p, instructionNames);
}

/** The part of `target` under `root` when it is inside it, else all of it. */
function below(target: string, root: string, p: typeof path.posix): string {
  const rel = p.relative(root, target);
  return rel === "" || rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel) ? target : rel;
}

type Match = (below: string, full: string) => boolean;

/** Lexical match of a path; only the part under the working folder is `below` when it is inside it. */
function pathMatches(resource: string, cwd: string, platform: NodeJS.Platform, match: Match): boolean {
  if (resource.trim() === "") return false;
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = p.resolve(cwd);
  const full = p.resolve(base, resource);
  return match(below(full, base, p), full);
}

/**
 * Does the file a call targets match, by its lexical spelling or after resolving symlinks? A project
 * that itself lives under a folder called `.git` is not locked out entirely (see `pathMatches`). A
 * symlink loop fails closed.
 */
function targetMatches(resource: string, cwd: string, platform: NodeJS.Platform, match: Match): boolean {
  if (resource.trim() === "") return false;
  if (pathMatches(resource, cwd, platform, match)) return true;
  if (platform !== process.platform) return false;
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = p.resolve(cwd);
  const realFull = realExistingSync(p.resolve(base, resource));
  const realBase = realExistingSync(base) ?? base;
  if (realFull === undefined) return true;
  return match(below(realFull, realBase, p), realFull);
}

/** Is the file this call targets inside `.git` or Karsa's data folder? */
export function isProtectedTarget(resource: string, cwd: string, platform: NodeJS.Platform): boolean {
  return targetMatches(resource, cwd, platform, (rel) => isProtected(rel));
}

/** An instruction name may reach above the working folder, so it is matched against the whole path. */
const agentConfig =
  (instructionNames: readonly string[]): Match =>
  (rel, full) =>
    inAgentsFolder(rel) || isInstructionFile(full, instructionNames);

/** Is the file a call targets agent config or an instruction file? */
export function isAgentConfigTarget(
  resource: string,
  cwd: string,
  platform: NodeJS.Platform,
  instructionNames: readonly string[],
): boolean {
  return targetMatches(resource, cwd, platform, agentConfig(instructionNames));
}

/** `isProtectedTarget` by spelling only, for paths whose links have been followed already. */
export function namesProtected(file: string, cwd: string, platform: NodeJS.Platform): boolean {
  return pathMatches(file, cwd, platform, (rel) => isProtected(rel));
}

/** The same for agent config. */
export function namesAgentConfig(
  file: string,
  cwd: string,
  platform: NodeJS.Platform,
  instructionNames: readonly string[],
): boolean {
  return pathMatches(file, cwd, platform, agentConfig(instructionNames));
}

/** Names a shell pattern must be able to match for its matches to be worth a look. */
export function guardedNames(instructionNames: readonly string[]): string[] {
  const files = [...DEFAULT_INSTRUCTIONS.files, ...instructionNames].flatMap((name) => name.split(/[\\/]/).pop() || []);
  return [".git", KARSA_DATA_SEGMENT, ".agents", ...files];
}
