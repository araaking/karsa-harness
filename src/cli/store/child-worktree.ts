// Isolated git worktree helper for writer sub-agents (F2-18).
// Never auto-merges; captures diff for user review and cleans up cleanly.

import { execFile } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { worktreesDir } from "../../config";

const exec = promisify(execFile);

export interface ChildWorktree {
  path: string;
  diff(): Promise<string>;
  cleanup(): Promise<void>;
}

export async function createChildWorktree(opts: {
  home: string;
  sessionId: string;
  childId: string;
  repoCwd: string;
}): Promise<ChildWorktree> {
  try {
    await exec("git", ["rev-parse", "--is-inside-work-tree"], { cwd: opts.repoCwd });
  } catch {
    throw new Error(`Cannot create worktree isolation: "${opts.repoCwd}" is not a git repository.`);
  }
  const base = join(worktreesDir(opts.home), opts.sessionId);
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const wtPath = join(base, opts.childId);
  await exec("git", ["worktree", "add", "--detach", wtPath, "HEAD"], { cwd: opts.repoCwd });

  return {
    path: wtPath,
    async diff() {
      try {
        const { stdout } = await exec("git", ["diff", "HEAD"], { cwd: wtPath, maxBuffer: 2 * 1024 * 1024 });
        const { stdout: untracked } = await exec("git", ["status", "--short"], { cwd: wtPath });
        return [stdout.trim(), untracked.trim() ? `# Status:\n${untracked.trim()}` : ""].filter(Boolean).join("\n\n");
      } catch (e) {
        return `(could not compute diff: ${e instanceof Error ? e.message : String(e)})`;
      }
    },
    async cleanup() {
      try {
        await exec("git", ["worktree", "remove", "--force", wtPath], { cwd: opts.repoCwd });
      } catch {
        rmSync(wtPath, { recursive: true, force: true });
      }
    },
  };
}
