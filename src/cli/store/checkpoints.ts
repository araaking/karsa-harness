// Shadow-git checkpoints: shared per-worktree git repository under
// `<home>/checkpoints/<hash(realpath worktree)>/` with per-session refs `refs/karsa/s/<sessionId>`
// and an index of its own for each session (`checkpoint-index.ts`), so parallel sessions never share
// one. Legacy per-session repos under `<home>/checkpoints/<sessionId>/` continue to be read/restored
// on `HEAD`.
// The user's own `.git` is never touched.

export { CHECKPOINT_LIMITS } from "./checkpoint-git";
export { diffWorkspace } from "./checkpoint-diff";
export {
  checkWorkspaceSize,
  createCheckpointStore,
  deleteCheckpoints,
  isRefusedCheckpointCwd,
  listCheckpoints,
  readWorktreeHead,
  repoIdle,
  takeCheckpoint,
} from "./checkpoint-repo";
export {
  lastPromptNumber,
  pairedAfter,
  redoRestore,
  restoreCheckpoint,
  restoreCheckpointPlanned,
  undoTarget,
} from "./checkpoint-restore";
export {
  CheckpointGuardError,
  isAfterPromptLabel,
  isPromptLabel,
  MissingEndSnapshotError,
  promptNumberOf,
  SESSION_REF_PREFIX,
  UNDO_CURSOR_PREFIX,
  UNDO_CURSOR_REF,
  type CheckpointInfo,
  type CheckpointStore,
  type CreateCheckpointStoreOptions,
  type DiffFile,
  type GuardVerdict,
  type PlannedUndoResult,
  type RedoResult,
  type RestoreOptions,
  type RestoreRecord,
  type RestoreResult,
  type UndoMode,
  type WorkspaceDiff,
} from "./checkpoint-types";
