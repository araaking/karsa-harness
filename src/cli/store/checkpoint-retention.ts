// Deletes old shadow checkpoint repos (legacy per-session folders) and old per-session refs
// inside shared per-worktree repos (`<home>/checkpoints/<worktreeHash>/.git`, `refs/karsa/s/<id>`).

import { spawnSync } from "node:child_process";
import { readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { checkpointsDir, parseSessionFolder, sessionLogPath } from "../../config";
import { isPidAlive } from "../../shared/process-tree";

export const CHECKPOINT_RETENTION = {
  maxAgeMs: 14 * 24 * 60 * 60 * 1000,
  keep: 20,
} as const;

const SESSION_REF_PREFIX = "refs/karsa/s/";
const UNDO_CURSOR_PREFIX = "refs/karsa/undo-cursor/";
const WORKTREE_META_FILE = "karsa-worktree";

function sanitizeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
}

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toUpperCase().startsWith("GIT_")) continue;
    env[k] = v;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
}

/** Ids of the sessions whose log writer lock is held by a running process (raw + sanitized). */
async function liveSessions(home: string): Promise<Set<string>> {
  const live = new Set<string>();
  const sessions = join(home, "sessions");
  for (const project of await readdir(sessions).catch(() => [])) {
    for (const name of await readdir(join(sessions, project)).catch(() => [])) {
      const parsed = parseSessionFolder(name);
      if (!parsed) continue;
      const lock = `${sessionLogPath(join(sessions, project, name))}.lock`;
      const pid = Number.parseInt(await readFile(lock, "utf8").catch(() => ""), 10);
      if (pid > 0 && isPidAlive(pid)) {
        live.add(parsed.id);
        live.add(sanitizeId(parsed.id));
      }
    }
  }
  return live;
}

/** When a shadow repo was last written to. */
async function lastUsed(dir: string): Promise<number> {
  const times = await Promise.all(
    [".", ".git/index", ".git/logs/HEAD", ".git/refs/karsa/s"].map((p) =>
      stat(join(dir, p)).then(
        (s) => s.mtimeMs,
        () => 0,
      ),
    ),
  );
  return Math.max(...times);
}

interface SharedRefEntry {
  id: string;
  used: number;
  packed: boolean;
  cursorPacked: boolean;
}

async function readSharedRefs(dir: string): Promise<{ shared: boolean; refs: SharedRefEntry[] }> {
  const gitDir = join(dir, ".git");
  const hasMeta = await stat(join(gitDir, WORKTREE_META_FILE)).then(
    () => true,
    () => false,
  );
  const looseDir = join(gitDir, "refs", "karsa", "s");
  const looseNames = await readdir(looseDir).catch(() => undefined);
  const packedText = await readFile(join(gitDir, "packed-refs"), "utf8").catch(() => "");
  const packedIds = new Set<string>();
  const packedCursors = new Set<string>();
  for (const raw of packedText.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("^")) continue;
    const ref = line.split(" ")[1];
    if (!ref) continue;
    if (ref.startsWith(SESSION_REF_PREFIX)) {
      packedIds.add(ref.slice(SESSION_REF_PREFIX.length));
    } else if (ref.startsWith(UNDO_CURSOR_PREFIX)) {
      packedCursors.add(ref.slice(UNDO_CURSOR_PREFIX.length));
    }
  }
  const shared = hasMeta || looseNames !== undefined || packedIds.size > 0;
  if (!shared) return { shared: false, refs: [] };
  const packedMtime = packedIds.size > 0 ? await stat(join(gitDir, "packed-refs")).then((s) => s.mtimeMs, () => 0) : 0;
  const repoMtime = await lastUsed(dir);
  const ids = new Set<string>([...(looseNames ?? []), ...packedIds]);
  const refs = await Promise.all(
    [...ids].map(async (id) => {
      const refTime = await stat(join(looseDir, id)).then((s) => s.mtimeMs, () => 0);
      const logTime = await stat(join(gitDir, "logs", "refs", "karsa", "s", id)).then((s) => s.mtimeMs, () => 0);
      const ownTime = Math.max(refTime, logTime, packedIds.has(id) ? packedMtime : 0);
      return {
        id,
        used: ownTime > 0 ? ownTime : repoMtime,
        packed: packedIds.has(id),
        cursorPacked: packedCursors.has(id),
      };
    }),
  );
  return { shared: true, refs };
}

