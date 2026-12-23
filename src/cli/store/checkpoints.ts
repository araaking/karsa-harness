// Shadow-git checkpoints: shared per-worktree git repository under
// `<home>/checkpoints/<hash(realpath worktree)>/` with per-session refs `refs/karsa/s/<sessionId>`
// and a temp `GIT_INDEX_FILE` per snapshot (safe for parallel sessions). Legacy per-session repos
// under `<home>/checkpoints/<sessionId>/` continue to be read/restored on `HEAD`.
// The user's own `.git` is never touched.

import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkpointsDir, DEFAULT_CHECKPOINTS } from "../../config";
import { isSecretPath } from "../../core";
import { findGitRoot } from "../../prompt";
import { gitignorePatterns } from "../../shared/gitignore";
import { atomicWriteFile, atomicWriteFileSync } from "../../shared/atomic-file";
import { realExistingSync } from "../../shared/real-path";
import {
  CHECKPOINT_LIMITS,
  cleanGitEnv,
  gitBounded,
  removeStaleLock,
  runGit,
  runGitBuffer,
  runGitInit,
  runningGit,
  type GitRunOptions,
} from "./checkpoint-git";
import { GC_NEEDED_FILE } from "./checkpoint-retention";
import { planAgentUndo, planFullRestore, type Snapshot, type SnapshotKind, type TreeRef, type UndoPlan } from "./undo-plan";

export { CHECKPOINT_LIMITS };

export type UndoMode = "safe" | "force" | "all";

export interface CheckpointStore {
  /** The shadow git dir. */
  gitDir: string;
  /** The worktree being snapshotted (the session cwd). */
  cwd: string;
  sessionId: string;
  /** Per-session ref (`refs/karsa/s/<id>` in shared repos, `HEAD` in legacy per-session repos). */
  ref: string;
  /** Ref naming the last checkpoint restored by `/undo` for this session. */
  undoCursorRef: string;
  /** True when backed by a legacy per-session repo under `<home>/checkpoints/<sessionId>/`. */
  legacy: boolean;
  /** Overrides for {@link CHECKPOINT_LIMITS} (and the per-command git timeout). */
  limits?: Partial<{
    maxFiles: number;
    maxBytes: number;
    maxUntrackedBytes: number;
    staleLockMs: number;
    gitTimeoutMs: number;
  }>;
  /** Set once the guard disabled checkpoints for the rest of the session; holds the reason. */
  disabled?: string;
  /** Environment git starts from (`GIT_*` is stripped). Default: the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Nested git repositories below the worktree (relative, `/`): never snapshotted, git never runs in them. */
  nested: Set<string>;
  /** Secret-looking files seen in the worktree (relative, `/`): never stored. */
  secrets: Set<string>;
  /** Untracked files skipped due to `maxUntrackedBytes` (relative, `/`): never stored. */
  oversized: Set<string>;
}

export type GuardVerdict = { ok: true } | { ok: false; reason: string };

/** Thrown once by `takeCheckpoint` when the guard disables checkpoints; later calls are silent no-ops. */
export class CheckpointGuardError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "CheckpointGuardError";
  }
}

const limitOf = (
  store: CheckpointStore,
  key: "maxFiles" | "maxBytes" | "maxUntrackedBytes" | "staleLockMs",
): number => {
  if (store.limits?.[key] !== undefined) return store.limits[key]!;
  if (key === "maxUntrackedBytes") return DEFAULT_CHECKPOINTS.maxUntrackedMb * 1024 * 1024;
  return CHECKPOINT_LIMITS[key];
};

export interface CheckpointInfo {
  ref: string;
  /** The git tree of the snapshot: two checkpoints of the same content share it. */
  tree: string;
  label: string;
  time: number;
  /** The user's real git `HEAD` commit when the snapshot was taken, if the cwd was in a git repo. */
  worktreeHead?: string;
}

export interface RestoreResult {
  /** The checkpoint that was restored. */
  target: CheckpointInfo;
  /** Paths ignored by .gitignore / the secret list that exist in the worktree and were NOT restored (bounded). */
  ignoredNotRestored: number;
  /** Safety checkpoint of the pre-restore state, when one was needed. */
  safetyRef?: string;
  /** Files removed by the restore (added since the target; the safety checkpoint has them). */
  removedUntracked: number;
}

