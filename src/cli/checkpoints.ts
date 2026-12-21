// Shadow-git checkpoints: per-session snapshots of the worktree in a SEPARATE git repository
// under `<home>/checkpoints/<sessionId>/` (the user's own .git is never touched). The wiring
// layer takes one at the start of every prompt (`Hooks.onPromptStart`, enabled in `chat` where
// `/undo` is exposed); `/undo` restores the state before the last prompt linearly on the branch:
// a safety checkpoint of the current state is committed first, then the target tree is reset
// into the index/worktree without detaching HEAD, and untracked leftovers are removed.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkpointsDir } from "../config";
import { findGitRoot } from "../prompt";

/** Circuit-breaker and lock limits. Override per store through `CheckpointStore.limits` (tests). */
export const CHECKPOINT_LIMITS = {
  /** A worktree with more files than this is never snapshotted. */
  maxFiles: 20_000,
  /** ...nor one whose files add up to more than this many bytes. */
  maxBytes: 512 * 1024 * 1024,
  /** An `index.lock` older than this is considered abandoned by a killed git. */
  staleLockMs: 15_000,
} as const;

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
  /** Files removed by the restore (newly added or untracked leftovers). */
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
  return { gitDir: join(dir, ".git"), cwd, sessionId };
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

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

const GIT_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "karsa",
  GIT_AUTHOR_EMAIL: "karsa@localhost",
  GIT_COMMITTER_NAME: "karsa",
  GIT_COMMITTER_EMAIL: "karsa@localhost",
  GIT_CONFIG_GLOBAL: NULL_DEVICE,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

const GIT_FLAGS = [
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotepath=false",
  "-c",
  "core.autocrlf=false",
] as const;

function cleanGitEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    // Strip caller GIT_* vars (GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY...)
    // so running Karsa inside a git hook/rebase never touches the user's real repository.
    if (k.toUpperCase().startsWith("GIT_")) continue;
    env[k] = v;
  }
  return { ...env, ...GIT_ENV };
}

function removeStaleLock(store: CheckpointStore): void {
  const lock = join(store.gitDir, "index.lock");
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > limitOf(store, "staleLockMs")) unlinkSync(lock);
  } catch {
    // no lock (the normal case), or it vanished meanwhile
  }
}

function runGit(store: CheckpointStore, args: string[], timeoutMs = store.limits?.gitTimeoutMs ?? 120_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [...GIT_FLAGS, "--git-dir", store.gitDir, "--work-tree", store.cwd, ...args],
      {
        cwd: store.cwd,
        env: cleanGitEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      // A killed git can leave `index.lock` behind; once it is older than the stale limit the
      // next checkpoint would fail forever, so clear it (after the child is really gone).
      child.once("close", () => removeStaleLock(store));
      reject(new Error(`git ${args[0]} timed out`));
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => {
      out += c.toString("utf8");
    });
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`git ${args.join(" ")} failed (exit ${code}): ${err.trim() || out.trim()}`));
    });
  });
}

const repoReadyFor = new Set<string>();

function runGitInit(gitDir: string, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["init", "-q", gitDir], {
      env: cleanGitEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("git init timed out"));
    }, timeoutMs);
    child.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`git init failed: ${err.trim()}`));
    });
  });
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
 * covered by the permission layer). Mirrors `isSecretPath` in `core/paths`; the `!` lines re-allow
 * the harmless `.env.example` family.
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

