// Folder trust: project-supplied instructions (AGENTS.md, .agents/skills) are only loaded
// from folders the user has trusted (`karsa trust <folder>`), so opening a cloned repository
// cannot inject instructions into the first prompt. The store is plain JSON in the Karsa home;
// a missing or unreadable file means "nothing trusted" on reads, while writes refuse to clobber
// a corrupt store.

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path, { dirname } from "node:path";
import { trustPath } from "./paths";

function resolveRealForPlatform(folder: string, platform: string): string {
  const api = platform === "win32" ? path.win32 : path.posix;
  const lexical = api.resolve(folder);
  if (platform !== process.platform) return lexical;

  let current = lexical;
  let tail: string[] = [];
  for (let hops = 0; hops <= 32; hops++) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink()) {
        const dest = api.resolve(api.dirname(current), readlinkSync(current));
        current = tail.length > 0 ? api.join(dest, ...tail) : dest;
        tail = [];
        continue;
      }
      const real = realpathSync(current);
      return tail.length > 0 ? api.join(real, ...tail) : real;
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        const parent = api.dirname(current);
        if (parent === current) return tail.length > 0 ? api.join(current, ...tail) : current;
        tail.unshift(api.basename(current));
        current = parent;
        continue;
      }
      return tail.length > 0 ? api.join(current, ...tail) : current;
    }
  }
  return lexical;
}

/** Canonical key for a trusted folder: resolved (via realpath on the host OS), slash-normalised, case-folded on Windows. */
export function trustKey(folder: string, platform: string = process.platform): string {
  const isWin = platform === "win32" || /^[a-zA-Z]:[\\/]/.test(folder) || folder.startsWith("\\\\");
  const effectivePlatform = isWin ? "win32" : platform;
  const resolved = resolveRealForPlatform(folder, effectivePlatform).replace(/\\/g, "/");
  // Trim trailing slashes except on roots (`/` or `C:/`).
  const trimmed =
    resolved === "/" || /^[a-zA-Z]:\/$/.test(resolved) ? resolved : resolved.replace(/\/+$/, "");
  return isWin ? trimmed.toLowerCase() : trimmed;
}

function readTrustStore(home: string): { folders: Set<string>; corrupt: boolean } {
  const file = trustPath(home);
  if (!existsSync(file)) return { folders: new Set(), corrupt: false };
  try {
    const raw = readFileSync(file, "utf8");
    const parsed = JSON.parse(raw) as { folders?: unknown };
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.folders)) {
      return { folders: new Set(), corrupt: true };
    }
    return { folders: new Set(parsed.folders.filter((f): f is string => typeof f === "string")), corrupt: false };
  } catch {
    return { folders: new Set(), corrupt: true };
  }
}

/** The trusted folder keys recorded in `<home>/trust.json` (empty when absent/unreadable). */
export function loadTrustedFolders(home: string): Set<string> {
  return readTrustStore(home).folders;
}

export function isFolderTrusted(home: string, folder: string, platform?: string): boolean {
  return loadTrustedFolders(home).has(trustKey(folder, platform));
}

/** Adds (or, with `trusted:false`, removes) a folder and persists the store atomically. Refuses to clobber a corrupt file. */
export function setFolderTrusted(home: string, folder: string, trusted: boolean, platform?: string): Set<string> {
  const { folders, corrupt } = readTrustStore(home);
  const file = trustPath(home);
  if (corrupt) {
    throw new Error(`${file} is unreadable or corrupt JSON; fix or remove it before modifying trusted folders.`);
  }
  const key = trustKey(folder, platform);
  if (trusted) folders.add(key);
  else folders.delete(key);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    // Owner-only on POSIX (no-op on Windows): the list shows which folders the user trusts.
    writeFileSync(
      tmp,
      JSON.stringify({ version: 1, folders: [...folders].sort() }, null, 2) + "\n",
      process.platform === "win32" ? "utf8" : { encoding: "utf8", mode: 0o600 },
    );
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw e;
  }
  return folders;
}

export function trustStoreExists(home: string): boolean {
  return existsSync(trustPath(home));
}