export interface PlannedUndoResult extends RestoreResult {
  /** False for `--preview` or when no files were applied (e.g. all touched files conflicted). */
  applied: boolean;
  mode: UndoMode;
  restoredFiles: string[];
  removedFiles: string[];
  conflicts: string[];
  /** Files that existed before the turn without being stored: left as they are. */
  keptFiles: string[];
  headMoved?: { from: string; to: string };
  /** Present when something was applied: what takes it back. */
  record?: RestoreRecord;
}

/** What `/rewind redo` needs to take one restore back. */
export interface RestoreRecord {
  /** The `undo to …` snapshot the restore wrote. */
  commit: string;
  /** Per path it changed: what was there before and what it left (`mode:blob`; `undefined`: no file). */
  changes: { path: string; before: string | undefined; after: string | undefined; unstored: boolean }[];
  /** Where `/undo` had walked back to before the restore. */
  cursor: string | undefined;
}

export interface RedoResult {
  restoredFiles: string[];
  removedFiles: string[];
  /** Changed again since the restore: left as they are. */
  conflicts: string[];
  /** What the restore replaced was never stored (too large, ignored): it cannot be brought back. */
  lostFiles: string[];
}

export const SESSION_REF_PREFIX = "refs/karsa/s/";
export const UNDO_CURSOR_PREFIX = "refs/karsa/undo-cursor/";
/** Ref (inside a legacy per-session shadow repo) naming the checkpoint the last `/undo` restored. */
export const UNDO_CURSOR_REF = "refs/karsa/undo-cursor";

const WORKTREE_META_FILE = "karsa-worktree";
const TEMP_INDEX_DIR = "karsa-tmp";
const TEMP_INDEX_MAX_AGE_MS = 60 * 60 * 1000;
const WORKTREE_HEAD_TRAILER = "Karsa-Worktree-Head";
const ZERO_OID = "0".repeat(40);

function sanitizeId(sessionId: string): string {
  // No dots or slashes: prevents `.` and `..` traversal under `<home>/checkpoints/`.
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
}

function normalizeWorktreePath(path: string): string {
  return process.platform === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path;
}

function worktreeHashOf(cwd: string): string {
  const real = realExistingSync(cwd) ?? resolve(cwd);
  return createHash("sha256").update(normalizeWorktreePath(real)).digest("hex").slice(0, 24);
}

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

