// Atomic replacement of a file: readers see the old file or the new one, never a truncated one.

import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { errnoCode } from "./errors";

interface CommonOptions {
  /** Mode for a NEW file (an existing file keeps its own mode unless `forceMode`). POSIX only. */
  mode?: number;
  /** Apply `mode` to an existing file as well. For files that hold secrets or grants. */
  forceMode?: boolean;
  /** Create the parent folder when it is missing, with this mode. */
  dirMode?: number;
}

export interface AtomicWriteOptions extends CommonOptions {
  platform?: NodeJS.Platform;
  /** Replacement for `fs.rename` (tests inject failures). */
  rename?: (from: string, to: string) => Promise<void>;
  /** Runs after the temp file is durable and just before the rename; throwing aborts the write (temp removed, target untouched). */
  beforeRename?: () => Promise<void>;
}

const RENAME_RETRIES = 5;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const mayRetryRename = (platform: NodeJS.Platform, e: unknown, attempt: number): boolean =>
  platform === "win32" && RENAME_RETRY_CODES.has(errnoCode(e) ?? "") && attempt < RENAME_RETRIES;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function tempName(target: string): string {
  return join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
}

/**
 * Writes `data` to a sibling temp file (same directory, so the rename stays on one filesystem),
 * fsyncs it, then renames it over `path`. A symlink is written through (the link survives). On
 * Windows a rename that fails with EPERM/EBUSY/EACCES (antivirus, indexer) is retried a few times.
 */
export async function atomicWriteFile(path: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const doRename = opts.rename ?? rename;
  let target = resolve(path);
  let mode: number | undefined = opts.mode;
  if (opts.dirMode !== undefined) await mkdir(dirname(target), { recursive: true, mode: opts.dirMode });
  try {
    if ((await lstat(target)).isSymbolicLink()) target = await realpath(target);
    const current = (await stat(target)).mode & 0o7777;
    if (!opts.forceMode || mode === undefined) mode = current;
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") throw e;
  }
  const temp = tempName(target);
  let created = false;
  try {
    const handle = await open(temp, "wx", mode !== undefined && platform !== "win32" ? mode & 0o777 : 0o666);
    created = true;
    try {
      await handle.writeFile(data);
      if (mode !== undefined && platform !== "win32") await handle.chmod(mode & 0o7777).catch(() => {});
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (opts.beforeRename) await opts.beforeRename();
    for (let attempt = 0; ; attempt++) {
      try {
        await doRename(temp, target);
        created = false;
        return;
      } catch (e) {
        if (!mayRetryRename(platform, e, attempt)) throw e;
        await sleep(20 + attempt * 20);
      }
    }
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}

export interface AtomicWriteSyncOptions extends CommonOptions {
  platform?: NodeJS.Platform;
  /** Replacement for `fs.renameSync` (tests inject failures). */
  rename?: (from: string, to: string) => void;
}

/**
 * Synchronous variant for small state files (no fsync: losing the last write is fine, a torn file is
 * not). It retries a rename that Windows refuses as the asynchronous one does, blocking for 0.3 s at most.
 */
export function atomicWriteFileSync(path: string, data: string, opts: AtomicWriteSyncOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  let target = resolve(path);
  let mode = opts.mode;
  if (opts.dirMode !== undefined) mkdirSync(dirname(target), { recursive: true, mode: opts.dirMode });
  try {
    if (lstatSync(target).isSymbolicLink()) target = realpathSync(target);
    const current = statSync(target).mode & 0o777;
    if (!opts.forceMode || mode === undefined) mode = current;
  } catch (e) {
    if (errnoCode(e) !== "ENOENT") throw e;
  }
  const temp = tempName(target);
  try {
    writeFileSync(temp, data, { encoding: "utf8", flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    for (let attempt = 0; ; attempt++) {
      try {
        (opts.rename ?? renameSync)(temp, target);
        break;
      } catch (e) {
        if (!mayRetryRename(platform, e, attempt)) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + attempt * 20);
      }
    }
  } catch (e) {
    try {
      unlinkSync(temp);
    } catch {}
    throw e;
  }
}

/** Writes an owner-only (0600) file atomically, creating its folder. The mode is a no-op on Windows. */
export async function writePrivateFile(path: string, text: string): Promise<void> {
  await atomicWriteFile(path, text, { mode: 0o600, forceMode: true, dirMode: 0o700 });
}
