// Shadow-git workspace checkpoints of a session: one snapshot per prompt start (run CONCURRENTLY
// with the first model call) and one paired snapshot at the end of the turn so `/undo` uses
// `planUndo` to restore ONLY agent-touched files and report conflicts. The permission gate waits
// for the start-of-turn snapshot before any non-read-only tool runs.

import type { Config } from "../../config";
import type { AgentLike, Hooks } from "../../core";
import {
  createCheckpointStore,
  isRefusedCheckpointCwd,
  lastPromptNumber,
  listCheckpoints as listCheckpointRefs,
  redoRestore,
  repoIdle,
  restoreCheckpointPlanned,
  takeCheckpoint,
  undoTarget,
  type RedoResult,
  type RestoreRecord,
  type UndoMode,
} from "../store/checkpoints";
import { pruneCheckpoints } from "../store/checkpoint-retention";
import { gitIsStandIn } from "../store/git-standin";
import { errorMessage, type Env } from "../deps";

export type { RedoResult, UndoMode };

/** The last `/rewind`, as far as `/rewind redo` can take it back. */
export interface RewindRecord {
  /** The conversation was rewound. */
  chat: boolean;
  /** The files it changed, when it changed any. */
  files?: RestoreRecord | undefined;
  /** What the model is still to be told about them. */
  note?: string | undefined;
}

export type RedoneRewind = Omit<RewindRecord, "files"> & { files?: RedoResult };

export interface UndoOptions {
  /** Safe (default): skip conflicts; force: overwrite conflicts; all: legacy full-tree restore. */
  mode?: UndoMode;
  /** Dry run: compute plan and report changes without modifying disk. */
  preview?: boolean;
  /** Explicit checkpoint ref (or unique prefix) for `/rewind`. */
  ref?: string;
  /** `turn` (default): that prompt's changes. `since`: every turn from it on (`/rewind files`). */
  scope?: "turn" | "since";
}

export interface UndoResult {
  ref: string;
  label: string;
  /** False for `--preview` or when no files were applied (e.g. all touched files conflicted). */
  applied: boolean;
  mode: UndoMode;
  safetyRef?: string;
  removedUntracked: number;
  /** Gitignored/secret paths present in the worktree that /undo cannot restore (bounded count). */
  ignoredNotRestored: number;
  /** Files restored to their pre-turn state. */
  restoredFiles: string[];
  /** Files created during the turn that were removed. */
  removedFiles: string[];
  /** Files changed by both the agent turn and later edits (skipped unless `force`). */
  conflicts: string[];
  /** Files that existed before the turn without being stored (too large, ignored): left as they are. */
  keptFiles: string[];
  /** Present when the worktree's git HEAD moved since the checkpoint was taken. */
  headMoved?: { from: string; to: string };
  /** Present when files were changed: what `/rewind redo` needs to put them back. */
  record?: RestoreRecord;
}

export interface CheckpointController {
  /** `Hooks.onPromptStart`: starts the snapshot, never awaits it. */
  onPromptStart: () => Promise<void>;
  /** Takes the paired end-of-turn snapshot (`after prompt N`) so `/undo` can plan safely. */
  onTurnEnd: () => Promise<void>;
  /** Wraps a gate so non-read-only tools wait for the pending snapshot first. */
  wrapGate(gate: NonNullable<Hooks["beforeToolCall"]>, readOnlyToolNames: ReadonlySet<string>): NonNullable<Hooks["beforeToolCall"]>;
  list(): Promise<{ ref: string; label: string; time: number }[]>;
  undo(opts?: UndoOptions): Promise<UndoResult>;
  /** Remembers a `/rewind` until the next prompt; one that changed nothing is not one. */
  noteRewind(record: RewindRecord): void;
  /** Takes the last rewind's files back, once; the caller redoes the conversation. `undefined`: nothing to redo. */
  redoRewind(): Promise<RedoneRewind | undefined>;
  /** Resolves once the queued snapshots are taken (an external engine waits before it is told to work). */
  ready(signal: AbortSignal): Promise<void>;
  /** For closing: waits for every snapshot taken or queued, but not long (a huge folder). */
  settle(): Promise<void>;
}

