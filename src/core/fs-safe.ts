// File-integrity helpers shared by the file tools and the skill tools: strict UTF-8 decoding,
// atomic replacement of a file, and a per-path mutex for read-modify-write sequences.
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

export type Utf8Result = { ok: true; text: string; bom: boolean } | { ok: false; error: string };

const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Decodes bytes as UTF-8 and refuses invalid sequences (no U+FFFD substitution). A leading BOM is
 * reported in `bom` and removed from `text`, never dropped silently.
 */
export function decodeUtf8Strict(buf: Uint8Array): Utf8Result {
  let text: string;
  try {
    text = strictDecoder.decode(buf);
  } catch {
    return { ok: false, error: "not valid UTF-8" };
  }
  if (text.charCodeAt(0) === 0xfeff) return { ok: true, text: text.slice(1), bom: true };
  return { ok: true, text, bom: false };
}

export interface AtomicWriteOptions {
  /** Mode for a NEW file (an existing file keeps its own mode). POSIX only. */
  mode?: number;
  platform?: NodeJS.Platform;
  /** Replacement for `fs.rename` (tests inject failures). */
  rename?: (from: string, to: string) => Promise<void>;
  /** Runs after the temp file is durable and just before the rename; throwing aborts the write (temp removed, target untouched). */
  beforeRename?: () => Promise<void>;
}

const RENAME_RETRIES = 5;
const RENAME_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function codeOf(e: unknown): string | undefined {
  return typeof e === "object" && e !== null ? (e as { code?: string }).code : undefined;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Writes `data` to a sibling temp file (same directory, so the rename stays on one filesystem),
 * fsyncs it, then renames it over `path`. A crash or failure never leaves a truncated target:
 * readers see the old file or the new one. The existing file's mode is kept (POSIX); a symlink is
 * written through (the link survives). On Windows a rename that fails with EPERM/EBUSY/EACCES
 * (antivirus, indexer) is retried a few times.
 */
export async function atomicWriteFile(path: string, data: string | Uint8Array, opts: AtomicWriteOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const doRename = opts.rename ?? rename;
  let target = resolve(path);
  let mode: number | undefined = opts.mode;
  try {
    if ((await lstat(target)).isSymbolicLink()) target = await realpath(target);
    mode = (await stat(target)).mode & 0o7777;
  } catch (e) {
    if (codeOf(e) !== "ENOENT") throw e;
  }
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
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
        const retryable = platform === "win32" && RENAME_RETRY_CODES.has(codeOf(e) ?? "") && attempt < RENAME_RETRIES;
        if (!retryable) throw e;
        await sleep(20 + attempt * 20);
      }
    }
  } finally {
    if (created) await unlink(temp).catch(() => {});
  }
}

/** Canonical key of a path: absolute, symlinks resolved as far as they exist, lowercased on win32. */
export function lockKey(path: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(path);
  let head = abs;
  let tail = "";
  for (;;) {
    try {
      head = realpathSync(head);
      break;
    } catch {
      const parent = dirname(head);
      if (parent === head) break;
      tail = tail === "" ? basename(head) : `${basename(head)}${sep}${tail}`;
      head = parent;
    }
  }
  const key = tail === "" ? head : join(head, tail);
  return platform === "win32" ? key.toLowerCase() : key;
}

const chains = new Map<string, Promise<unknown>>();

/** Runs `fn` while holding the mutex of `path`; sections on one path run one at a time, in call order. */
export async function withPathLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const key = lockKey(path);
  const previous = chains.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, tail);
  try {
    return await run;
  } finally {
    if (chains.get(key) === tail) chains.delete(key);
  }
}
