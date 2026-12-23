// Session log retention and per-session spill output pruning (F1-18 / IMP-08).
// Never deletes active/locked sessions and never follows symlinks.

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isPidAlive } from "../../shared/process-tree";
import { parseSessionFolder } from "../../config";

export interface PruneSessionsOptions {
  home: string;
  olderThanMs: number;
  dryRun?: boolean;
  nowMs?: number;
  /** A session folder that is never removed (the one being opened). */
  keep?: string;
}

export interface PruneSessionsResult {
  candidates: { path: string; bytes: number }[];
  removed: number;
  skippedLocked: number;
  bytes: number;
}

function folderBytes(dir: string): number {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      const lst = lstatSync(p);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) total += folderBytes(p);
      else total += lst.size;
    } catch {
      // ignore
    }
  }
  return total;
}

function isLocked(sessionDirPath: string): boolean {
  const lockPath = join(sessionDirPath, "session.jsonl.lock");
  try {
    if (!existsSync(lockPath)) return false;
    const pidText = readFileSync(lockPath, "utf8").trim().split(/\s+/)[0] ?? "";
    const pid = Number.parseInt(pidText, 10);
    return pid > 0 && isPidAlive(pid);
  } catch {
    return false;
  }
}

export function pruneSessions(opts: PruneSessionsOptions): PruneSessionsResult {
  const now = opts.nowMs ?? Date.now();
  const root = join(opts.home, "sessions");
  const candidates: { path: string; bytes: number }[] = [];
  let skippedLocked = 0;
  let bytes = 0;

  let projects;
  try {
    projects = readdirSync(root, { withFileTypes: true });
  } catch {
    return { candidates: [], removed: 0, skippedLocked: 0, bytes: 0 };
  }

  for (const proj of projects) {
    if (!proj.isDirectory()) continue;
    const projDir = join(root, proj.name);
    let sessions;
    try {
      sessions = readdirSync(projDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const s of sessions) {
      if (s.isSymbolicLink() || !s.isDirectory()) continue;
      if (!parseSessionFolder(s.name)) continue;
      const dirPath = join(projDir, s.name);
      if (dirPath === opts.keep) continue;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(join(dirPath, "session.jsonl")).mtimeMs;
      } catch {
        try {
          mtimeMs = lstatSync(dirPath).mtimeMs;
        } catch {
          continue;
        }
      }
      if (now - mtimeMs < opts.olderThanMs) continue;
      if (isLocked(dirPath)) {
        skippedLocked++;
        continue;
      }
      const size = folderBytes(dirPath);
      candidates.push({ path: dirPath, bytes: size });
      bytes += size;
    }
  }

  let removed = 0;
  if (!opts.dryRun) {
    for (const c of candidates) {
      try {
        rmSync(c.path, { recursive: true, force: true });
        removed++;
      } catch {
        // leave unremovable folder alone
      }
    }
  }
  return { candidates, removed, skippedLocked, bytes };
}

/** Parses durations like `"30d"`, `"12h"`, `"60m"`. */
export function parseAgeSpec(spec: string): number | undefined {
  const m = /^(\d+)\s*([dhm])$/i.exec(spec.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const unit = m[2]!.toLowerCase();
  const mult = unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : 60_000;
  return n * mult;
}

/**
 * Caps `<sessionDir>/outputs/` by deleting the oldest files until total size <= `maxBytes`. The newest
 * file is kept even alone over the cap, and an `outputs` that is a symlink is left alone.
 */
export function pruneSpillOutputs(outputsDir: string, maxBytes: number): { removed: number; remainingBytes: number } {
  if (maxBytes <= 0) return { removed: 0, remainingBytes: 0 };
  let entries;
  try {
    // Pruning behind a link would delete files that are not spill files.
    if (!lstatSync(outputsDir).isDirectory()) return { removed: 0, remainingBytes: 0 };
    entries = readdirSync(outputsDir, { withFileTypes: true });
  } catch {
    return { removed: 0, remainingBytes: 0 };
  }
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const e of entries) {
    if (e.isSymbolicLink() || !e.isFile()) continue;
    const p = join(outputsDir, e.name);
    try {
      const st = statSync(p);
      files.push({ path: p, size: st.size, mtimeMs: st.mtimeMs });
      total += st.size;
    } catch {
      // skip
    }
  }
  if (total <= maxBytes) return { removed: 0, remainingBytes: total };
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removed = 0;
  for (const f of files.slice(0, -1)) {
    if (total <= maxBytes) break;
    try {
      unlinkSync(f.path);
      total -= f.size;
      removed++;
    } catch {
      // skip
    }
  }
  return { removed, remainingBytes: total };
}
