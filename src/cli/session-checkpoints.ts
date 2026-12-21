// Shadow-git workspace checkpoints of a session: one snapshot per prompt start, run CONCURRENTLY
// with the first model call; the permission gate waits for it before any tool that is not
// read-only, so no mutation can race the snapshot and a prompt is never blocked by a slow `git add`.

import type { Hooks } from "../core";
import {
  createCheckpointStore,
  lastPromptNumber,
  listCheckpoints as listCheckpointRefs,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "./checkpoints";
import { errorMessage } from "./deps";

export interface UndoResult {
  ref: string;
  label: string;
  safetyRef?: string;
  removedUntracked: number;
  /** Gitignored/secret paths present in the worktree that /undo cannot restore (bounded count). */
  ignoredNotRestored: number;
}

export interface CheckpointController {
  /** `Hooks.onPromptStart`: starts the snapshot, never awaits it. */
  onPromptStart: () => Promise<void>;
  /** Wraps a gate so non-read-only tools wait for the pending snapshot first. */
  wrapGate(gate: NonNullable<Hooks["beforeToolCall"]>, readOnlyToolNames: ReadonlySet<string>): NonNullable<Hooks["beforeToolCall"]>;
  list(): Promise<{ ref: string; label: string }[]>;
  undo(): Promise<UndoResult>;
}

export interface CheckpointInputs {
  home: string;
  sessionId: string;
  cwd: string;
  onWarning: (message: string) => void;
}

/**
 * The first failure (git missing, or the size guard tripping on a huge folder) warns once; the
 * session runs on regardless. Numbering continues from the checkpoints already in the shadow repo
 * (a resumed session).
 */
export function createCheckpointController(inputs: CheckpointInputs): CheckpointController {
  const store = createCheckpointStore(inputs.home, inputs.sessionId, inputs.cwd);
  let promptCount: number | undefined;
  let warned = false;
  let pending: Promise<void> = Promise.resolve();
  return {
    onPromptStart: async () => {
      const previous = pending;
      pending = (async () => {
        await previous;
        try {
          promptCount ??= await lastPromptNumber(store);
          promptCount++;
          await takeCheckpoint(store, `prompt ${promptCount}`);
        } catch (e) {
          if (!warned) {
            warned = true;
            inputs.onWarning(`workspace checkpoints are unavailable: ${errorMessage(e)}`);
          }
        }
      })();
    },
    wrapGate: (gate, readOnlyToolNames) => async (call, signal) => {
      if (!readOnlyToolNames.has(call.name)) await pending;
      return gate(call, signal);
    },
    async list() {
      await pending;
      return listCheckpointRefs(store);
    },
    async undo() {
      await pending;
      if (store.disabled !== undefined) throw new Error(store.disabled);
      const target = await undoTarget(store);
      if (!target) throw new Error("no earlier checkpoint to undo to");
      const r = await restoreCheckpoint(store, target);
      if (r.ignoredNotRestored > 0) {
        inputs.onWarning(
          `/undo: ${r.ignoredNotRestored} gitignored or secret path(s) (for example build output, node_modules, .env) were not restored; checkpoints only cover files that are not ignored.`,
        );
      }
      return {
        ref: target.ref,
        label: target.label,
        ...(r.safetyRef !== undefined ? { safetyRef: r.safetyRef } : {}),
        removedUntracked: r.removedUntracked,
        ignoredNotRestored: r.ignoredNotRestored,
      };
    },
  };
}

/** The error `undo()` throws when checkpoints are off, with the reason. */
export function checkpointsOffError(disabledByEnv: boolean): Error {
  return new Error(
    disabledByEnv
      ? "workspace checkpoints are disabled (KARSA_NO_CHECKPOINTS=1)"
      : "workspace checkpoints are not enabled for this session",
  );
}
