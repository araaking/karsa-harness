// Runs git for the shadow checkpoint repo: hooks, fsmonitor, global/system config and the caller's
// GIT_* variables are all neutralised, so only the shadow repo's own settings apply.

import { spawn, type ChildProcess } from "node:child_process";
import { statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { CheckpointStore } from "./checkpoints";

/** Circuit-breaker and lock limits. Override per store through `CheckpointStore.limits` (tests). */
export const CHECKPOINT_LIMITS = {
  /** A worktree with more files than this is never snapshotted. */
  maxFiles: 20_000,
  /** ...nor one whose files add up to more than this many bytes. */
  maxBytes: 512 * 1024 * 1024,
  /** Individual untracked files larger than this are skipped (not disabling checkpoints). */
  maxUntrackedBytes: 2 * 1024 * 1024,
  /** An `index.lock` older than this is considered abandoned by a killed git. */
  staleLockMs: 15_000,
} as const;

export interface GitRunOptions {
  /** Per-snapshot temp `GIT_INDEX_FILE` so parallel sessions sharing one repo never collide. */
  indexFile?: string;
  /** Per-session exclude file passed via `-c core.excludesFile=...` (additive to `info/exclude`). */
  excludesFile?: string;
  /** Set when `indexFile` was made from the session's kept index, which is dated `since` (ms). */
  kept?: { parent: string; since: number };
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
  "commit.gpgsign=false",
  "core.hooksPath=",
  "core.fsmonitor=false",
  "core.quotepath=false",
  "core.autocrlf=false",
  "submodule.recurse=false",
  "diff.ignoreSubmodules=all",
].flatMap((setting) => ["-c", setting]);

export function cleanGitEnv(
  store: Pick<CheckpointStore, "env">,
  opts?: GitRunOptions,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(store.env ?? process.env)) {
    // Strip caller GIT_* vars (GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, GIT_OBJECT_DIRECTORY...)
    // so running Karsa inside a git hook/rebase never touches the user's real repository.
    if (k.toUpperCase().startsWith("GIT_")) continue;
    env[k] = v;
  }
  return {
    ...env,
    ...GIT_ENV,
    ...(opts?.indexFile !== undefined ? { GIT_INDEX_FILE: opts.indexFile } : {}),
  };
}

/** Key identifying one session inside a (possibly shared) shadow repo. */
const processKey = (store: CheckpointStore): string => `${store.gitDir}\0${store.ref}`;

/** The git processes running now, by session+shadow repo. Each entry resolves when its process is gone. */
const running = new Map<string, Set<Promise<void>>>();

/** The git processes still running for this session's shadow repo operations. */
export function runningGit(store: CheckpointStore): Promise<void>[] {
  return [...(running.get(processKey(store)) ?? [])];
}

function track(store: CheckpointStore, child: ChildProcess): ChildProcess {
  const key = processKey(store);
  const mine = running.get(key) ?? new Set();
  running.set(key, mine);
  const gone = new Promise<void>((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  }).then(() => {
    mine.delete(gone);
    if (mine.size === 0 && running.get(key) === mine) running.delete(key);
  });
  mine.add(gone);
  return child;
}

export function removeStaleLock(store: CheckpointStore, indexFile?: string): void {
  const lock = indexFile !== undefined ? `${indexFile}.lock` : join(store.gitDir, "index.lock");
  try {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > (store.limits?.staleLockMs ?? CHECKPOINT_LIMITS.staleLockMs)) unlinkSync(lock);
  } catch {
    // no lock (the normal case), or it vanished meanwhile
  }
}

const argsFor = (store: CheckpointStore, args: string[], opts?: GitRunOptions): string[] => [
  ...GIT_FLAGS,
  ...(opts?.excludesFile !== undefined ? ["-c", `core.excludesFile=${opts.excludesFile}`] : []),
  "--git-dir",
  store.gitDir,
  "--work-tree",
  store.cwd,
  ...args,
];

export function runGit(
  store: CheckpointStore,
  args: string[],
  timeoutMs = store.limits?.gitTimeoutMs ?? 120_000,
  opts?: GitRunOptions,
): Promise<string> {
  return runGitBuffer(store, args, timeoutMs, opts).then((buf) => buf.toString("utf8"));
}

/** Runs git and returns raw stdout bytes (safe for binary blobs from `cat-file`). */
export function runGitBuffer(
  store: CheckpointStore,
  args: string[],
  timeoutMs = store.limits?.gitTimeoutMs ?? 120_000,
  opts?: GitRunOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = track(store, spawn("git", argsFor(store, args, opts), {
      cwd: store.cwd,
      env: cleanGitEnv(store, opts),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }));
    const chunks: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      // A killed git can leave `index.lock` behind; once it is older than the stale limit the
      // next checkpoint would fail forever, so clear it (after the child is really gone).
      child.once("close", () => removeStaleLock(store, opts?.indexFile));
      reject(new Error(`git ${args[0]} timed out`));
    }, timeoutMs);
    child.stdout?.on("data", (c: Buffer) => {
      chunks.push(c);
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
      if (code === 0) resolve(Buffer.concat(chunks));
      else {
        const out = Buffer.concat(chunks).toString("utf8");
        reject(new Error(`git ${args.join(" ")} failed (exit ${code}): ${err.trim() || out.trim()}`));
      }
    });
  });
}

export function runGitInit(store: CheckpointStore, folder: string, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = track(store, spawn("git", ["init", "-q", folder], {
      env: cleanGitEnv(store),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }));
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

/** Runs git and returns as soon as `stop` says enough was read (the child is then killed). */
export function gitBounded(
  store: CheckpointStore,
  args: string[],
  timeoutMs: number,
  onChunk: (chunk: string) => boolean,
  opts?: GitRunOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = track(store, spawn("git", argsFor(store, args, opts), {
      cwd: store.cwd,
      env: cleanGitEnv(store, opts),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }));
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
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (finished) return;
      if (onChunk(chunk)) {
        child.kill();
        done(resolve);
      }
    });
    child.on("error", (e) => done(() => reject(e)));
    child.on("close", () => done(resolve));
  });
}
