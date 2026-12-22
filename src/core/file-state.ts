// Tracks what a model last saw of each file so edit/write can refuse to act on a stale view
// (a user, another process or another agent changed the file since it was read). Pure
// bookkeeping: no I/O. One store per agent: what one model has read says nothing about another's.
// Nothing has to be shared between stores: `check` compares the content on disk now with what this
// store recorded, so any other writer makes the record stale.
import { createHash } from "node:crypto";
import { lockKey } from "./fs-safe";

export type FileStatus = "fresh" | "unread" | "stale" | "partial";

export interface FileStat {
  mtimeMs: number;
  size: number;
}

/** The lines (1-based, inclusive) of a text that were shown; `last < first` = none of them. */
export interface SeenLines {
  first: number;
  last: number;
  /** Lines in the whole text. */
  total: number;
}

export interface FileStateStore {
  /**
   * The model has seen this content of `path` (a `read`, or text a delegated client returned).
   * `seen` names the lines it was shown, which add up over reads of the same content; omitted = all.
   */
  recordRead(path: string, stat: FileStat, hash: string, seen?: SeenLines): void;
  /**
   * The agent itself wrote this content: the agent's own write counts as fresh. Omitted `seen` = it
   * supplied the whole text; a change to a file it had only partly seen passes what it still knows.
   */
  recordWrite(path: string, stat: FileStat, hash: string, seen?: SeenLines): void;
  /**
   * `unread` when nothing is recorded for `path`. With `current.hash` the content decides
   * (same hash = not stale, even if only the mtime moved); without it, mtime and size decide.
   * `partial`: not stale, but some lines of this content were never shown.
   */
  check(path: string, current: { mtimeMs: number; size: number; hash?: string }): FileStatus;
  /** Drops the record of `path` (e.g. after the file was deleted). */
  forget(path: string): void;
}

/** sha1 hex digest of file bytes (or of text, hashed as UTF-8). */
export function hashContent(data: string | Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

type Range = [first: number, last: number];

/** Sorted, with overlapping and touching ranges joined and empty ones dropped. */
function joinRanges(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const [first, last] of ranges.filter(([a, b]) => b >= a).sort((a, b) => a[0] - b[0])) {
    const prev = out[out.length - 1];
    if (prev && first <= prev[1] + 1) prev[1] = Math.max(prev[1], last);
    else out.push([first, last]);
  }
  return out;
}

interface FileRecord extends FileStat {
  hash: string;
  /** The lines shown so far, when that is not the whole text. */
  partial?: Range[];
}

export function createFileStateStore(): FileStateStore {
  const records = new Map<string, FileRecord>();
  const put = (path: string, stat: FileStat, hash: string, seen?: SeenLines) => {
    const key = lockKey(path);
    const old = records.get(key);
    const same = old?.hash === hash ? old : undefined;
    let partial: Range[] | undefined;
    // A text once seen whole stays so, whatever is read of it again.
    if (seen && seen.total > 0 && !(same && !same.partial)) {
      const ranges = joinRanges([...(same?.partial ?? []), [seen.first, seen.last]]);
      const [head] = ranges;
      if (!head || head[0] > 1 || head[1] < seen.total) partial = ranges;
    }
    records.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, hash, ...(partial ? { partial } : {}) });
  };
  return {
    recordRead: put,
    recordWrite: put,
    check(path, current) {
      const rec = records.get(lockKey(path));
      if (!rec) return "unread";
      const same =
        current.hash !== undefined ? current.hash === rec.hash : current.mtimeMs === rec.mtimeMs && current.size === rec.size;
      if (!same) return "stale";
      return rec.partial ? "partial" : "fresh";
    },
    forget(path) {
      records.delete(lockKey(path));
    },
  };
}