async function ensureRepo(store: CheckpointStore): Promise<void> {
  if (repoReadyFor.has(store.gitDir) && existsSync(join(store.gitDir, "HEAD"))) return;
  const fresh = !existsSync(join(store.gitDir, "HEAD"));
  if (fresh) {
    const parent = join(store.gitDir, "..");
    mkdirSync(parent, { recursive: true });
    await runGitInit(parent);
  }
  // Never snapshot the user's own .git directory or secret files into the shadow repo, and honour
  // parent .gitignore rules when Karsa was launched inside a subfolder of a larger repo. Runs for
  // pre-existing shadow repos too (once per process) so older sessions get the secret list.
  try {
    const exclude = join(store.gitDir, "info", "exclude");
    mkdirSync(join(store.gitDir, "info"), { recursive: true });
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    const existing = new Set(current.split(/\r?\n/).map((l) => l.trim()));
    const wanted = [".git", ...SECRET_EXCLUDES, ...(fresh ? ancestorGitignores(store.cwd) : [])];
    const additions = wanted.filter((p) => !existing.has(p));
    if (additions.length > 0) {
      const sepPrefix = current === "" || current.endsWith("\n") ? "" : "\n";
      writeFileSync(exclude, current + sepPrefix + additions.join("\n") + "\n", "utf8");
    }
  } catch {
    // best effort
  }
  repoReadyFor.add(store.gitDir);
}

/** Runs git and returns stdout as soon as `stop` says enough was read (the child is then killed). */
function gitBounded(
  store: CheckpointStore,
  args: string[],
  timeoutMs: number,
  onChunk: (chunk: string) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...GIT_FLAGS, "--git-dir", store.gitDir, "--work-tree", store.cwd, ...args], {
      cwd: store.cwd,
      env: cleanGitEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let finished = false;
    const done = (fn: () => void): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill();
      done(() => reject(new Error(`git ${args[0]} timed out`)));
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => {
      if (finished) return;
      if (onChunk(c.toString("utf8"))) {
        child.kill();
        done(resolve);
      }
    });
    child.on("error", (e) => done(() => reject(e)));
    child.on("close", () => done(resolve));
  });
}

/**
 * Circuit breaker for `git add -A`: counts the files git would snapshot (tracked + untracked,
 * after ignore rules and the secret list) and their size, stopping at the first limit crossed so a
 * huge folder (`$HOME`, a monorepo without .gitignore) costs a bounded scan instead of minutes.
 */
export async function checkWorkspaceSize(store: CheckpointStore): Promise<GuardVerdict> {
  await ensureRepo(store);
  const maxFiles = limitOf(store, "maxFiles");
  const maxBytes = limitOf(store, "maxBytes");
  let files = 0;
  let bytes = 0;
  let rest = "";
  let verdict: GuardVerdict = { ok: true };
  const consume = (name: string): boolean => {
    if (name === "") return false;
    files++;
    if (files > maxFiles) {
      verdict = { ok: false, reason: `the workspace has more than ${maxFiles} files` };
      return true;
    }
    try {
      bytes += statSync(join(store.cwd, name)).size;
    } catch {
      // deleted meanwhile or a dangling link: counts as a file, not bytes
    }
    if (bytes > maxBytes) {
      verdict = { ok: false, reason: `the workspace is larger than ${Math.round(maxBytes / (1024 * 1024))} MB` };
      return true;
    }
    return false;
  };
  await gitBounded(store, ["ls-files", "-z", "-c", "-o", "--exclude-standard"], 60_000, (chunk) => {
    const parts = (rest + chunk).split("\0");
    rest = parts.pop() ?? "";
    for (const name of parts) if (consume(name)) return true;
    return false;
  });
  if (verdict.ok && rest !== "") consume(rest);
  return verdict;
}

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

/** Snapshots the worktree when it changed since the last checkpoint. Returns the new ref. */
export async function takeCheckpoint(store: CheckpointStore, label: string): Promise<string | undefined> {
  if (store.disabled !== undefined) return undefined;
  await ensureRepo(store);
  removeStaleLock(store);
  const verdict = await checkWorkspaceSize(store);
  if (!verdict.ok) {
    store.disabled = `${verdict.reason}; checkpoints are disabled for the rest of this session`;
    throw new CheckpointGuardError(store.disabled);
  }
  const status = await runGit(store, ["status", "--porcelain"]);
  if (status.trim() === "") return undefined;
  await runGit(store, ["add", "-A"]);
  await runGit(store, ["commit", "-q", "--no-verify", "-m", label]);
  return (await runGit(store, ["rev-parse", "HEAD"])).trim();
}

