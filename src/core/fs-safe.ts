// File-integrity helpers shared by the file tools and the skill tools: strict UTF-8 decoding,
// atomic replacement of a file, and a per-path mutex for read-modify-write sequences.
import { realpathSync } from "node:fs";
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

export { atomicWriteFile, type AtomicWriteOptions } from "../shared/atomic-file";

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
