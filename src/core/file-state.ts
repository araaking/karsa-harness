// Tracks what the model last saw of each file so edit/write can refuse to act on a stale view
// (a user or another process changed the file since it was read). Pure bookkeeping: no I/O.
import { createHash } from "node:crypto";
import { lockKey } from "./fs-safe";

export type FileStatus = "fresh" | "unread" | "stale";

export interface FileStat {
  mtimeMs: number;
  size: number;
}

export interface FileStateStore {
  /** The model has seen this content of `path` (a `read`, or text a delegated client returned). */
  recordRead(path: string, stat: FileStat, hash: string): void;
  /** The agent itself wrote this content: the agent's own write counts as fresh. */
  recordWrite(path: string, stat: FileStat, hash: string): void;
  /**
   * `unread` when nothing is recorded for `path`. With `current.hash` the content decides
   * (same hash = fresh, even if only the mtime moved); without it, mtime and size decide.
   */
  check(path: string, current: { mtimeMs: number; size: number; hash?: string }): FileStatus;
  /** Drops the record of `path` (e.g. after the file was deleted). */
  forget(path: string): void;
}

/** sha1 hex digest of file bytes (or of text, hashed as UTF-8). */
export function hashContent(data: string | Uint8Array): string {
  return createHash("sha1").update(data).digest("hex");
}

export function createFileStateStore(): FileStateStore {
  const records = new Map<string, FileStat & { hash: string }>();
  const put = (path: string, stat: FileStat, hash: string) => {
    records.set(lockKey(path), { mtimeMs: stat.mtimeMs, size: stat.size, hash });
  };
  return {
    recordRead: put,
    recordWrite: put,
    check(path, current) {
      const rec = records.get(lockKey(path));
      if (!rec) return "unread";
      if (current.hash !== undefined) return current.hash === rec.hash ? "fresh" : "stale";
      return current.mtimeMs === rec.mtimeMs && current.size === rec.size ? "fresh" : "stale";
    },
    forget(path) {
      records.delete(lockKey(path));
    },
  };
}
