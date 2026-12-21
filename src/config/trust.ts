// Folder trust: project-supplied instructions (AGENTS.md, .agents/skills) are only loaded
// from folders the user has trusted (`karsa trust <folder>`), so opening a cloned repository
// cannot inject instructions into the first prompt. The store is plain JSON in the Karsa home;
// a missing or unreadable file means "nothing trusted" on reads, while writes refuse to clobber
// a corrupt store.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "../shared/atomic-file";
import { realExistingSync } from "../shared/real-path";
import { trustPath } from "./paths";

/** Symlinks are followed only for paths of the platform we run on. */
function resolveRealForPlatform(folder: string, platform: string): string {
  const lexical = (platform === "win32" ? path.win32 : path.posix).resolve(folder);
  return platform === process.platform ? (realExistingSync(lexical) ?? lexical) : lexical;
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
  // Owner-only: the list shows which folders the user trusts.
  atomicWriteFileSync(file, `${JSON.stringify({ version: 1, folders: [...folders].sort() }, null, 2)}\n`, {
    mode: 0o600,
    forceMode: true,
    dirMode: 0o700,
  });
  return folders;
}
