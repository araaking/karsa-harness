// Deletes old shadow checkpoint repos. Each session keeps its own full copy of the worktree, so
// without a limit they pile up forever.

import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkpointsDir, parseSessionFolder, sessionLogPath } from "../../config";
import { isPidAlive } from "../../shared/process-tree";

export const CHECKPOINT_RETENTION = {
  maxAgeMs: 14 * 24 * 60 * 60 * 1000,
  keep: 20,
} as const;

/** Ids of the sessions whose log writer lock is held by a running process. */
async function liveSessions(home: string): Promise<Set<string>> {
  const live = new Set<string>();
  const sessions = join(home, "sessions");
  for (const project of await readdir(sessions).catch(() => [])) {
    for (const name of await readdir(join(sessions, project)).catch(() => [])) {
      const parsed = parseSessionFolder(name);
      if (!parsed) continue;
      const lock = `${sessionLogPath(join(sessions, project, name))}.lock`;
      const pid = Number.parseInt(await readFile(lock, "utf8").catch(() => ""), 10);
      if (pid > 0 && isPidAlive(pid)) live.add(parsed.id);
    }
  }
  return live;
}

/** When a shadow repo was last written to. */
async function lastUsed(dir: string): Promise<number> {
  const times = await Promise.all(
    [".", ".git/index", ".git/logs/HEAD"].map((p) =>
      stat(join(dir, p)).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  return Math.max(...times);
}

/**
 * Removes shadow repos older than {@link CHECKPOINT_RETENTION.maxAgeMs} and all but the newest
 * `keep`, never the running session's and never one of a live session. Returns the removed ids.
 */
export async function pruneCheckpoints(home: string, currentId: string, now = Date.now()): Promise<string[]> {
  let base: string;
  try {
    base = await realpath(checkpointsDir(home));
  } catch {
    return [];
  }
  // Only real folders directly below `base`: a symlink is not a directory entry and is left alone.
  const names = (await readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  const repos = await Promise.all(names.map(async (name) => ({ name, used: await lastUsed(join(base, name)) })));
  repos.sort((a, b) => b.used - a.used);
  const stale = repos.filter(
    (r, rank) => r.name !== currentId && (rank >= CHECKPOINT_RETENTION.keep || now - r.used > CHECKPOINT_RETENTION.maxAgeMs),
  );
  if (stale.length === 0) return [];
  const live = await liveSessions(home);
  const removed: string[] = [];
  for (const { name } of stale) {
    if (live.has(name)) continue;
    await rm(join(base, name), { recursive: true, force: true }).then(
      () => removed.push(name),
      () => {},
    );
  }
  return removed;
}
