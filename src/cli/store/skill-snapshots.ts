// Skill library snapshots: taken automatically before every curator review run (in
// `createReviewRun`) and restored with `karsa skills undo`. A snapshot is a plain copy of
// `<home>/skills` under `<home>/skills-backups/<UTC stamp>/` plus a small meta.json.
// Restore stages the copy in a sibling temp folder before swapping so live skills are never
// half-copied or lost on Windows lock/copy failure, and old snapshots are pruned for retention.

import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { formatTimestamp } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { errnoCode } from "../../shared/errors";

const MAX_SNAPSHOTS = 20;
const MAX_PRE_UNDO = 5;

export interface SkillSnapshot {
  name: string;
  path: string;
  skillCount: number;
}

function uniqueName(dir: string, stamp: string): string {
  let name = stamp;
  let n = 2;
  while (existsSync(join(dir, name))) name = `${stamp}-${n++}`;
  return name;
}

function pruneOldSnapshots(backupsDir: string): void {
  const snaps = listSnapshots(backupsDir);
  for (const old of snaps.slice(MAX_SNAPSHOTS)) {
    rmSync(old.path, { recursive: true, force: true });
  }
  try {
    const asideDirs = readdirSync(backupsDir)
      .filter((n) => n.startsWith(".pre-undo-"))
      .sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    for (const old of asideDirs.slice(MAX_PRE_UNDO)) {
      rmSync(join(backupsDir, old), { recursive: true, force: true });
    }
  } catch {
    // best effort pruning
  }
}

function moveDir(src: string, dest: string): void {
  try {
    renameSync(src, dest);
  } catch (e) {
    if (errnoCode(e) !== "EXDEV") throw e;
    cpSync(src, dest, { recursive: true });
    rmSync(src, { recursive: true, force: true });
  }
}

/** Copies the skills dir into a new timestamped snapshot. Returns its name, or undefined when
 * there is no skills dir to copy. Throws on IO failure (callers warn and continue). */
export function snapshotSkills(
  skillsDir: string,
  backupsDir: string,
  opts: { now?: () => number; reason?: string } = {},
): string | undefined {
  if (!existsSync(skillsDir)) return undefined;
  mkdirSync(backupsDir, { recursive: true });
  const nowMs = (opts.now ?? Date.now)();
  const name = uniqueName(backupsDir, formatTimestamp(nowMs));
  const dest = join(backupsDir, name);
  cpSync(skillsDir, dest, { recursive: true });
  atomicWriteFileSync(join(dest, "meta.json"), JSON.stringify({ createdAt: nowMs, reason: opts.reason ?? "pre-curate" }, null, 2) + "\n");
  pruneOldSnapshots(backupsDir);
  return name;
}

/** All snapshots, newest first (by folder name, which sorts chronologically). */
export function listSnapshots(backupsDir: string): SkillSnapshot[] {
  let names: string[] = [];
  try {
    names = readdirSync(backupsDir);
  } catch {
    return [];
  }
  return names
    .filter((n) => !n.startsWith("."))
    .map((name) => {
      const path = join(backupsDir, name);
      let skillCount = 0;
      try {
        skillCount = readdirSync(path, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
      } catch {
        skillCount = 0;
      }
      return { name, path, skillCount };
    })
    .filter((s) => {
      try {
        return statSync(s.path).isDirectory();
      } catch {
        return false;
      }
    })
    .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
}

/**
 * Restores the newest (or named) snapshot over the live skills dir. The snapshot is staged in a
 * sibling temp folder first (with `meta.json` removed before activation), then the live dir is
 * moved aside to a unique `.pre-undo-<stamp>` folder and replaced via rename.
 */
export function restoreLatestSnapshot(
  skillsDir: string,
  backupsDir: string,
  opts: { now?: () => number; name?: string } = {},
): SkillSnapshot {
  const snapshots = listSnapshots(backupsDir);
  if (snapshots.length === 0) {
    throw new Error("no skill snapshots to restore (snapshots are taken automatically before curator runs)");
  }
  const chosen = opts.name !== undefined ? snapshots.find((s) => s.name === opts.name) : snapshots[0];
  if (!chosen) {
    throw new Error(`skill snapshot "${opts.name}" not found (run \`karsa skills snapshots\` to list available ones)`);
  }

  const now = (opts.now ?? Date.now)();
  const stamp = formatTimestamp(now);
  mkdirSync(backupsDir, { recursive: true });
  mkdirSync(dirname(skillsDir), { recursive: true });

  const stagingName = uniqueName(dirname(skillsDir), `.skills-restore-${stamp}`);
  const staging = join(dirname(skillsDir), stagingName);
  try {
    cpSync(chosen.path, staging, { recursive: true });
    rmSync(join(staging, "meta.json"), { force: true });
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }

  const asideName = uniqueName(backupsDir, `.pre-undo-${stamp}`);
  const aside = join(backupsDir, asideName);
  const hadCurrent = existsSync(skillsDir);
  if (hadCurrent) {
    try {
      moveDir(skillsDir, aside);
    } catch (e) {
      rmSync(staging, { recursive: true, force: true });
      throw e;
    }
  }
  try {
    renameSync(staging, skillsDir);
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    if (hadCurrent) {
      try {
        moveDir(aside, skillsDir);
      } catch {}
    }
    throw e;
  }
  pruneOldSnapshots(backupsDir);
  return chosen;
}