export interface CreateCheckpointStoreOptions {
  env?: CheckpointStore["env"];
  limits?: CheckpointStore["limits"];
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

function ancestorGitignores(cwd: string): string[] {
  const root = findGitRoot(cwd);
  if (root === undefined || resolve(root) === resolve(cwd)) return [];
  const patterns: string[] = [];
  let cur = dirname(resolve(cwd));
  const stop = dirname(resolve(root));
  while (cur !== stop) {
    const gi = join(cur, ".gitignore");
    if (existsSync(gi)) {
      try {
        // Root/parent unanchored patterns apply inside child cwds as well.
        for (const p of gitignorePatterns(readFileSync(gi, "utf8"))) if (!p.anchored) patterns.push(p.line);
      } catch {
        // best effort
      }
    }
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return patterns;
}

/**
 * Secret-looking files never enter the shadow repo (it lives under the Karsa home and is not
 * covered by the permission layer). These patterns keep the common names out of every git listing;
 * whatever else `isSecretPath` catches (other letter cases, `*.secret`) is excluded by exact path
 * during the scan. The `!` lines re-allow the harmless `.env.example` family.
 */
const SECRET_EXCLUDES = [
  ".env",
  ".env.*",
  "!.env.example",
  "!.env.sample",
  "!.env.template",
  "!.env.dist",
  "*.pem",
  "*.key",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "id_rsa*",
  "id_dsa*",
  "id_ecdsa*",
  "id_ed25519*",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "credentials",
  "credentials.*",
  "secrets.*",
];

/** `info/attributes` outranks every `.gitattributes`: no line-ending conversion and no filter ever applies. */
const ATTRIBUTES = "* -text -eol -filter -ident -working-tree-encoding\n";

/** A literal path as an anchored gitignore pattern; `undefined` when gitignore syntax cannot express it. */
function excludePattern(path: string): string | undefined {
  if (/[\r\n]/.test(path)) return undefined;
  return `/${path.replace(/[\\*?[\]]/g, "\\$&").replace(/ (?= *$)/g, "\\ ")}`;
}

function exactExcludeLines(store: CheckpointStore): string[] {
  const exact = [
    ...[...store.nested].map((dir) => [dir, "/"] as const),
    ...[...store.secrets].map((f) => [f, ""] as const),
    ...[...store.oversized].map((f) => [f, ""] as const),
  ];
  const lines: string[] = [];
  for (const [path, suffix] of exact) {
    const pattern = excludePattern(path);
    if (pattern === undefined) {
      store.disabled = "a nested repository or secret file has a line break in its name; checkpoints are disabled for the rest of this session";
      throw new CheckpointGuardError(store.disabled);
    }
    lines.push(pattern + suffix);
  }
  return lines;
}

function writeExclude(store: CheckpointStore): void {
  const lines = [".git", ...SECRET_EXCLUDES, ...ancestorGitignores(store.cwd)];
  if (store.legacy) lines.push(...exactExcludeLines(store));
  const file = join(store.gitDir, "info", "exclude");
  const text = `${lines.join("\n")}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  atomicWriteFileSync(file, text, { mode: 0o600 });
}

function writeSessionExcludeFile(store: CheckpointStore, excludesFile: string): void {
  const lines = exactExcludeLines(store);
  atomicWriteFileSync(excludesFile, lines.length > 0 ? `${lines.join("\n")}\n` : "", { mode: 0o600 });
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

async function ensureRepo(store: CheckpointStore): Promise<void> {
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
    if (!existsSync(attrFile) || readFileSync(attrFile, "utf8") !== ATTRIBUTES) {
      atomicWriteFileSync(attrFile, ATTRIBUTES, { mode: 0o600 });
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

/** Parallel `lstat` calls of the size guard. */
const STAT_CONCURRENCY = 64;

async function resolveRef(store: CheckpointStore, ref: string): Promise<string | undefined> {
  try {
    const out = (await runGit(store, ["rev-parse", "--verify", "-q", ref])).trim();
    return out === "" ? undefined : out;
  } catch {
    return undefined;
  }
}

async function withTempIndex<T>(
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
  try {
    if (seedRef !== undefined) {
      await runGit(store, ["read-tree", seedRef], undefined, { indexFile });
    }
    writeSessionExcludeFile(store, excludesFile);
    return await work({ indexFile, excludesFile });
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
  await removeFromIndex(store, unstorable, opts);
  return { ok: true };
}

export async function checkWorkspaceSize(store: CheckpointStore): Promise<GuardVerdict> {
  await ensureRepo(store);
  const currentRef = await resolveRef(store, store.ref);
  return withTempIndex(store, currentRef, (opts) => checkWorkspaceSizeWith(store, opts));
}

const sessionQueue = new Map<string, Promise<unknown>>();
const queueKey = (store: CheckpointStore): string => `${store.gitDir}\0${store.ref}`;

/** Runs `work` alone for this session on the shadow repo; parallel sessions never block each other. */
function exclusive<T>(store: CheckpointStore, work: () => Promise<T>): Promise<T> {
  const key = queueKey(store);
  const run = (sessionQueue.get(key) ?? Promise.resolve()).then(work);
  sessionQueue.set(
    key,
    run.catch(() => {}),
  );
  return run;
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
async function stageWorktreeWith(store: CheckpointStore, opts: GitRunOptions): Promise<void> {
  removeStaleLock(store, opts.indexFile);
  const verdict = await checkWorkspaceSizeWith(store, opts);
  if (!verdict.ok) {
    store.disabled = `${verdict.reason}; checkpoints are disabled for the rest of this session`;
    throw new CheckpointGuardError(store.disabled);
  }
  await runGit(store, ["add", "-A"], undefined, opts);
}

const writeTree = async (store: CheckpointStore, opts?: GitRunOptions): Promise<string> =>
  (await runGit(store, ["write-tree"], undefined, opts)).trim();

/** Counts paths that exist in the worktree but are ignored (never snapshotted, never restored), bounded. */
async function countIgnored(store: CheckpointStore, opts?: GitRunOptions): Promise<number> {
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

const META_DIR = "karsa-meta";
/** Longest unstored list kept with a snapshot; beyond it the list counts as unknown. */
const MAX_UNSTORED = 20_000;

/** Kept next to a snapshot commit: what it could not store, and what may not be the agent's. */
interface SnapshotMeta {
  unstored?: string[];
  late?: string[];
}

const metaPath = (store: CheckpointStore, commit: string): string => join(store.gitDir, META_DIR, `${commit}.json`);

function writeMeta(store: CheckpointStore, commit: string, meta: SnapshotMeta): void {
  mkdirSync(join(store.gitDir, META_DIR), { recursive: true, mode: 0o700 });
  atomicWriteFileSync(metaPath(store, commit), JSON.stringify(meta), { mode: 0o600 });
}

function readMeta(store: CheckpointStore, commit: string): SnapshotMeta {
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

async function writeCommit(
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

interface CommitOptions {
  /** For the safety commit before a restore: nothing to save, nothing committed. */
  onlyIfChanged?: boolean;
  /** End-of-turn snapshot: changes written after this time (ms) are not taken for the agent's. */
  cutoffMs?: number;
}

/**
 * Snapshots the worktree. Every prompt is committed, changed or not, so `/undo` can tell which
 * state each prompt started from.
 */
export function takeCheckpoint(store: CheckpointStore, label: string, opts: CommitOptions = {}): Promise<string | undefined> {
  return exclusive(store, () => commitCheckpoint(store, label, opts));
}

async function commitCheckpoint(store: CheckpointStore, label: string, opts: CommitOptions): Promise<string | undefined> {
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
async function readTreeRef(store: CheckpointStore, tree: string): Promise<TreeRef> {
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [path, entry] of await readTreeEntries(store, tree)) out[path] = `${entry.mode}:${entry.sha}`;
  return out;
}

function safeWorktreeTarget(cwd: string, relPath: string): string | undefined {
  if (relPath === "" || relPath.includes("\0") || isAbsolute(relPath)) return undefined;
  const rootReal = realExistingSync(cwd) ?? resolve(cwd);
  const abs = resolve(rootReal, relPath);
  const rel = relative(rootReal, abs);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  // Ensure parent directories inside the worktree do not escape via symlinks.
  const parentReal = realExistingSync(dirname(abs));
  if (parentReal === undefined) return undefined;
  const parentRel = relative(rootReal, parentReal);
  if (parentRel.startsWith("..") || isAbsolute(parentRel)) return undefined;
  return join(parentReal, rel.split(/[\\/]/).at(-1)!);
}

function checkHeadMoved(store: CheckpointStore, target: CheckpointInfo): { from: string; to: string } | undefined {
  if (target.worktreeHead === undefined) return undefined;
  const nowHead = readWorktreeHead(store.cwd);
  if (nowHead === undefined || nowHead === target.worktreeHead) return undefined;
  return { from: target.worktreeHead, to: nowHead };
}

/** Label suffix of an `/undo` that left conflicts, so `/undo force` goes to the same prompt again. */
const PARTIAL_MARK = " [partial]";

const snapshotKind = (label: string): SnapshotKind =>
  isPromptLabel(label) ? "prompt" : isAfterPromptLabel(label) ? "after" : label.startsWith("undo to ") ? "undo" : "other";

const REDO_PREFIX = "redo of ";

/** A redone restore and its redo cancel out: neither is a step the planners should see. */
function withoutRedone(all: CheckpointInfo[]): CheckpointInfo[] {
  const redone = new Set(all.flatMap((c) => (c.label.startsWith(REDO_PREFIX) ? [c.label.slice(REDO_PREFIX.length)] : [])));
  return redone.size === 0 ? all : all.filter((c) => !redone.has(c.ref) && !c.label.startsWith(REDO_PREFIX));
}

/** The `after prompt N` snapshot of the prompt checkpoint `target`, when the turn's end was taken. */
export function pairedAfter(all: readonly CheckpointInfo[], target: CheckpointInfo): CheckpointInfo | undefined {
  const idx = all.findIndex((c) => c.ref === target.ref);
  for (let i = idx - 1; i >= 0; i--) {
    const item = all[i]!;
    if (item.label === `after ${target.label}`) return item;
    if (item.label.startsWith("undo to ") || isPromptLabel(item.label)) break;
  }
  return undefined;
}

/** The closest prompt checkpoint taken after `target`. */
function nextPromptAfter(all: readonly CheckpointInfo[], target: CheckpointInfo): CheckpointInfo | undefined {
  return all.slice(0, all.findIndex((c) => c.ref === target.ref)).findLast((c) => isPromptLabel(c.label));
}

export class MissingEndSnapshotError extends Error {
  constructor(label: string) {
    super(
      `checkpoint "${label}" has no end-of-turn snapshot (Karsa was closed or crashed before it could be taken), ` +
        `so the agent's changes cannot be told apart from yours. Nothing was changed. "/undo all --preview" shows ` +
        `what restoring the whole workspace to before that prompt would do; "/undo all" does it (your later edits are reverted too).`,
    );
    this.name = "MissingEndSnapshotError";
  }
}

