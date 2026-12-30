// The git index a session keeps between its snapshots. It holds the size and times of every file git
// has hashed, so the next snapshot only hashes what changed since. It is an optimisation and never the
// truth: whenever it is missing, damaged or in doubt, the snapshot starts from an empty one instead.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { runGit, type GitRunOptions } from "./checkpoint-git";
import { sanitizeId, type CheckpointStore } from "./checkpoint-types";

/** Kept indexes, one per session. Not in `karsa-tmp`: what is old there is deleted. */
export const KEPT_INDEX_DIR = "karsa-index";

/** Change the version when `CHECKPOINT_ATTRIBUTES` or a git flag changes what git stores for a file. */
export const keptIndexName = (safeId: string): string => `${safeId}.v1.index`;

export const keptIndexPath = (gitDir: string, safeId: string): string => join(gitDir, KEPT_INDEX_DIR, keptIndexName(safeId));

/**
 * A kept index is dated this long before the snapshot that used it began. Git compares the content of
 * every file whose mtime is not older than the index, so a change that left the mtime as it was is
 * still found: one made while the snapshot ran, one on a file system with coarse timestamps, or one
 * through a memory map (Linux sets the mtime when a page is first written, not again for up to ~35 s).
 */
const KEPT_INDEX_MARGIN_S = 60;

/** Git does not check this itself when it reads an index, and can then take over wrong entries. */
function isIntact(indexFile: string): boolean {
  const data = readFileSync(indexFile);
  return ([["sha1", 20], ["sha256", 32]] as const).some(([hash, size]) =>
    createHash(hash).update(data.subarray(0, -size)).digest().equals(data.subarray(-size)),
  );
}

const removeIndex = (indexFile: string): void => {
  rmSync(indexFile, { force: true });
  rmSync(`${indexFile}.lock`, { force: true });
};

/**
 * Fills `indexFile` with the files of `parent`, from the session's kept index when that is usable.
 * Always reset to `parent`: `/diff` and restores stage files too, and a file they staged would count
 * as tracked. While in use the index is only at `indexFile`, a name of this snapshot alone, so a killed
 * git, its lock or another process cannot reach it; a snapshot that fails leaves no kept index.
 */
export async function seedIndex(store: CheckpointStore, parent: string, indexFile: string): Promise<GitRunOptions["kept"]> {
  try {
    renameSync(keptIndexPath(store.gitDir, sanitizeId(store.sessionId)), indexFile);
    if (isIntact(indexFile)) {
      const since = statSync(indexFile).mtimeMs;
      await runGit(store, ["read-tree", "--reset", parent], undefined, { indexFile });
      return { parent, since };
    }
  } catch {
    // None yet, or git refuses it.
  }
  removeIndex(indexFile);
  await runGit(store, ["read-tree", parent], undefined, { indexFile });
  return undefined;
}

/** Starts the index over without what the kept one knew: the next `git add` reads every file. */
export async function reseedIndex(store: CheckpointStore, opts: GitRunOptions): Promise<void> {
  if (opts.kept === undefined || opts.indexFile === undefined) return;
  removeIndex(opts.indexFile);
  await runGit(store, ["read-tree", opts.kept.parent], undefined, { indexFile: opts.indexFile });
}

/** Keeps the index of a finished snapshot that began at `startedAt` (ms) for the session's next one. */
export function keepIndex(store: CheckpointStore, indexFile: string, startedAt: number): void {
  const kept = keptIndexPath(store.gitDir, sanitizeId(store.sessionId));
  try {
    const dated = Math.floor(startedAt / 1000) - KEPT_INDEX_MARGIN_S;
    utimesSync(indexFile, dated, dated); // before the rename: an index with a later date is never kept
    mkdirSync(dirname(kept), { recursive: true, mode: 0o700 });
    renameSync(indexFile, kept);
  } catch {
    // The next snapshot starts from nothing.
  }
}
