// Shadow-git checkpoints: per-session snapshots of the worktree in a SEPARATE git repository
// under `<home>/checkpoints/<sessionId>/` (the user's own .git is never touched). The wiring
// layer takes one at the start of every prompt (`Hooks.onPromptStart`, enabled in `chat` where
// `/undo` is exposed); `/undo` restores the state before the last prompt linearly on the branch:
// a safety checkpoint of the current state is committed first, then the target tree is reset
// into the index/worktree without detaching HEAD, and untracked leftovers are removed.

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkpointsDir } from "../config";
import { findGitRoot } from "../prompt";

export interface CheckpointStore {
  /** The shadow git dir. */
  gitDir: string;
  /** The worktree being snapshotted (the session cwd). */
  cwd: string;
  sessionId: string;
}

export interface CheckpointInfo {
  ref: string;
  label: string;
  time: number;
}

export interface RestoreResult {
  /** The checkpoint that was restored. */
  target: CheckpointInfo;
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

function runGit(store: CheckpointStore, args: string[], timeoutMs = 120_000): Promise<string> {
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

async function ensureRepo(store: CheckpointStore): Promise<void> {
  if (repoReadyFor.has(store.gitDir) && existsSync(join(store.gitDir, "HEAD"))) return;
  if (!existsSync(join(store.gitDir, "HEAD"))) {
    const parent = join(store.gitDir, "..");
    mkdirSync(parent, { recursive: true });
    await runGitInit(parent);
    // Never snapshot the user's own .git directory into the shadow repo, and honour parent
    // .gitignore rules when Karsa was launched inside a subfolder of a larger repo.
    try {
      const exclude = join(store.gitDir, "info", "exclude");
      mkdirSync(join(store.gitDir, "info"), { recursive: true });
      const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
      const existing = new Set(current.split(/\r?\n/).map((l) => l.trim()));
      const additions = [".git", ...ancestorGitignores(store.cwd)].filter((p) => !existing.has(p));
      if (additions.length > 0) {
        const sepPrefix = current === "" || current.endsWith("\n") ? "" : "\n";
        writeFileSync(exclude, current + sepPrefix + additions.join("\n") + "\n", "utf8");
      }
    } catch {
      // best effort
    }
  }
  repoReadyFor.add(store.gitDir);
}

/** Snapshots the worktree when it changed since the last checkpoint. Returns the new ref. */
export async function takeCheckpoint(store: CheckpointStore, label: string): Promise<string | undefined> {
  await ensureRepo(store);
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
  return { target, ...(safetyRef !== undefined ? { safetyRef } : {}), removedUntracked: removed };
}

/**
 * The target for `/undo`: when the worktree has uncheckpointed changes (from the just-finished
 * prompt), undo back to the newest checkpoint (`list[0]`, taken right before that prompt);
 * when the worktree matches `list[0]` cleanly, step back to `list[1] ?? list[0]`.
 */
export async function undoTarget(store: CheckpointStore): Promise<CheckpointInfo | undefined> {
  const list = await listCheckpoints(store);
  if (list.length === 0) return undefined;
  const dirty = (await runGit(store, ["status", "--porcelain"])).trim() !== "";
  return dirty ? list[0] : (list[1] ?? list[0]);
}