/** The tree of the worktree as it is now. */
async function currentTreeOf(store: CheckpointStore): Promise<string> {
  const parent = await resolveRef(store, store.ref);
  return withTempIndex(store, parent, async (gitOpts) => {
    await stageWorktreeWith(store, gitOpts);
    return writeTree(store, gitOpts);
  });
}

export interface RestoreOptions {
  mode?: UndoMode;
  /** `turn` (default, `/undo`): only that prompt's changes. `since`: every turn from it on (`/rewind files`). */
  scope?: "turn" | "since";
}

async function planRestore(
  store: CheckpointStore,
  target: CheckpointInfo,
  opts: RestoreOptions,
): Promise<{ plan: UndoPlan; current: TreeRef }> {
  const currentTree = await currentTreeOf(store);
  const current = await readTreeRef(store, currentTree);
  const trees = new Map<string, TreeRef>();
  const snapshot = async (c: CheckpointInfo): Promise<Snapshot> => {
    let files = trees.get(c.tree);
    if (!files) trees.set(c.tree, (files = await readTreeRef(store, c.tree)));
    const meta = readMeta(store, c.ref);
    return { kind: snapshotKind(c.label), files, unstored: meta.unstored, late: new Set(meta.late) };
  };
  if (opts.mode === "all") return { plan: planFullRestore(await snapshot(target), current), current };

  const all = withoutRedone(await listCheckpoints(store, 10_000));
  const at = all.findIndex((c) => c.ref === target.ref);
  if (at < 0) throw new Error(`checkpoint "${target.ref}" not found`);
  const since = opts.scope === "since";
  const after = pairedAfter(all, target);
  const commits = since ? all.slice(0, at + 1).reverse() : after ? [target, after] : [target];
  const chain: Snapshot[] = [];
  for (const [i, c] of commits.entries()) {
    const start = await snapshot(c);
    chain.push(start);
    if (start.kind !== "prompt" || commits[i + 1]?.label === `after ${c.label}`) continue;
    // No end snapshot: harmless only when nothing changed before the next prompt.
    const next = nextPromptAfter(all, c);
    if ((next?.tree ?? currentTree) !== c.tree) throw new MissingEndSnapshotError(c.label);
    chain.push({ ...start, kind: "after" });
  }
  return { plan: planAgentUndo(chain, current, (path) => isFileThere(store, path)), current };
}

