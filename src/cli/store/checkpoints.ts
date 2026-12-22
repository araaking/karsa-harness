// Shadow-git checkpoints: per-session snapshots of the worktree in a SEPARATE git repository
// under `<home>/checkpoints/<sessionId>/` (the user's own .git is never touched). The wiring
// layer takes one at the start of every prompt (`Hooks.onPromptStart`, enabled in `chat` where
// `/undo` is exposed); `/undo` restores the state before the last prompt linearly on the branch:
// a safety checkpoint of the current state is committed first, then the target tree is reset
// into the index/worktree without detaching HEAD. Only files that checkpoint holds are removed.

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkpointsDir } from "../../config";
import { isSecretPath } from "../../core";
import { findGitRoot } from "../../prompt";
import { CHECKPOINT_LIMITS, gitBounded, removeStaleLock, runGit, runGitInit, runningGit } from "./checkpoint-git";

export { CHECKPOINT_LIMITS };

export interface CheckpointStore {
  /** The shadow git dir. */
  gitDir: string;
  /** The worktree being snapshotted (the session cwd). */
  cwd: string;
  sessionId: string;
  /** Overrides for {@link CHECKPOINT_LIMITS} (and the per-command git timeout). */
  limits?: Partial<{ maxFiles: number; maxBytes: number; staleLockMs: number; gitTimeoutMs: number }>;
  /** Set once the guard disabled checkpoints for the rest of the session; holds the reason. */
  disabled?: string;
  /** Environment git starts from (`GIT_*` is stripped). Default: the process environment. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Nested git repositories below the worktree (relative, `/`): never snapshotted, git never runs in them. */
  nested: Set<string>;
  /** Secret-looking files seen in the worktree (relative, `/`): never stored. */
  secrets: Set<string>;
}

export type GuardVerdict = { ok: true } | { ok: false; reason: string };

/** Thrown once by `takeCheckpoint` when the guard disables checkpoints; later calls are silent no-ops. */
export class CheckpointGuardError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "CheckpointGuardError";
  }
}

const limitOf = (store: CheckpointStore, key: "maxFiles" | "maxBytes" | "staleLockMs"): number =>
  store.limits?.[key] ?? CHECKPOINT_LIMITS[key];

export interface CheckpointInfo {
  ref: string;
  /** The git tree of the snapshot: two checkpoints of the same content share it. */
  tree: string;
  label: string;
  time: number;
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

function sanitizeId(sessionId: string): string {
  // No dots or slashes: prevents `.` and `..` traversal under `<home>/checkpoints/`.
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
}

export function createCheckpointStore(home: string, sessionId: string, cwd: string): CheckpointStore {
  // `git init <dir>` creates `<dir>/.git`, so the git dir is that child.
  const base = resolve(checkpointsDir(home));
  const dir = resolve(base, sanitizeId(sessionId));
  const rel = relative(base, dir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`invalid checkpoint sessionId "${sessionId}"`);
  }
  return { gitDir: join(dir, ".git"), cwd, sessionId, nested: new Set(), secrets: new Set() };
}

export function deleteCheckpoints(home: string, sessionId: string): void {
  const base = resolve(checkpointsDir(home));
  const dir = resolve(base, sanitizeId(sessionId));
  const rel = relative(base, dir);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // best effort cleanup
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
        for (const raw of readFileSync(gi, "utf8").split("\n")) {
          const line = raw.trim();
          if (line !== "" && !line.startsWith("#") && !line.startsWith("!")) {
            // Root/parent unanchored patterns apply inside child cwds as well.
            if (!line.startsWith("/")) patterns.push(line);
          }
        }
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

function writeExclude(store: CheckpointStore): void {
  const exact = [...[...store.nested].map((dir) => [dir, "/"] as const), ...[...store.secrets].map((f) => [f, ""] as const)];
  const lines = [".git", ...SECRET_EXCLUDES, ...ancestorGitignores(store.cwd)];
  for (const [path, suffix] of exact) {
    const pattern = excludePattern(path);
    if (pattern === undefined) {
      store.disabled = "a nested repository or secret file has a line break in its name; checkpoints are disabled for the rest of this session";
      throw new CheckpointGuardError(store.disabled);
    }
    lines.push(pattern + suffix);
  }
  const file = join(store.gitDir, "info", "exclude");
  const text = `${lines.join("\n")}\n`;
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  writeFileSync(file, text, "utf8");
}

const repoReadyFor = new Set<string>();

async function ensureRepo(store: CheckpointStore): Promise<void> {
  if (repoReadyFor.has(store.gitDir) && existsSync(join(store.gitDir, "HEAD"))) return;
  const sessionFolder = dirname(store.gitDir);
  mkdirSync(sessionFolder, { recursive: true, mode: 0o700 });
  // Owner only, also for folders an earlier version created with the umask's mode.
  for (const folder of [dirname(sessionFolder), sessionFolder]) chmodSync(folder, 0o700);
  if (!existsSync(join(store.gitDir, "HEAD"))) await runGitInit(store, sessionFolder);
  mkdirSync(join(store.gitDir, "info"), { recursive: true });
  writeFileSync(join(store.gitDir, "info", "attributes"), ATTRIBUTES, "utf8");
  writeExclude(store);
  repoReadyFor.add(store.gitDir);
}

/** Parallel `lstat` calls of the size guard. */
const STAT_CONCURRENCY = 64;

async function removeFromIndex(store: CheckpointStore, paths: readonly string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 100) {
    await runGit(store, ["update-index", "--force-remove", "--", ...paths.slice(i, i + 100)]);
  }
}