export async function listCheckpoints(store: CheckpointStore, limit = 100): Promise<CheckpointInfo[]> {
  await ensureRepo(store);
  let out: string;
  try {
    out = await runGit(store, ["log", `--format=%H%x09%ct%x09%s`, `-${limit}`]);
  } catch {
    return []; // unborn HEAD: no checkpoints yet
  }
  return out
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => {
      const [ref = "", ct = "0", ...rest] = l.split("\t");
      return { ref, label: rest.join("\t"), time: Number(ct) * 1000 };
    });
}

/** Restores `target` linearly on the branch: safety-commit current state, reset tree to target, drop leftovers. */
export async function restoreCheckpoint(store: CheckpointStore, target: CheckpointInfo): Promise<RestoreResult> {
  const safetyRef = await takeCheckpoint(store, "pre-undo safety");
  let removed = 0;
  try {
    const headRef = (await runGit(store, ["rev-parse", "HEAD"])).trim();
    const added = await runGit(store, ["diff", "--name-only", "-z", "--diff-filter=A", target.ref, headRef]);
    removed += added.split("\0").filter((n) => n !== "").length;
  } catch {
    // ignore count fallback
  }
  // `read-tree --reset -u` updates the index + worktree to `target.ref` WITHOUT detaching HEAD,
  // keeping `pre-undo safety` and all checkpoints reachable on the branch history.
  await runGit(store, ["read-tree", "--reset", "-u", target.ref]);
  const untracked = await runGit(store, ["ls-files", "-z", "--others", "--exclude-standard"]);
  for (const name of untracked.split("\0")) {
    if (name === "") continue;
    try {
      unlinkSync(join(store.cwd, name));
      removed++;
    } catch {
      // already gone or a directory entry
    }
  }
  await runGit(store, ["add", "-A"]);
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

const isPromptLabel = (label: string): boolean => /^prompt \d+/.test(label);

/** Checkpoints taken at prompt starts, newest first (restore bookkeeping commits are skipped). */
export async function promptCheckpoints(store: CheckpointStore): Promise<CheckpointInfo[]> {
  return (await listCheckpoints(store, 1000)).filter((c) => isPromptLabel(c.label));
}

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
 * The target for `/undo`, or `undefined` when there is nothing earlier to go back to.
 * - Uncheckpointed changes (the just-finished prompt): back to the newest prompt checkpoint.
 * - Clean worktree right after an undo: the prompt checkpoint just older than the one restored
 *   (`refs/karsa/undo-cursor`), skipping `pre-undo safety` / `undo to ...` commits, so repeated
 *   /undo walks back instead of redoing.
 * - Clean worktree otherwise: one step back from the newest prompt checkpoint.
 * A prompt that changed no files creates no checkpoint, so it never shifts the target.
 */
export async function undoTarget(store: CheckpointStore): Promise<CheckpointInfo | undefined> {
  const all = await listCheckpoints(store, 1000);
  const prompts = all.filter((c) => isPromptLabel(c.label));
  if (prompts.length === 0) return undefined;
  const dirty = (await runGit(store, ["status", "--porcelain"])).trim() !== "";
  if (dirty) return prompts[0];
  // The cursor is only meaningful while no prompt checkpoint was taken after the last undo.
  const lastUndoIdx = all.findIndex((c) => c.label.startsWith("undo to "));
  const promptSinceUndo = lastUndoIdx > 0 && all.slice(0, lastUndoIdx).some((c) => isPromptLabel(c.label));
  if (lastUndoIdx >= 0 && !promptSinceUndo) {
    let cursor = "";
    try {
      cursor = (await runGit(store, ["rev-parse", "--verify", "-q", UNDO_CURSOR_REF])).trim();
    } catch {
      cursor = "";
    }
    const at = prompts.findIndex((c) => c.ref === cursor);
    if (at >= 0) return prompts[at + 1];
  }
  return prompts[1];
}
