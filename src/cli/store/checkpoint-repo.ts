// Shadow-git repository lifecycle, temp-index isolation, size guard, commits and metadata.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkpointsDir } from "../../config";
import { isSecretPath } from "../../core";
import { findGitRoot } from "../../prompt";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { realExistingSync } from "../../shared/real-path";
import { CHECKPOINT_ATTRIBUTES, writeExclude, writeSessionExcludeFile } from "./checkpoint-exclude";
import { keepIndex, keptIndexPath, reseedIndex, seedIndex } from "./checkpoint-index";
import {
  cleanGitEnv,
  gitBounded,
  removeStaleLock,
  runGit,
  runGitInit,
  runningGit,
  type GitRunOptions,
} from "./checkpoint-git";
import { GC_NEEDED_FILE } from "./checkpoint-retention";
import {
  CheckpointGuardError,
  isPromptLabel,
  limitOf,
  normalizeWorktreePath,
  sanitizeId,
  SESSION_REF_PREFIX,
  UNDO_CURSOR_PREFIX,
  UNDO_CURSOR_REF,
  WORKTREE_HEAD_TRAILER,
  WORKTREE_META_FILE,
  worktreeHashOf,
  ZERO_OID,
  type CheckpointInfo,
  type CheckpointStore,
  type CommitOptions,
  type CreateCheckpointStoreOptions,
  type GuardVerdict,
  type SnapshotMeta,
} from "./checkpoint-types";
import type { TreeRef } from "./undo-plan";

const TEMP_INDEX_DIR = "karsa-tmp";
const TEMP_INDEX_MAX_AGE_MS = 60 * 60 * 1000;
/** Parallel `lstat` calls of the size guard. */
const STAT_CONCURRENCY = 64;
const META_DIR = "karsa-meta";
/** Longest unstored list kept with a snapshot; beyond it the list counts as unknown. */
const MAX_UNSTORED = 20_000;

/** Refuses filesystem root (`/`, `C:\`) and the user's home directory (`$HOME` / `USERPROFILE`). */
export function isRefusedCheckpointCwd(
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const real = realExistingSync(cwd) ?? resolve(cwd);
  if (dirname(real) === real) {
    return `checkpoints are refused for filesystem root "${real}"`;
  }
  const envHome = env?.HOME || env?.USERPROFILE || homedir();
  if (envHome !== "") {
    const realHome = realExistingSync(envHome) ?? resolve(envHome);
    if (normalizeWorktreePath(real) === normalizeWorktreePath(realHome)) {
      return `checkpoints are refused for home directory "${real}"`;
    }
  }
  return undefined;
}

/** Reads the user's real git `HEAD` commit purely from files (never spawns git inside the repo). */
export function readWorktreeHead(cwd: string): string | undefined {
  const root = findGitRoot(cwd);
  if (root === undefined) return undefined;
  let gitDir = join(root, ".git");
  try {
    const st = lstatSync(gitDir);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/im.exec(readFileSync(gitDir, "utf8"));
      if (!m?.[1]) return undefined;
      gitDir = resolve(root, m[1].trim());
    }
  } catch {
    return undefined;
  }
  let commonDir = gitDir;
  try {
    const commonFile = join(gitDir, "commondir");
    if (existsSync(commonFile)) {
      commonDir = resolve(gitDir, readFileSync(commonFile, "utf8").trim());
    }
  } catch {
    // ignore commondir error
  }
  let headText: string;
  try {
    headText = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  } catch {
    return undefined;
  }
  if (/^[0-9a-f]{40,64}$/i.test(headText)) return headText.toLowerCase();
  const refMatch = /^ref:\s*(\S+)$/.exec(headText);
  if (!refMatch?.[1]) return undefined;
  const refName = refMatch[1];
  for (const dir of [gitDir, commonDir]) {
    try {
      const sha = readFileSync(join(dir, refName), "utf8").trim();
      if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
    } catch {
      // try packed-refs
    }
    try {
      const packed = readFileSync(join(dir, "packed-refs"), "utf8");
      for (const raw of packed.split("\n")) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#") || line.startsWith("^")) continue;
        const [sha, ref] = line.split(" ");
        if (ref === refName && sha && /^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
      }
    } catch {
      // missing packed-refs
    }
  }
  return undefined;
}