/**
 * Lists what git would snapshot (tracked + untracked, after ignore rules) and, on the way:
 * excludes nested repositories (git would run inside them and obey THEIR config) and secret files,
 * then applies the circuit breaker on the number and size of the files left, stopping at the first
 * limit crossed so a huge folder (`$HOME`, a monorepo without .gitignore) costs a bounded scan.
 */
export async function checkWorkspaceSize(store: CheckpointStore): Promise<GuardVerdict> {
  await ensureRepo(store);
  for (const dir of store.nested) if (!existsSync(join(store.cwd, dir, ".git"))) store.nested.delete(dir);
  for (const file of store.secrets) {
    try {
      lstatSync(join(store.cwd, file));
    } catch {
      store.secrets.delete(file);
    }
  }
  writeExclude(store);

  const maxFiles = limitOf(store, "maxFiles");
  const maxBytes = limitOf(store, "maxBytes");
  const names: string[] = [];
  let rest = "";
  const take = (name: string): boolean => {
    if (name !== "") names.push(name);
    return names.length > maxFiles;
  };
  await gitBounded(store, ["ls-files", "-z", "-c", "-o", "--exclude-standard"], 60_000, (chunk) => {
    const parts = (rest + chunk).split("\0");
    rest = parts.pop() ?? "";
    return parts.some(take);
  });
  if (rest !== "") take(rest);
  if (names.length > maxFiles) return { ok: false, reason: `the workspace has more than ${maxFiles} files` };

  let bytes = 0;
  const unstorable: string[] = [];
  const inspect = async (name: string): Promise<void> => {
    // An untracked nested repository is listed as `dir/`, a stored one (gitlink) as `dir`.
    if (name.endsWith("/")) {
      store.nested.add(name.slice(0, -1));
      return;
    }
    let size = 0;
    try {
      const info = await lstat(join(store.cwd, name));
      if (info.isDirectory()) {
        unstorable.push(name);
        if (existsSync(join(store.cwd, name, ".git"))) store.nested.add(name);
        return;
      }
      size = info.size;
    } catch {
      // deleted meanwhile: counts as a file, not bytes
    }
    if (isSecretPath(name)) {
      store.secrets.add(name);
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
  writeExclude(store);
  await removeFromIndex(store, unstorable);
  return { ok: true };
}

const repoQueue = new Map<string, Promise<unknown>>();

/** Runs `work` alone on the shadow repo: a diff may run while the next prompt's snapshot starts. */
function exclusive<T>(store: CheckpointStore, work: () => Promise<T>): Promise<T> {
  const run = (repoQueue.get(store.gitDir) ?? Promise.resolve()).then(work);
  repoQueue.set(
    store.gitDir,
    run.catch(() => {}),
  );
  return run;
}

/** Resolves when nothing is queued on the shadow repo and no git process of it is running. */
export async function repoIdle(store: CheckpointStore): Promise<void> {
  let settled: Promise<unknown> | undefined;
  for (;;) {
    const tail = repoQueue.get(store.gitDir);
    const processes = runningGit(store);
    if (tail === settled && processes.length === 0) return;
    await Promise.all([tail, ...processes]);
    settled = tail;
  }
}

/** Brings the shadow index up to date with the worktree; throws once the guard refuses it. */
async function stageWorktree(store: CheckpointStore): Promise<void> {
  await ensureRepo(store);
  removeStaleLock(store);
  const verdict = await checkWorkspaceSize(store);
  if (!verdict.ok) {
    store.disabled = `${verdict.reason}; checkpoints are disabled for the rest of this session`;
    throw new CheckpointGuardError(store.disabled);
  }
  await runGit(store, ["add", "-A"]);
}

const writeTree = async (store: CheckpointStore): Promise<string> => (await runGit(store, ["write-tree"])).trim();

/** Counts paths that exist in the worktree but are ignored (never snapshotted, never restored), bounded. */
async function countIgnored(store: CheckpointStore): Promise<number> {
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
    );
    if (rest !== "") take(rest);
  } catch {
    // informational only
  }
  return count;
}

