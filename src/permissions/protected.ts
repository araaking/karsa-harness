// Protected targets: places where a write is code execution in disguise. A `.git` folder holds hooks
// and the repo config (`core.fsmonitor`, `diff.external`, aliases … run programs the next time a
// built-in `git status` / `git diff` is allowed), and Karsa's own data folder holds its permission
// rules. They behave like secret files for the "always ask" shortcuts: no session grant, no saved
// "always in this folder" rule and no `--allow-all` covers them. Only an explicit config rule can.

import path from "node:path";
import { isProtectedPath, realExistingSync } from "../core";

/** Name of Karsa's own data folder (core must not contain it, so the permission layer owns it). */
export const KARSA_DATA_SEGMENT = ".karsa";
export const PROTECTED_EXTRA_SEGMENTS: readonly string[] = [KARSA_DATA_SEGMENT];

/** Lexical check on a path or `rev:path` fragment. */
export function isProtected(p: string): boolean {
  return isProtectedPath(p, PROTECTED_EXTRA_SEGMENTS);
}

/**
 * Is the file this call targets protected, by its lexical spelling or after resolving symlinks? Only the
 * part below the working folder counts when the target is inside it (a project that itself lives
 * under a folder called `.git` is not locked out entirely). A symlink loop fails closed.
 */
export function isProtectedTarget(resource: string, cwd: string, platform: NodeJS.Platform): boolean {
  if (resource.trim() === "") return false;
  const p = platform === "win32" ? path.win32 : path.posix;
  const base = p.resolve(cwd);
  const full = p.resolve(base, resource);
  const hostMatches = platform === process.platform;
  const underBase = (target: string, root: string): string => {
    const rel = p.relative(root, target);
    return rel === "" || rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel) ? target : rel;
  };
  if (isProtected(underBase(full, base))) return true;
  if (!hostMatches) return false;
  const realFull = realExistingSync(full);
  const realBase = realExistingSync(base) ?? base;
  if (realFull === undefined) return true;
  return isProtected(underBase(realFull, realBase));
}