function deleteRef(gitDir: string, ref: string, packed: boolean): boolean {
  if (packed) {
    const res = spawnSync("git", ["-c", "core.hooksPath=", "--git-dir", gitDir, "update-ref", "-d", ref], {
      env: cleanGitEnv(),
      windowsHide: true,
      stdio: "ignore",
    });
    return res.status === 0;
  }
  return false;
}

/**
 * Removes legacy shadow repos and per-session refs in shared worktree repos older than
 * {@link CHECKPOINT_RETENTION.maxAgeMs} and all but the newest `keep`, never the running
 * session's and never one of a live session. Empty shared repos older than `maxAgeMs` are removed.
 * Returns the removed legacy folder names / session ref ids.
 */
export async function pruneCheckpoints(home: string, currentId: string, now = Date.now()): Promise<string[]> {
  let base: string;
  try {
    base = await realpath(checkpointsDir(home));
  } catch {
    return [];
  }
  // Only real folders directly below `base`: a symlink is not a directory entry and is left alone.
  const names = (await readdir(base, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  const safeCurrent = sanitizeId(currentId);
  const legacy: { name: string; used: number }[] = [];
  const shared: { name: string; dir: string; refs: SharedRefEntry[]; used: number }[] = [];

  for (const name of names) {
    const dir = join(base, name);
    const info = await readSharedRefs(dir);
    if (info.shared) {
      shared.push({ name, dir, refs: info.refs, used: await lastUsed(dir) });
    } else {
      legacy.push({ name, used: await lastUsed(dir) });
    }
  }

  legacy.sort((a, b) => b.used - a.used);
  const staleLegacy = legacy.filter(
    (r, rank) => r.name !== currentId && (rank >= CHECKPOINT_RETENTION.keep || now - r.used > CHECKPOINT_RETENTION.maxAgeMs),
  );
  const staleSharedRefs: { repoDir: string; ref: SharedRefEntry }[] = [];
  const emptySharedRepos: string[] = [];
  for (const repo of shared) {
    if (repo.refs.length === 0) {
      if (now - repo.used > CHECKPOINT_RETENTION.maxAgeMs) emptySharedRepos.push(repo.name);
      continue;
    }
    const sorted = [...repo.refs].sort((a, b) => b.used - a.used);
    for (let rank = 0; rank < sorted.length; rank++) {
      const ref = sorted[rank]!;
      if (ref.id === currentId || ref.id === safeCurrent) continue;
      if (rank >= CHECKPOINT_RETENTION.keep || now - ref.used > CHECKPOINT_RETENTION.maxAgeMs) {
        staleSharedRefs.push({ repoDir: repo.dir, ref });
      }
    }
  }
  if (staleLegacy.length === 0 && staleSharedRefs.length === 0 && emptySharedRepos.length === 0) return [];

  const live = await liveSessions(home);
  const removed: string[] = [];

  for (const { name } of staleLegacy) {
    if (live.has(name)) continue;
    await rm(join(base, name), { recursive: true, force: true }).then(
      () => removed.push(name),
      () => {},
    );
  }
  for (const { repoDir, ref } of staleSharedRefs) {
    if (live.has(ref.id)) continue;
    const gitDir = join(repoDir, ".git");
    const sessionRef = `${SESSION_REF_PREFIX}${ref.id}`;
    const cursorRef = `${UNDO_CURSOR_PREFIX}${ref.id}`;
    const looseSessionPath = join(gitDir, sessionRef);
    const hadLoose = await stat(looseSessionPath).then(() => true, () => false);
    const deletedPacked = deleteRef(gitDir, sessionRef, ref.packed);
    deleteRef(gitDir, cursorRef, ref.cursorPacked);
    const removedLoose =
      !ref.packed &&
      hadLoose &&
      (await rm(looseSessionPath, { force: true }).then(
        () => true,
        () => false,
      ));
    if (ref.packed && deletedPacked) await rm(looseSessionPath, { force: true }).catch(() => {});
    if (!ref.cursorPacked) await rm(join(gitDir, cursorRef), { force: true }).catch(() => {});
    if (deletedPacked || removedLoose) {
      await rm(join(gitDir, "logs", sessionRef), { force: true }).catch(() => {});
      await rm(join(gitDir, "logs", cursorRef), { force: true }).catch(() => {});
      removed.push(ref.id);
    }
  }
  for (const name of emptySharedRepos) {
    await rm(join(base, name), { recursive: true, force: true }).then(
      () => removed.push(name),
      () => {},
    );
  }
  return removed;
}