function isSharedRepoDir(repoDir: string): boolean {
  const gitDir = join(repoDir, ".git");
  if (existsSync(join(gitDir, WORKTREE_META_FILE))) return true;
  if (existsSync(join(gitDir, "refs", "karsa", "s"))) return true;
  try {
    const packed = readFileSync(join(gitDir, "packed-refs"), "utf8");
    return packed.includes(` ${SESSION_REF_PREFIX}`);
  } catch {
    return false;
  }
}

function assertInsideBase(base: string, target: string, label: string): void {
  const rel = relative(base, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`invalid checkpoint ${label}`);
  }
}

export function createCheckpointStore(
  home: string,
  sessionId: string,
  cwd: string,
  opts: CreateCheckpointStoreOptions = {},
): CheckpointStore {
  const base = resolve(checkpointsDir(home));
  const safeId = sanitizeId(sessionId);
  const legacyDir = resolve(base, safeId);
  assertInsideBase(base, legacyDir, `sessionId "${sessionId}"`);
  // Backwards compatibility: keep using an existing legacy per-session repo on HEAD.
  if (existsSync(join(legacyDir, ".git", "HEAD")) && !isSharedRepoDir(legacyDir)) {
    return {
      gitDir: join(legacyDir, ".git"),
      cwd,
      sessionId,
      ref: "HEAD",
      undoCursorRef: UNDO_CURSOR_REF,
      legacy: true,
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
      nested: new Set(),
      secrets: new Set(),
      oversized: new Set(),
    };
  }
  const sharedDir = resolve(base, worktreeHashOf(cwd));
  assertInsideBase(base, sharedDir, `worktree "${cwd}"`);
  return {
    gitDir: join(sharedDir, ".git"),
    cwd,
    sessionId,
    ref: `${SESSION_REF_PREFIX}${safeId}`,
    undoCursorRef: `${UNDO_CURSOR_PREFIX}${safeId}`,
    legacy: false,
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(opts.limits !== undefined ? { limits: opts.limits } : {}),
    nested: new Set(),
    secrets: new Set(),
    oversized: new Set(),
  };
}

