// Isolated git worktree helper for writer sub-agents (F2-18).
// Never auto-merges; captures diff for user review and cleans up cleanly.

import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { devNull } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { worktreesDir } from "../../config";

const exec = promisify(execFile);
const MAX_DIFF_BYTES = 64 * 1024 * 1024;

export interface ChildWorktree {
  /** Root of the worktree. */
  path: string;
  /** The folder in it that corresponds to the session's folder. */
  cwd: string;
  /** Root of the main checkout. */
  repoRoot: string;
  /** Everything the child changed since the worktree was made, new files included. Throws when it cannot tell. */
  diff(): Promise<string>;
  cleanup(): Promise<void>;
}

/** git with the repository's own hooks and helpers off, and no redirection from the environment. */
async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = { ...process.env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_EXTERNAL_DIFF"]) delete env[name];
  const safe = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor=false"];
  const { stdout } = await exec("git", [...safe, ...args], { cwd, env, maxBuffer: MAX_DIFF_BYTES });
  return stdout;
}

export async function createChildWorktree(opts: {
  home: string;
  sessionId: string;
  childId: string;
  repoCwd: string;
}): Promise<ChildWorktree> {
  let repoRoot: string;
  let prefix: string;
  try {
    repoRoot = (await git(opts.repoCwd, "rev-parse", "--show-toplevel")).trim();
    prefix = (await git(opts.repoCwd, "rev-parse", "--show-prefix")).trim();
  } catch {
    throw new Error(`Cannot create worktree isolation: "${opts.repoCwd}" is not a git repository.`);
  }
  let base: string;
  try {
    base = (await git(repoRoot, "rev-parse", "--verify", "HEAD")).trim();
  } catch {
    throw new Error("Cannot create worktree isolation: the repository has no commit yet.");
  }
  const parent = join(worktreesDir(opts.home), opts.sessionId);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const wtPath = join(parent, opts.childId);
  await git(repoRoot, "worktree", "add", "--detach", wtPath, base);
  const cwd = prefix === "" ? wtPath : join(wtPath, prefix);
  mkdirSync(cwd, { recursive: true });
  // The file that ties the worktree to the repository. git must not be run on whatever replaced it:
  // it would climb to a repository above Karsa's home, or obey a config the child wrote.
  const link = readFileSync(join(wtPath, ".git"), "utf8");

  return {
    path: wtPath,
    cwd,
    repoRoot,
    async diff() {
      if (readFileSync(join(wtPath, ".git"), "utf8") !== link) {
        throw new Error("the worktree's link to the repository was changed");
      }
      // The worktree has its own index, so staging here touches nothing in the main checkout.
      await git(wtPath, "add", "-A");
      const patch = await git(wtPath, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-color", base);
      const ignored = await git(wtPath, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory");
      const note = ignored.trim() === "" ? "" : `\n# Ignored by git, not in the diff and not kept:\n${ignored.trim()}`;
      return `${patch.trim()}${note}`.trim();
    },
    async cleanup() {
      try {
        await git(repoRoot, "worktree", "remove", "--force", wtPath);
      } catch {
        rmSync(wtPath, { recursive: true, force: true });
        await git(repoRoot, "worktree", "prune").catch(() => {});
      }
    },
  };
}