/**
 * Snapshots the worktree. Every prompt is committed, changed or not, so `/undo` can tell which
 * state each prompt started from; `onlyIfChanged` is for the safety commit before a restore.
 */
export function takeCheckpoint(
  store: CheckpointStore,
  label: string,
  opts: { onlyIfChanged?: boolean } = {},
): Promise<string | undefined> {
  return exclusive(store, () => commitCheckpoint(store, label, opts));
}

async function commitCheckpoint(
  store: CheckpointStore,
  label: string,
  opts: { onlyIfChanged?: boolean },
): Promise<string | undefined> {
  if (store.disabled !== undefined) return undefined;
  await stageWorktree(store);
  if (opts.onlyIfChanged === true) {
    const head = (await listCheckpoints(store, 1))[0];
    if (head?.tree === (await writeTree(store))) return undefined;
  }
  await runGit(store, ["commit", "-q", "--no-verify", "--allow-empty", "-m", label]);
  return (await runGit(store, ["rev-parse", "HEAD"])).trim();
}

export async function listCheckpoints(store: CheckpointStore, limit = 100): Promise<CheckpointInfo[]> {
  await ensureRepo(store);
  let out: string;
  try {
    out = await runGit(store, ["log", `--format=%H%x09%T%x09%ct%x09%s`, `-${limit}`]);
  } catch {
    return []; // unborn HEAD: no checkpoints yet
  }
  return out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const [ref = "", tree = "", ct = "0", ...rest] = l.split("\t");
      return { ref, tree, label: rest.join("\t"), time: Number(ct) * 1000 };
    });
}

/** Remembers what is at `path` now; the returned function puts exactly that back. */
function saveFile(path: string): () => void {
  let before: { link: string } | { data: Buffer; mode: number } | undefined;
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) before = { link: readlinkSync(path) };
    else if (info.isFile()) before = { data: readFileSync(path), mode: info.mode & 0o777 };
    else return () => {};
  } catch {
    before = undefined;
  }
  return () => {
    rmSync(path, { force: true });
    if (before === undefined) return;
    mkdirSync(dirname(path), { recursive: true });
    if ("link" in before) symlinkSync(before.link, path);
    else writeFileSync(path, before.data, { mode: before.mode });
  };
}

/** Restores `target` linearly on the branch: safety-commit the current state, then reset the tree to `target`. */
export function restoreCheckpoint(store: CheckpointStore, target: CheckpointInfo): Promise<RestoreResult> {
  return exclusive(store, () => restore(store, target));
}

async function restore(store: CheckpointStore, target: CheckpointInfo): Promise<RestoreResult> {
  const safetyRef = await commitCheckpoint(store, "pre-undo safety", { onlyIfChanged: true });
  let removed = 0;
  try {
    const headRef = (await runGit(store, ["rev-parse", "HEAD"])).trim();
    const added = await runGit(store, ["diff", "--name-only", "-z", "--diff-filter=A", target.ref, headRef]);
    removed = added.split("\0").filter((n) => n !== "").length;
  } catch {
    // ignore count fallback
  }
  // `read-tree --reset -u` updates the index + worktree to `target.ref` WITHOUT detaching HEAD,
  // keeping `pre-undo safety` and all checkpoints reachable on the branch history.
  // A snapshot taken by an earlier version may hold secrets or gitlinks: the files on disk win.
  const targetSecrets = (await runGit(store, ["ls-tree", "-r", "-z", "--name-only", target.ref]))
    .split("\0")
    .filter((name) => name !== "" && isSecretPath(name));
  const keep = targetSecrets.map((name) => saveFile(join(store.cwd, name)));
  try {
    await runGit(store, ["read-tree", "--reset", "-u", target.ref]);
  } finally {
    for (const restore of keep) restore();
  }
  const gitlinks = (await runGit(store, ["ls-files", "-s", "-z"]))
    .split("\0")
    .filter((line) => line.startsWith("160000 "))
    .map((line) => line.slice(line.indexOf("\t") + 1));
  await removeFromIndex(store, [...gitlinks, ...targetSecrets]);
  // Everything the safety checkpoint holds is gone from disk by now. What is still untracked was
  // ignored until this restore brought an older .gitignore back: no copy of it exists, so it stays.
  await runGit(store, [
    "commit",
    "-q",
    "--no-verify",
    "--allow-empty",
    "-m",
    `undo to ${target.label} (${target.ref.slice(0, 8)})`,
  ]);
  // Remember where we went so the next /undo walks further back instead of toggling.
  try {
    await runGit(store, ["update-ref", UNDO_CURSOR_REF, target.ref]);
  } catch {
    // the cursor is an optimisation of the walk; a failure only degrades to the old target rule
  }
  const ignoredNotRestored = await countIgnored(store);
  return {
    target,
    ...(safetyRef !== undefined ? { safetyRef } : {}),
    removedUntracked: removed,
    ignoredNotRestored,
  };
}