export interface CheckpointInputs {
  home: string;
  sessionId: string;
  cwd: string;
  /** Environment git starts from. */
  env?: Env;
  /** Per-file cap for untracked files (`[checkpoints] max_untracked_mb`; `0` = unlimited). */
  maxUntrackedMb?: number;
  /** Called with the committed snapshot ref (and pre-prompt log seq when `getLogSeq` is given). */
  onCheckpointTaken?: (ref: string, atSeq?: number) => Promise<void> | void;
  /** Returns the current session log sequence number right before the prompt's `user/message`. */
  getLogSeq?: () => number;
  onWarning: (message: string) => void;
  /** Test seam: by default the machine is asked (`git-standin.ts`). */
  gitIsStandIn?: (env: Env) => boolean;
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
 * The first failure (git missing, refused cwd, or the size guard tripping on a huge folder) warns
 * once; the session runs on regardless. Numbering continues from the checkpoints already in the
 * shadow repo (a resumed session).
 */
export function createCheckpointController(inputs: CheckpointInputs): CheckpointController {
  const limits =
    inputs.maxUntrackedMb !== undefined
      ? { maxUntrackedBytes: Math.round(inputs.maxUntrackedMb * 1024 * 1024) }
      : undefined;
  const store = createCheckpointStore(inputs.home, inputs.sessionId, inputs.cwd, {
    ...(inputs.env !== undefined ? { env: inputs.env } : {}),
    ...(limits !== undefined ? { limits } : {}),
  });
  let warned = false;
  const refused =
    isRefusedCheckpointCwd(inputs.cwd, inputs.env) ??
    ((inputs.gitIsStandIn ?? gitIsStandIn)(inputs.env ?? process.env)
      ? "git is not installed (macOS offers its developer tools instead)"
      : undefined);
  if (refused !== undefined) {
    store.disabled = refused;
    warned = true;
    inputs.onWarning(`workspace checkpoints are unavailable: ${refused}`);
  } else {
    // In the background: old shadow repos / stale session refs are only disk space.
    void pruneCheckpoints(inputs.home, store.sessionId).catch((e) => {
      inputs.onWarning(`old workspace checkpoints could not be removed: ${errorMessage(e)}`);
    });
  }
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
  /** A start snapshot was queued and its turn has no end snapshot yet. */
  let turnOpen = false;
  let pending: Promise<void> = Promise.resolve();
  let rewound: RewindRecord | undefined;
  /** Snapshots run one after the other. A failure warns once and never stops the session. */
  const enqueue = (work: () => Promise<void>): void => {
    const previous = pending;
    pending = (async () => {
      await previous;
      if (store.disabled !== undefined) return;
      try {
        await work();
        warnNested();
      } catch (e) {
        if (!warned) {
          warned = true;
          inputs.onWarning(`workspace checkpoints are unavailable: ${errorMessage(e)}`);
        }
      }
    })();
  };
  return {
    onPromptStart: async () => {
      const atSeq = inputs.getLogSeq?.();
      turnOpen = true;
      // A new turn builds on what the rewind left: redoing it would pull that away.
      rewound = undefined;
      enqueue(async () => {
        promptCount ??= await lastPromptNumber(store);
        promptCount++;
        const ref = await takeCheckpoint(store, `prompt ${promptCount}`);
        if (ref === undefined || !inputs.onCheckpointTaken) return;
        try {
          await inputs.onCheckpointTaken(ref, atSeq);
        } catch (e) {
          inputs.onWarning(`could not record checkpoint in session log: ${errorMessage(e)}`);
        }
      });
    },
    onTurnEnd: async () => {
      // A prompt refused before its start snapshot (spend cap) has no end to take either.
      if (!turnOpen) return;
      turnOpen = false;
      // What is written after this moment may be the user's, whenever the snapshot reads it.
      const endedAt = Date.now();
      enqueue(async () => {
        if (promptCount !== undefined) await takeCheckpoint(store, `after prompt ${promptCount}`, { cutoffMs: endedAt });
      });
    },
    wrapGate: (gate, readOnlyToolNames) => async (call, signal) => {
      if (!readOnlyToolNames.has(call.name)) {
        await untilAborted(pending, signal);
        if (signal.aborted) return { decision: "deny", source: "default", reason: "cancelled" };
      }
      return gate(call, signal);
    },
    ready: (signal) => untilAborted(pending, signal),
    settle: () => untilAborted(pending.then(() => repoIdle(store)), AbortSignal.timeout(SETTLE_MS)),
    async list() {
      await pending;
      if (store.disabled !== undefined) return [];
      return (await listCheckpointRefs(store)).map(({ ref, label, time }) => ({ ref, label, time }));
    },
    noteRewind(record) {
      if (record.chat || record.files) rewound = record;
    },
    async redoRewind() {
      await pending;
      if (!rewound) return undefined;
      const { files, ...rest } = rewound;
      const redone = files ? { ...rest, files: await redoRestore(store, files) } : rest;
      rewound = undefined;
      return redone;
    },
    async undo(opts: UndoOptions = {}) {
      await pending;
      if (store.disabled !== undefined) throw new Error(store.disabled);
      let target;
      if (opts.ref !== undefined) {
        const all = await listCheckpointRefs(store, 1000);
        const matches = all.filter((c) => c.ref === opts.ref || c.ref.startsWith(opts.ref!));
        if (matches.length === 0) throw new Error(`checkpoint "${opts.ref}" not found`);
        if (matches.length > 1) throw new Error(`checkpoint prefix "${opts.ref}" is ambiguous`);
        target = matches[0]!;
      } else {
        target = await undoTarget(store, { mode: opts.mode ?? "safe" });
      }
      if (!target) throw new Error("no earlier checkpoint to undo to");
      const r = await restoreCheckpointPlanned(store, target, {
        mode: opts.mode ?? "safe",
        preview: opts.preview === true,
        ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
      });
      if (r.applied && r.ignoredNotRestored > 0) {
        inputs.onWarning(
          `/undo: ${r.ignoredNotRestored} gitignored or secret path(s) (for example build output, node_modules, .env) were not restored; checkpoints only cover files that are not ignored.`,
        );
      }
      return {
        ref: target.ref,
        label: target.label,
        applied: r.applied,
        mode: r.mode,
        ...(r.safetyRef !== undefined ? { safetyRef: r.safetyRef } : {}),
        removedUntracked: r.removedUntracked,
        ignoredNotRestored: r.ignoredNotRestored,
        restoredFiles: r.restoredFiles,
        removedFiles: r.removedFiles,
        conflicts: r.conflicts,
        keptFiles: r.keptFiles,
        ...(r.headMoved !== undefined ? { headMoved: r.headMoved } : {}),
        ...(r.record !== undefined ? { record: r.record } : {}),
      };
    },
  };
}

/** What a session offers of its checkpoints, also when it takes none. */
export function checkpointCalls(controller: CheckpointController | undefined, disabledByEnv: boolean) {
  return {
    listCheckpoints: async () => (controller ? controller.list() : []),
    undo: async (opts?: UndoOptions) => {
      if (!controller) throw checkpointsOffError(disabledByEnv);
      return controller.undo(opts);
    },
    noteRewind: (record: RewindRecord) => controller?.noteRewind(record),
    redoRewind: async () => controller?.redoRewind(),
  };
}

/** The error `undo()` throws when checkpoints are off, with the reason. */
function checkpointsOffError(disabledByEnv: boolean): Error {
  return new Error(
    disabledByEnv
      ? "workspace checkpoints are disabled (KARSA_NO_CHECKPOINTS=1)"
      : "workspace checkpoints are not enabled for this session",
  );
}

export interface SessionCheckpointInputs {
  config: Pick<Config, "checkpoints">;
  env: Env;
  home: string;
  sessionId: string;
  cwd: string;
  /** Front-end of the session (`chat`, `run`, `web`, `telegram`, `acp`), checked against `[checkpoints] surfaces`. */
  surface: string;
  /** The front-end asks for checkpoints whatever the config says (chat). */
  forced: boolean;
  /** The session's agent, once built: its log links each checkpoint to a conversation position. */
  agent: () => Pick<AgentLike, "logSeq" | "recordCheckpoint"> | undefined;
  onWarning: (message: string) => void;
}

/** The checkpoint controller of a session, or `undefined` when this surface takes none. */
export function createSessionCheckpoints(i: SessionCheckpointInputs): CheckpointController | undefined {
  const enabled = i.forced || i.config.checkpoints?.surfaces.includes(i.surface) === true;
  if (!enabled || i.env.KARSA_NO_CHECKPOINTS === "1") return undefined;
  const maxUntrackedMb = i.config.checkpoints?.maxUntrackedMb;
  return createCheckpointController({
    home: i.home,
    sessionId: i.sessionId,
    cwd: i.cwd,
    env: i.env,
    onWarning: i.onWarning,
    ...(maxUntrackedMb !== undefined ? { maxUntrackedMb } : {}),
    getLogSeq: () => i.agent()?.logSeq ?? 0,
    onCheckpointTaken: async (ref, atSeq) => {
      await i.agent()?.recordCheckpoint(ref, atSeq);
    },
  });
}
