// Shared types, errors, constants and pure path/label helpers for shadow-git checkpoints.

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DEFAULT_CHECKPOINTS } from "../../config";
import { realExistingSync } from "../../shared/real-path";
import { CHECKPOINT_LIMITS } from "./checkpoint-git";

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

export interface CreateCheckpointStoreOptions {
  env?: CheckpointStore["env"];
  limits?: CheckpointStore["limits"];
}

export interface RestoreOptions {
  mode?: UndoMode;
  /** `turn` (default, `/undo`): only that prompt's changes. `since`: every turn from it on (`/rewind files`). */
  scope?: "turn" | "since";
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

/** Kept next to a snapshot commit: what it could not store, and what may not be the agent's. */
export interface SnapshotMeta {
  unstored?: string[];
  late?: string[];
}

export interface CommitOptions {
  /** For the safety commit before a restore: nothing to save, nothing committed. */
  onlyIfChanged?: boolean;
  /** End-of-turn snapshot: changes written after this time (ms) are not taken for the agent's. */
  cutoffMs?: number;
}

export const SESSION_REF_PREFIX = "refs/karsa/s/";
export const UNDO_CURSOR_PREFIX = "refs/karsa/undo-cursor/";
/** Ref (inside a legacy per-session shadow repo) naming the checkpoint the last `/undo` restored. */
export const UNDO_CURSOR_REF = "refs/karsa/undo-cursor";

export const WORKTREE_META_FILE = "karsa-worktree";
export const WORKTREE_HEAD_TRAILER = "Karsa-Worktree-Head";
export const ZERO_OID = "0".repeat(40);
/** Label suffix of an `/undo` that left conflicts, so `/undo force` goes to the same prompt again. */
export const PARTIAL_MARK = " [partial]";
export const REDO_PREFIX = "redo of ";

export const limitOf = (
  store: CheckpointStore,
  key: "maxFiles" | "maxBytes" | "maxUntrackedBytes" | "staleLockMs",
): number => {
  if (store.limits?.[key] !== undefined) return store.limits[key]!;
  if (key === "maxUntrackedBytes") return DEFAULT_CHECKPOINTS.maxUntrackedMb * 1024 * 1024;
  return CHECKPOINT_LIMITS[key];
};

export function sanitizeId(sessionId: string): string {
  // No dots or slashes: prevents `.` and `..` traversal under `<home>/checkpoints/`.
  return sessionId.replace(/[^A-Za-z0-9_-]/g, "_") || "session";
}

export function normalizeWorktreePath(path: string): string {
  return process.platform === "win32" ? path.replace(/\\/g, "/").toLowerCase() : path;
}

export function worktreeHashOf(cwd: string): string {
  const real = realExistingSync(cwd) ?? resolve(cwd);
  return createHash("sha256").update(normalizeWorktreePath(real)).digest("hex").slice(0, 24);
}

export const isPromptLabel = (label: string): boolean => /^prompt \d+/.test(label);
export const isAfterPromptLabel = (label: string): boolean => /^after prompt \d+/.test(label);

export function promptNumberOf(label: string): number | undefined {
  const m = /^(?:after )?prompt (\d+)/.exec(label);
  return m?.[1] !== undefined ? Number(m[1]) : undefined;
}