/** Ref (inside the shadow repo) naming the checkpoint the last `/undo` restored. */
export const UNDO_CURSOR_REF = "refs/karsa/undo-cursor";

export const isPromptLabel = (label: string): boolean => /^prompt \d+/.test(label);

/** Highest N among `prompt N` labels, so a resumed session keeps numbering without collisions. */
export async function lastPromptNumber(store: CheckpointStore): Promise<number> {
  let max = 0;
  for (const c of await listCheckpoints(store, 10_000)) {
    const m = /^prompt (\d+)/.exec(c.label);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

/**
 * The target for `/undo`: the newest prompt checkpoint whose content differs from the worktree,
 * or `undefined` when there is none. Right after an undo (no prompt since) the walk starts at the
 * checkpoint that was restored (`refs/karsa/undo-cursor`), so repeated /undo goes further back
 * instead of redoing. A prompt that changed nothing has the same content and is skipped.
 */
export async function undoTarget(store: CheckpointStore): Promise<CheckpointInfo | undefined> {
  const all = await listCheckpoints(store, 1000);
  const prompts = all.filter((c) => isPromptLabel(c.label));
  if (prompts.length === 0) return undefined;
  const current = await exclusive(store, async () => {
    await stageWorktree(store);
    return writeTree(store);
  });
  let from = 0;
  // The cursor is only meaningful while no prompt checkpoint was taken after the last undo.
  const lastUndo = all.findIndex((c) => c.label.startsWith("undo to "));
  if (lastUndo >= 0 && !all.slice(0, lastUndo).some((c) => isPromptLabel(c.label))) {
    let cursor = "";
    try {
      cursor = (await runGit(store, ["rev-parse", "--verify", "-q", UNDO_CURSOR_REF])).trim();
    } catch {
      cursor = "";
    }
    from = Math.max(0, prompts.findIndex((c) => c.ref === cursor));
  }
  return prompts.slice(from).find((c) => c.tree !== current);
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
    await stageWorktree(store);
    const files: DiffFile[] = [];
    const hidden: string[] = [];
    // `added<TAB>removed<TAB>path<NUL>`; a binary file has `-` for both counts.
    for (const entry of (await runGit(store, [...DIFF_ARGS, "--numstat", "-z", base])).split("\0")) {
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
    await gitBounded(store, [...DIFF_ARGS, base, "--", ":/", ...exclude], 60_000, (chunk) => {
      text += chunk;
      for (let i = chunk.indexOf("\n"); i >= 0; i = chunk.indexOf("\n", i + 1)) lines++;
      full = lines > maxLines || text.length > DIFF_PATCH_BYTES;
      return full;
    });
    const all = text.slice(0, DIFF_PATCH_BYTES).split("\n");
    if (all.at(-1) === "") all.pop();
    const cut = full || all.length > maxLines;
    const patch = all.slice(0, maxLines).map((line) => (line.length > DIFF_LINE_CHARS ? `${line.slice(0, DIFF_LINE_CHARS)}…` : line));
    // Patch and numstat list the files in the same order, so the last file begun is the cut one.
    const begun = patch.filter((line) => line.startsWith("diff --git ")).length;
    return { files, patch, cutFiles: cut ? files.slice(Math.max(0, begun - 1)).map((f) => f.path) : [] };
  });
}
