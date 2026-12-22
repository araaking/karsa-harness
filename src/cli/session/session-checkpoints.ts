// Shadow-git workspace checkpoints of a session: one snapshot per prompt start, run CONCURRENTLY
// with the first model call; the permission gate waits for it before any tool that is not
// read-only, so no mutation can race the snapshot and a prompt is never blocked by a slow `git add`.

import type { Hooks } from "../../core";
import {
  createCheckpointStore,
  lastPromptNumber,
  repoIdle,
  listCheckpoints as listCheckpointRefs,
  restoreCheckpoint,
  takeCheckpoint,
  undoTarget,
} from "../store/checkpoints";
import { pruneCheckpoints } from "../store/checkpoint-retention";
import { errorMessage, type Env } from "../deps";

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
  /** For closing: drops snapshots still queued and waits for the git work that runs, but not long (a huge folder). */
  settle(): Promise<void>;
}

export interface CheckpointInputs {
  home: string;
  sessionId: string;
  cwd: string;
  /** Environment git starts from. */
  env?: Env;
  onWarning: (message: string) => void;
}

/** How long closing a session waits for a snapshot. */
const SETTLE_MS = 2_000;

/** How many nested repositories the warning names. */
const NAMED_NESTED = 3;

/** Resolves when `work` settles or `signal` aborts, whichever comes first. */
function untilAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      signal.removeEventListener("abort", done);
      resolve();
    };
    signal.addEventListener("abort", done, { once: true });
    void work.then(done, done);
  });
}

/**
 * The first failure (git missing, or the size guard tripping on a huge folder) warns once; the
 * session runs on regardless. Numbering continues from the checkpoints already in the shadow repo
 * (a resumed session).
 */
export function createCheckpointController(inputs: CheckpointInputs): CheckpointController {
  const store = createCheckpointStore(inputs.home, inputs.sessionId, inputs.cwd);
  if (inputs.env !== undefined) store.env = inputs.env;
  // In the background: old shadow repos of other sessions are only disk space.
  void pruneCheckpoints(inputs.home, store.sessionId).catch((e) => {
    inputs.onWarning(`old workspace checkpoints could not be removed: ${errorMessage(e)}`);
  });
  let warnedNested = false;
  const warnNested = (): void => {
    if (warnedNested || store.nested.size === 0) return;
    warnedNested = true;
    const names = [...store.nested].sort();
    const more = names.length > NAMED_NESTED ? ` (and ${names.length - NAMED_NESTED} more)` : "";
    inputs.onWarning(
      `/undo does not cover files inside nested git repositories: ${names.slice(0, NAMED_NESTED).join(", ")}${more}.`,
    );
  };
  let promptCount: number | undefined;
  let warned = false;
  let pending: Promise<void> = Promise.resolve();
  let closing = false;
  return {
    onPromptStart: async () => {
      const previous = pending;
      pending = (async () => {
        await previous;
        if (closing) return; // its prompt never got to change a file: tools wait for the snapshot
        try {
          promptCount ??= await lastPromptNumber(store);
          promptCount++;
          await takeCheckpoint(store, `prompt ${promptCount}`);
          warnNested();
        } catch (e) {
          if (!warned) {
            warned = true;
            inputs.onWarning(`workspace checkpoints are unavailable: ${errorMessage(e)}`);
          }
        }
      })();
    },
    wrapGate: (gate, readOnlyToolNames) => async (call, signal) => {
      if (!readOnlyToolNames.has(call.name)) {
        await untilAborted(pending, signal);
        if (signal.aborted) return { decision: "deny", source: "default", reason: "cancelled" };
      }
      return gate(call, signal);
    },
    settle: () => {
      closing = true;
      return untilAborted(pending.then(() => repoIdle(store)), AbortSignal.timeout(SETTLE_MS));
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