/** Is there a file at `path` of the worktree, stored or not? */
function isFileThere(store: CheckpointStore, path: string): boolean {
  try {
    // A folder there is not a file of the user's: applying removes it when it is empty.
    return !lstatSync(join(store.cwd, path)).isDirectory();
  } catch {
    return false;
  }
}

/** Folders that held only removed files go with them, as git does; the first one with content stays. */
function removeEmptyParents(root: string, abs: string): void {
  for (let dir = dirname(abs); relative(root, dir) !== "" && !relative(root, dir).startsWith(".."); dir = dirname(dir)) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

async function writeStored(store: CheckpointStore, abs: string, stored: string): Promise<void> {
  const [mode = "", sha = ""] = stored.split(":");
  const data = await runGitBuffer(store, ["cat-file", "blob", sha]);
  mkdirSync(dirname(abs), { recursive: true });
  try {
    const info = lstatSync(abs);
    if (info.isSymbolicLink() || mode === "120000") rmSync(abs, { force: true });
    else if (info.isDirectory()) rmdirSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (mode === "120000") symlinkSync(data.toString("utf8"), abs);
  else await atomicWriteFile(abs, data, { mode: mode === "100755" ? 0o755 : 0o644, forceMode: mode === "100755" });
}

/** Restores `target` completely (`/undo all`): safety-commit, then make the worktree what it stored. */
export async function restoreCheckpoint(store: CheckpointStore, target: CheckpointInfo): Promise<RestoreResult> {
  const r = await restoreCheckpointPlanned(store, target, { mode: "all" });
  return {
    target,
    ...(r.safetyRef !== undefined ? { safetyRef: r.safetyRef } : {}),
    removedUntracked: r.removedUntracked,
    ignoredNotRestored: r.ignoredNotRestored,
  };
}

/**
 * Restores `target`: only the agent's changes (`safe`, skipping conflicts; `force`, overwriting them),
 * or everything it stored (`all`). A preview returns exactly the files applying would change.
 */
export function restoreCheckpointPlanned(
  store: CheckpointStore,
  target: CheckpointInfo,
  opts: RestoreOptions & { preview?: boolean } = {},
): Promise<PlannedUndoResult> {
  return exclusive(store, () => restorePlanned(store, target, opts));
}

async function restorePlanned(
  store: CheckpointStore,
  target: CheckpointInfo,
  opts: RestoreOptions & { preview?: boolean },
): Promise<PlannedUndoResult> {
  const mode: UndoMode = opts.mode ?? "safe";
  const headMoved = checkHeadMoved(store, target);
  const { plan, current } = await planRestore(store, target, opts);
  const force = mode === "force";
  const restore = force ? [...plan.restore, ...plan.conflicts.filter((p) => plan.content.has(p))].sort() : plan.restore;
  const remove = force ? [...plan.remove, ...plan.conflicts.filter((p) => !plan.content.has(p))].sort() : plan.remove;
  const result: PlannedUndoResult = {
    target,
    mode,
    applied: false,
    restoredFiles: [],
    removedFiles: [],
    conflicts: force ? [] : [...plan.conflicts],
    keptFiles: plan.kept,
    ignoredNotRestored: 0,
    removedUntracked: 0,
    ...(headMoved !== undefined ? { headMoved } : {}),
  };
  if (opts.preview === true) return { ...result, restoredFiles: restore, removedFiles: remove, removedUntracked: remove.length };
  if (restore.length === 0 && remove.length === 0 && mode !== "all") return result;

  // On disk but in no snapshot: whatever replaces these cannot be taken back.
  const unstored = new Set([...restore, ...remove].filter((p) => current[p] === undefined && isFileThere(store, p)));
  const safetyRef = await commitCheckpoint(store, "pre-undo safety", { onlyIfChanged: true });
  if (safetyRef !== undefined) result.safetyRef = safetyRef;
  const root = realExistingSync(store.cwd) ?? resolve(store.cwd);
  for (const path of remove) {
    const abs = safeWorktreeTarget(store.cwd, path);
    if (abs === undefined) continue;
    rmSync(abs, { force: true });
    removeEmptyParents(root, abs);
    result.removedFiles.push(path);
  }
  for (const path of restore) {
    const abs = safeWorktreeTarget(store.cwd, path);
    if (abs === undefined) continue;
    try {
      await writeStored(store, abs, plan.content.get(path)!);
      result.restoredFiles.push(path);
    } catch {
      // Something is in the way (a folder with the user's files): left as it is, and said so.
      result.conflicts.push(path);
    }
  }
  result.removedUntracked = result.removedFiles.length;
  result.applied = mode === "all" || result.restoredFiles.length > 0 || result.removedFiles.length > 0;
  if (!result.applied) return result;

  const parent = await resolveRef(store, store.ref);
  result.ignoredNotRestored = await withTempIndex(store, parent, async (gitOpts) => {
    await stageWorktreeWith(store, gitOpts);
    const tree = await writeTree(store, gitOpts);
    const partial = result.conflicts.length > 0 ? PARTIAL_MARK : "";
    const after = await readTreeRef(store, tree);
    const cursor = await resolveRef(store, store.undoCursorRef);
    const commit = await writeCommit(
      store,
      tree,
      parent,
      `undo to ${target.label} (${target.ref.slice(0, 8)})${partial}`,
      readWorktreeHead(store.cwd),
    );
    const changes = [...result.removedFiles, ...result.restoredFiles].map((path) => ({
      path,
      before: current[path],
      after: after[path],
      unstored: unstored.has(path),
    }));
    result.record = { commit, changes, cursor };
    // Remember where we went so the next /undo walks further back instead of toggling.
    await setUndoCursor(store, target.ref);
    return countIgnored(store, gitOpts);
  });
  return result;
}

/** Points `/undo`'s cursor at `ref`, or drops it. Optimisation only: a failure is not one of the restore. */
async function setUndoCursor(store: CheckpointStore, ref: string | undefined): Promise<void> {
  try {
    removeStaleLock(store, join(store.gitDir, store.undoCursorRef));
    await runGit(store, ref === undefined ? ["update-ref", "-d", store.undoCursorRef] : ["update-ref", store.undoCursorRef, ref]);
  } catch {
    // The next /undo starts from the newest prompt.
  }
}

/**
 * Takes a restore back (`/rewind redo`), with the rule of `/undo`: a file that is no longer as the
 * restore left it was changed by someone since, so it is left alone and named.
 */
export function redoRestore(store: CheckpointStore, record: RestoreRecord): Promise<RedoResult> {
  return exclusive(store, async () => {
    const current = await readTreeRef(store, await currentTreeOf(store));
    const result: RedoResult = { restoredFiles: [], removedFiles: [], conflicts: [], lostFiles: [] };
    const apply: RestoreRecord["changes"] = [];
    for (const change of record.changes) {
      const { path, before, after } = change;
      if (change.unstored) {
        result.lostFiles.push(path);
        continue;
      }
      const now = current[path];
      const untracked = now === undefined && isFileThere(store, path);
      if (!untracked && now === before) continue; // already as it was
      if (untracked || now !== after) result.conflicts.push(path);
      else apply.push(change);
    }
    const root = realExistingSync(store.cwd) ?? resolve(store.cwd);
    // Removals first: a file may have to make room for a folder, and the other way round.
    apply.sort((a, b) => Number(a.before !== undefined) - Number(b.before !== undefined));
    for (const { path, before } of apply) {
      const abs = safeWorktreeTarget(store.cwd, path);
      try {
        if (abs === undefined) throw new Error("outside the workspace");
        if (before === undefined) {
          rmSync(abs, { force: true });
          removeEmptyParents(root, abs);
          result.removedFiles.push(path);
        } else {
          await writeStored(store, abs, before);
          result.restoredFiles.push(path);
        }
      } catch {
        result.conflicts.push(path);
      }
    }
    for (const list of Object.values(result)) list.sort();
    if (result.restoredFiles.length === 0 && result.removedFiles.length === 0) return result;

    // Written down, so later plans take the restore and its redo for what they are: nothing.
    const parent = await resolveRef(store, store.ref);
    await withTempIndex(store, parent, async (gitOpts) => {
      await stageWorktreeWith(store, gitOpts);
      const tree = await writeTree(store, gitOpts);
      await writeCommit(store, tree, parent, `${REDO_PREFIX}${record.commit}`, readWorktreeHead(store.cwd));
    });
    await setUndoCursor(store, record.cursor);
    return result;
  });
}

export const isPromptLabel = (label: string): boolean => /^prompt \d+/.test(label);
export const isAfterPromptLabel = (label: string): boolean => /^after prompt \d+/.test(label);

export function promptNumberOf(label: string): number | undefined {
  const m = /^(?:after )?prompt (\d+)/.exec(label);
  return m?.[1] !== undefined ? Number(m[1]) : undefined;
}

/** Highest N among `prompt N` labels, so a resumed session keeps numbering without collisions. */
export async function lastPromptNumber(store: CheckpointStore): Promise<number> {
  let max = 0;
  for (const c of await listCheckpoints(store, 10_000)) {
    const n = promptNumberOf(c.label);
    if (n !== undefined) max = Math.max(max, n);
  }
  return max;
}

/**
 * The target for `/undo`: the newest prompt checkpoint whose turn changed something (or whose end is
 * unknown and differs from what came next), or `undefined` when there is none. Right after an undo
 * (no prompt since), walks strictly past the restored cursor, except that `force` after an undo that
 * left conflicts goes to the same prompt again.
 */
export async function undoTarget(store: CheckpointStore, opts: { mode?: UndoMode } = {}): Promise<CheckpointInfo | undefined> {
  const all = withoutRedone(await listCheckpoints(store, 1000));
  const prompts = all.filter((c) => isPromptLabel(c.label));
  if (prompts.length === 0) return undefined;
  const current = await exclusive(store, () => currentTreeOf(store));
  let from = 0;
  // The cursor is only meaningful while no prompt checkpoint was taken after the last undo.
  const lastUndo = all.findIndex((c) => c.label.startsWith("undo to "));
  if (lastUndo >= 0 && !all.slice(0, lastUndo).some((c) => isPromptLabel(c.label))) {
    const cursor = await resolveRef(store, store.undoCursorRef);
    const cursorIdx = cursor !== undefined ? prompts.findIndex((c) => c.ref === cursor) : -1;
    if (cursorIdx >= 0 && opts.mode === "force" && all[lastUndo]!.label.endsWith(PARTIAL_MARK)) return prompts[cursorIdx];
    from = cursorIdx >= 0 ? cursorIdx + 1 : 0;
  }
  for (const c of prompts.slice(from)) {
    const end = pairedAfter(all, c) ?? nextPromptAfter(all, c);
    if (c.tree !== (end?.tree ?? current)) return c;
  }
  return undefined;
}

export interface DiffFile {
  path: string;
  added: number;
  removed: number;
}

export interface WorkspaceDiff {
  files: DiffFile[];
  /** The patch, at most `maxLines` lines; empty when `maxLines` is 0. */
  patch: string[];
  /** Files whose patch is missing or cut short. */
  cutFiles: string[];
}

/** Longest patch line kept; the rest of it is dropped. */
const DIFF_LINE_CHARS = 500;
const DIFF_PATCH_BYTES = 64 * 1024;

const DIFF_ARGS = ["diff", "--cached", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv"];

/**
 * What differs between checkpoint `base` and the worktree now, untracked files included. Only the
 * shadow index changes. Secret files are never listed, not even ones an older snapshot holds.
 */
export function diffWorkspace(store: CheckpointStore, base: string, maxLines: number): Promise<WorkspaceDiff> {
  return exclusive(store, async () => {
    const parent = await resolveRef(store, store.ref);
    return withTempIndex(store, parent, async (gitOpts) => {
      await stageWorktreeWith(store, gitOpts);
      const files: DiffFile[] = [];
      const hidden: string[] = [];
      // `added<TAB>removed<TAB>path<NUL>`; a binary file has `-` for both counts.
      for (const entry of (await runGit(store, [...DIFF_ARGS, "--numstat", "-z", base], undefined, gitOpts)).split("\0")) {
        const [added, removed, ...rest] = entry.split("\t");
        const path = rest.join("\t");
        if (path === "") continue;
        if (isSecretPath(path)) hidden.push(path);
        else files.push({ path, added: Number(added) || 0, removed: Number(removed) || 0 });
      }
      if (maxLines === 0 || files.length === 0) return { files, patch: [], cutFiles: [] };
      let text = "";
      let lines = 0;
      let full = false;
      const exclude = hidden.map((path) => `:(top,exclude,literal)${path}`);
      await gitBounded(
        store,
        [...DIFF_ARGS, base, "--", ":/", ...exclude],
        60_000,
        (chunk) => {
          text += chunk;
          for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) lines++;
          full = lines > maxLines || text.length > DIFF_PATCH_BYTES;
          return full;
        },
        gitOpts,
      );
      const all = text.slice(0, DIFF_PATCH_BYTES).split("\n");
      if (all.at(-1) === "") all.pop();
      const cut = full || all.length > maxLines;
      const patch = all.slice(0, maxLines).map((line) => (line.length > DIFF_LINE_CHARS ? `${line.slice(0, DIFF_LINE_CHARS)}…` : line));
      // Patch and numstat list the files in the same order, so the last file begun is the cut one.
      const begun = patch.filter((line) => line.startsWith("diff --git ")).length;
      return { files, patch, cutFiles: cut ? files.slice(Math.max(0, begun - 1)).map((f) => f.path) : [] };
    });
  });
}