function deleteSessionRefsInRepo(gitDir: string, safeId: string): void {
  const refs = [`${SESSION_REF_PREFIX}${safeId}`, `${UNDO_CURSOR_PREFIX}${safeId}`];
  const env = cleanGitEnv({});
  for (const ref of refs) {
    const loose = join(gitDir, ref);
    const reflog = join(gitDir, "logs", ref);
    const hasLoose = existsSync(loose);
    let hasPacked = false;
    try {
      hasPacked = readFileSync(join(gitDir, "packed-refs"), "utf8").includes(` ${ref}`);
    } catch {
      // no packed-refs
    }
    if (!hasLoose && !hasPacked) continue;
    try {
      writeFileSync(join(gitDir, GC_NEEDED_FILE), ""); // the next retention run frees the objects
    } catch {
      // best effort
    }
    try {
      spawnSync("git", ["-c", "core.hooksPath=", "--git-dir", gitDir, "update-ref", "-d", ref], {
        env,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      // fall through to loose cleanup
    }
    try {
      rmSync(loose, { force: true });
    } catch {
      // best effort
    }
    try {
      rmSync(reflog, { force: true });
    } catch {
      // best effort
    }
  }
  try {
    rmSync(keptIndexPath(gitDir, safeId), { force: true });
  } catch {
    // best effort: the next retention run removes it
  }
}

export function deleteCheckpoints(home: string, sessionId: string, cwd?: string): void {
  const base = resolve(checkpointsDir(home));
  const safeId = sanitizeId(sessionId);
  const legacyDir = resolve(base, safeId);
  const rel = relative(base, legacyDir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;
  if (existsSync(legacyDir) && !isSharedRepoDir(legacyDir)) {
    try {
      rmSync(legacyDir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  if (cwd !== undefined) {
    const sharedDir = resolve(base, worktreeHashOf(cwd));
    const sRel = relative(base, sharedDir);
    if (sRel !== "" && !sRel.startsWith("..") && !isAbsolute(sRel) && existsSync(join(sharedDir, ".git"))) {
      deleteSessionRefsInRepo(join(sharedDir, ".git"), safeId);
    }
    return;
  }
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const gitDir = join(base, entry.name, ".git");
    if (existsSync(gitDir)) deleteSessionRefsInRepo(gitDir, safeId);
  }
}

const repoReadyFor = new Set<string>();
const repoInitQueue = new Map<string, Promise<void>>();

function cleanStaleTempFiles(tmpDir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(tmpDir);
  } catch {
    return;
  }
  const cutoff = Date.now() - TEMP_INDEX_MAX_AGE_MS;
  for (const name of entries) {
    const full = join(tmpDir, name);
    try {
      if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
    } catch {
      // active or vanished
    }
  }
}

export async function ensureRepo(store: CheckpointStore): Promise<void> {
  const refused = isRefusedCheckpointCwd(store.cwd, store.env);
  if (refused !== undefined) {
    store.disabled = refused;
    throw new CheckpointGuardError(refused);
  }
  if (repoReadyFor.has(store.gitDir) && existsSync(join(store.gitDir, "HEAD"))) return;
  const init = (repoInitQueue.get(store.gitDir) ?? Promise.resolve()).then(async () => {
    if (repoReadyFor.has(store.gitDir) && existsSync(join(store.gitDir, "HEAD"))) return;
    const repoFolder = dirname(store.gitDir);
    mkdirSync(repoFolder, { recursive: true, mode: 0o700 });
    // Owner only, also for folders an earlier version created with the umask's mode.
    for (const folder of [dirname(repoFolder), repoFolder]) chmodSync(folder, 0o700);
    if (!existsSync(join(store.gitDir, "HEAD"))) {
      try {
        await runGitInit(store, repoFolder);
      } catch (e) {
        if (!existsSync(join(store.gitDir, "HEAD"))) throw e;
      }
    }
    mkdirSync(join(store.gitDir, "info"), { recursive: true });
    const attrFile = join(store.gitDir, "info", "attributes");
    if (!existsSync(attrFile) || readFileSync(attrFile, "utf8") !== CHECKPOINT_ATTRIBUTES) {
      atomicWriteFileSync(attrFile, CHECKPOINT_ATTRIBUTES, { mode: 0o600 });
    }
    if (!store.legacy) {
      const meta = join(store.gitDir, WORKTREE_META_FILE);
      const real = `${realExistingSync(store.cwd) ?? resolve(store.cwd)}\n`;
      if (!existsSync(meta) || readFileSync(meta, "utf8") !== real) {
        atomicWriteFileSync(meta, real, { mode: 0o600 });
      }
    }
    writeExclude(store);
    repoReadyFor.add(store.gitDir);
  });
  repoInitQueue.set(
    store.gitDir,
    init.catch(() => {}),
  );
  await init;
}

export async function resolveRef(store: CheckpointStore, ref: string): Promise<string | undefined> {
  try {
    const out = (await runGit(store, ["rev-parse", "--verify", "-q", ref])).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

/**
 * Runs `work` on an index holding the files of `seedRef` (none: an empty index). A shared repo uses one
 * of its own per call, made from the session's kept index when there is one. Call it within `exclusive`.
 */
export async function withTempIndex<T>(
  store: CheckpointStore,
  seedRef: string | undefined,
  work: (opts: GitRunOptions) => Promise<T>,
): Promise<T> {
  await ensureRepo(store);
  if (store.legacy) {
    return work({});
  }
  const tmpDir = join(store.gitDir, TEMP_INDEX_DIR);
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  cleanStaleTempFiles(tmpDir);
  const token = `${sanitizeId(store.sessionId)}-${process.pid}-${randomBytes(4).toString("hex")}`;
  const indexFile = join(tmpDir, `${token}.index`);
  const excludesFile = join(tmpDir, `${token}.exclude`);
  const startedAt = Date.now();
  try {
    const kept = seedRef !== undefined ? await seedIndex(store, seedRef, indexFile) : undefined;
    writeSessionExcludeFile(store, excludesFile);
    const result = await work({ indexFile, excludesFile, ...(kept !== undefined ? { kept } : {}) });
    keepIndex(store, indexFile, startedAt);
    return result;
  } finally {
    rmSync(indexFile, { force: true });
    rmSync(`${indexFile}.lock`, { force: true });
    rmSync(excludesFile, { force: true });
  }
}

async function removeFromIndex(
  store: CheckpointStore,
  paths: readonly string[],
  opts?: GitRunOptions,
): Promise<void> {
  for (let i = 0; i < paths.length; i += 100) {
    await runGit(store, ["update-index", "--force-remove", "--", ...paths.slice(i, i + 100)], undefined, opts);
  }
}

async function listNullDelimited(
  store: CheckpointStore,
  args: string[],
  limit: number,
  opts?: GitRunOptions,
): Promise<string[]> {
  const out: string[] = [];
  let rest = "";
  const take = (name: string): boolean => {
    if (name !== "") out.push(name);
    return out.length > limit;
  };
  await gitBounded(
    store,
    args,
    60_000,
    (chunk) => {
      const parts = (rest + chunk).split("\0");
      rest = parts.pop() ?? "";
      return parts.some(take);
    },
    opts,
  );
  if (rest !== "") take(rest);
  return out;
}

/**
 * Lists what git would snapshot (tracked + untracked, after ignore rules) and, on the way:
 * excludes nested repositories (git would run inside them and obey THEIR config), secret files,
 * and untracked files larger than `maxUntrackedBytes`, then applies the circuit breaker on the
 * number and size of the files left, stopping at the first limit crossed so a huge folder
 * (`$HOME`, a monorepo without .gitignore) costs a bounded scan.
 */
async function checkWorkspaceSizeWith(store: CheckpointStore, opts: GitRunOptions): Promise<GuardVerdict> {
  const maxUntrackedBytes = limitOf(store, "maxUntrackedBytes");
  for (const dir of store.nested) if (!existsSync(join(store.cwd, dir, ".git"))) store.nested.delete(dir);
  for (const file of store.secrets) {
    try {
      lstatSync(join(store.cwd, file));
    } catch {
      store.secrets.delete(file);
    }
  }
  for (const file of store.oversized) {
    try {
      const st = lstatSync(join(store.cwd, file));
      if (maxUntrackedBytes === 0 || !st.isFile() || st.size <= maxUntrackedBytes) {
        store.oversized.delete(file);
      }
    } catch {
      store.oversized.delete(file);
    }
  }
  if (store.legacy) writeExclude(store);
  else if (opts.excludesFile !== undefined) writeSessionExcludeFile(store, opts.excludesFile);

  const maxFiles = limitOf(store, "maxFiles");
  const maxBytes = limitOf(store, "maxBytes");
  const untracked = await listNullDelimited(store, ["ls-files", "-z", "-o", "--exclude-standard"], maxFiles, opts);
  if (untracked.length > maxFiles) return { ok: false, reason: `the workspace has more than ${maxFiles} files` };
  const tracked = await listNullDelimited(store, ["ls-files", "-z", "-c"], maxFiles, opts);
  const untrackedSet = new Set(untracked);
  const seen = new Set<string>(tracked);
  for (const name of untracked) seen.add(name);
  if (seen.size > maxFiles) return { ok: false, reason: `the workspace has more than ${maxFiles} files` };
  const names = [...seen];

  let bytes = 0;
  let doubtful = false;
  const unstorable: string[] = [];
  const inspect = async (name: string): Promise<void> => {
    // An untracked nested repository is listed as `dir/`, a stored one (gitlink) as `dir`.
    if (name.endsWith("/")) {
      store.nested.add(name.slice(0, -1));
      return;
    }
    let size = 0;
    let isFile = false;
    try {
      const info = await lstat(join(store.cwd, name));
      if (info.isDirectory()) {
        unstorable.push(name);
        if (existsSync(join(store.cwd, name, ".git"))) store.nested.add(name);
        return;
      }
      isFile = info.isFile();
      size = info.size;
      // Written since the last snapshot but dated before it (`cp -p`, `tar x`): git compares ctimes by
      // the second only and may take the file for unchanged.
      if (opts.kept !== undefined && info.mtimeMs < opts.kept.since && info.ctimeMs >= opts.kept.since) {
        doubtful ||= !untrackedSet.has(name);
      }
    } catch {
      // deleted meanwhile: counts as a file, not bytes
    }
    if (isSecretPath(name)) {
      store.secrets.add(name);
      unstorable.push(name);
    } else if (maxUntrackedBytes > 0 && isFile && untrackedSet.has(name) && size > maxUntrackedBytes) {
      store.oversized.add(name);
      unstorable.push(name);
    } else {
      bytes += size;
    }
  };
  for (let i = 0; i < names.length; i += STAT_CONCURRENCY) {
    await Promise.all(names.slice(i, i + STAT_CONCURRENCY).map(inspect));
    if (bytes > maxBytes) {
      return { ok: false, reason: `the workspace is larger than ${Math.round(maxBytes / (1024 * 1024))} MB` };
    }
  }
  if (store.legacy) writeExclude(store);
  else if (opts.excludesFile !== undefined) writeSessionExcludeFile(store, opts.excludesFile);
  if (doubtful) await reseedIndex(store, opts);
  await removeFromIndex(store, unstorable, opts);
  return { ok: true };
}

const sessionQueue = new Map<string, Promise<unknown>>();
const queueKey = (store: CheckpointStore): string => `${store.gitDir}\0${store.ref}`;

/** Runs `work` alone for this session on the shadow repo; parallel sessions never block each other. */
export function exclusive<T>(store: CheckpointStore, work: () => Promise<T>): Promise<T> {
  const key = queueKey(store);
  const run = (sessionQueue.get(key) ?? Promise.resolve()).then(work);
  sessionQueue.set(
    key,
    run.catch(() => {}),
  );
  return run;
}

export function checkWorkspaceSize(store: CheckpointStore): Promise<GuardVerdict> {
  return exclusive(store, async () => {
    await ensureRepo(store);
    const currentRef = await resolveRef(store, store.ref);
    return withTempIndex(store, currentRef, (opts) => checkWorkspaceSizeWith(store, opts));
  });
}

/** Resolves when nothing is queued for this session on the shadow repo and no git process of it is running. */
export async function repoIdle(store: CheckpointStore): Promise<void> {
  const key = queueKey(store);
  let settled: Promise<unknown> | undefined;
  for (;;) {
    const tail = sessionQueue.get(key);
    const processes = runningGit(store);
    if (tail === settled && processes.length === 0) return;
    await Promise.all([tail, ...processes]);
    settled = tail;
  }
}

/** Brings the (temp or legacy) shadow index up to date with the worktree; throws once the guard refuses it. */
export async function stageWorktreeWith(store: CheckpointStore, opts: GitRunOptions): Promise<void> {
  removeStaleLock(store, opts.indexFile);
  const verdict = await checkWorkspaceSizeWith(store, opts);
  if (!verdict.ok) {
    store.disabled = `${verdict.reason}; checkpoints are disabled for the rest of this session`;
    throw new CheckpointGuardError(store.disabled);
  }
  await runGit(store, ["add", "-A"], undefined, opts);
}

export const writeTree = async (store: CheckpointStore, opts?: GitRunOptions): Promise<string> =>
  (await runGit(store, ["write-tree"], undefined, opts)).trim();

/** Counts paths that exist in the worktree but are ignored (never snapshotted, never restored), bounded. */
export async function countIgnored(store: CheckpointStore, opts?: GitRunOptions): Promise<number> {
  let count = 0;
  let rest = "";
  const cap = 10_000;
  const take = (name: string): boolean => {
    if (name === "" || name === ".git/") return false;
    count++;
    return count >= cap;
  };
  try {
    await gitBounded(
      store,
      ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"],
      15_000,
      (chunk) => {
        const parts = (rest + chunk).split("\0");
        rest = parts.pop() ?? "";
        for (const name of parts) if (take(name)) return true;
        return false;
      },
      opts,
    );
    if (rest !== "") take(rest);
  } catch {
    // informational only
  }
  return count;
}

const metaPath = (store: CheckpointStore, commit: string): string => join(store.gitDir, META_DIR, `${commit}.json`);

function writeMeta(store: CheckpointStore, commit: string, meta: SnapshotMeta): void {
  mkdirSync(join(store.gitDir, META_DIR), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(metaPath(store, commit), JSON.stringify(meta), { mode: 0o600 });
}

export function readMeta(store: CheckpointStore, commit: string): SnapshotMeta {
  try {
    const raw = JSON.parse(readFileSync(metaPath(store, commit), "utf8")) as Record<string, unknown>;
    const strings = (v: unknown): string[] | undefined =>
      Array.isArray(v) && v.every((x) => typeof x === "string") ? v : undefined;
    const unstored = strings(raw.unstored);
    const late = strings(raw.late);
    return { ...(unstored ? { unstored } : {}), ...(late ? { late } : {}) };
  } catch {
    return {};
  }
}

/** What exists in the worktree but never enters a snapshot (folders end in `/`); `undefined`: too much. */
async function listUnstored(store: CheckpointStore, opts: GitRunOptions): Promise<string[] | undefined> {
  // `runGit`, not the bounded listing: a failed git must not read as "nothing is left out".
  const out = await runGit(store, ["ls-files", "-z", "-o", "-i", "--exclude-standard", "--directory"], undefined, opts);
  const names = out.split("\0").filter((n) => n !== "" && n !== ".git/");
  return names.length > MAX_UNSTORED ? undefined : names;
}

/** True when `path` (or, once it is gone, the folder that held it) was written after `cutoffMs`. */
function writtenAfter(root: string, path: string, cutoffMs: number): boolean {
  let current = join(root, path);
  for (;;) {
    try {
      const st = lstatSync(current);
      return Math.floor(Math.max(st.mtimeMs, st.ctimeMs)) > cutoffMs;
    } catch {
      const parent = dirname(current);
      if (parent === current || relative(root, current) === "") return false;
      current = parent;
    }
  }
}

export async function writeCommit(
  store: CheckpointStore,
  tree: string,
  parent: string | undefined,
  label: string,
  worktreeHead?: string,
  meta: SnapshotMeta = {},
): Promise<string> {
  const message = worktreeHead !== undefined ? `${label}\n\n${WORKTREE_HEAD_TRAILER}: ${worktreeHead}` : label;
  if (store.legacy) {
    await runGit(store, ["commit", "-q", "--no-verify", "--allow-empty", "-m", message]);
    const head = (await runGit(store, ["rev-parse", "HEAD"])).trim();
    writeMeta(store, head, meta);
    return head;
  }
  const args = ["commit-tree", tree, ...(parent !== undefined ? ["-p", parent] : []), "-m", message];
  const commit = (await runGit(store, args)).trim();
  // Written first: a ref never names a snapshot whose list of left-out files is missing.
  writeMeta(store, commit, meta);
  // A git killed during an earlier update leaves `<ref>.lock` behind.
  removeStaleLock(store, join(store.gitDir, store.ref));
  await runGit(store, ["update-ref", store.ref, commit, parent ?? ZERO_OID]);
  return commit;
}

/**
 * Snapshots the worktree. Every prompt is committed, changed or not, so `/undo` can tell which
 * state each prompt started from.
 */
export function takeCheckpoint(store: CheckpointStore, label: string, opts: CommitOptions = {}): Promise<string | undefined> {
  return exclusive(store, () => commitCheckpoint(store, label, opts));
}

export async function commitCheckpoint(store: CheckpointStore, label: string, opts: CommitOptions): Promise<string | undefined> {
  if (store.disabled !== undefined) return undefined;
  await ensureRepo(store);
  const parent = await resolveRef(store, store.ref);
  const worktreeHead = readWorktreeHead(store.cwd);
  return withTempIndex(store, parent, async (gitOpts) => {
    await stageWorktreeWith(store, gitOpts);
    const tree = await writeTree(store, gitOpts);
    if (opts.onlyIfChanged === true && parent !== undefined) {
      try {
        const parentTree = (await runGit(store, ["rev-parse", `${parent}^{tree}`])).trim();
        if (parentTree === tree) return undefined;
      } catch {
        // commit if parent tree lookup fails
      }
    }
    const meta: SnapshotMeta = {};
    if (isPromptLabel(label)) {
      const unstored = await listUnstored(store, gitOpts);
      if (unstored) meta.unstored = unstored;
    }
    if (opts.cutoffMs !== undefined && parent !== undefined) {
      const changed = await runGit(store, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", `${parent}^{tree}`, tree]);
      const cutoff = opts.cutoffMs;
      meta.late = changed.split("\0").filter((p) => p !== "" && writtenAfter(store.cwd, p, cutoff));
    }
    return writeCommit(store, tree, parent, label, worktreeHead, meta);
  });
}

export async function listCheckpoints(store: CheckpointStore, limit = 100): Promise<CheckpointInfo[]> {
  if (isRefusedCheckpointCwd(store.cwd, store.env) !== undefined) return [];
  await ensureRepo(store);
  let out: string;
  try {
    out = await runGit(store, ["log", "-z", `--format=%H%x09%T%x09%ct%x09%B`, `-${limit}`, store.ref, "--"]);
  } catch {
    return []; // unborn ref: no checkpoints yet
  }
  const items: CheckpointInfo[] = [];
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const [ref = "", tree = "", ct = "0", ...rest] = record.split("\t");
    if (ref === "") continue;
    const body = rest.join("\t");
    const nl = body.indexOf("\n");
    const label = (nl >= 0 ? body.slice(0, nl) : body).replace(/\r$/, "");
    const headMatch = /^Karsa-Worktree-Head:\s*([0-9a-f]{40,64})$/im.exec(body);
    items.push({
      ref,
      tree,
      label,
      time: Number(ct) * 1000,
      ...(headMatch?.[1] ? { worktreeHead: headMatch[1].toLowerCase() } : {}),
    });
  }
  return items;
}

interface TreeEntry {
  mode: string;
  sha: string;
}

async function readTreeEntries(store: CheckpointStore, treeOrRef: string): Promise<Map<string, TreeEntry>> {
  const map = new Map<string, TreeEntry>();
  const out = await runGit(store, ["ls-tree", "-r", "-z", treeOrRef]);
  for (const record of out.split("\0")) {
    if (record === "") continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const meta = record.slice(0, tab).split(" ");
    const mode = meta[0] ?? "";
    const sha = meta[2] ?? "";
    const path = record.slice(tab + 1);
    if (path === "" || mode === "160000" || isSecretPath(path)) continue;
    map.set(path, { mode, sha });
  }
  return map;
}

/** The stored files of a tree, as the planners compare them (secrets and gitlinks never listed). */
export async function readTreeRef(store: CheckpointStore, tree: string): Promise<TreeRef> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [path, entry] of await readTreeEntries(store, tree)) out[path] = `${entry.mode}:${entry.sha}`;
  return out;
}

/** The tree of the worktree as it is now. */
export async function currentTreeOf(store: CheckpointStore): Promise<string> {
  const parent = await resolveRef(store, store.ref);
  return withTempIndex(store, parent, async (gitOpts) => {
    await stageWorktreeWith(store, gitOpts);
    return writeTree(store, gitOpts);
  });
}
