// Planning and applying `/undo`, `/rewind` and `/rewind redo` against a shadow-git checkpoint store.

import { lstatSync, mkdirSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { atomicWriteFile } from "../../shared/atomic-file";
import { realExistingSync } from "../../shared/real-path";
import { removeStaleLock, runGit, runGitBuffer } from "./checkpoint-git";
import {
  commitCheckpoint,
  countIgnored,
  currentTreeOf,
  exclusive,
  listCheckpoints,
  readMeta,
  readTreeRef,
  readWorktreeHead,
  resolveRef,
  stageWorktreeWith,
  withTempIndex,
  writeCommit,
  writeTree,
} from "./checkpoint-repo";
import {
  isAfterPromptLabel,
  isPromptLabel,
  MissingEndSnapshotError,
  PARTIAL_MARK,
  promptNumberOf,
  REDO_PREFIX,
  type CheckpointInfo,
  type CheckpointStore,
  type PlannedUndoResult,
  type RedoResult,
  type RestoreOptions,
  type RestoreRecord,
  type RestoreResult,
  type UndoMode,
} from "./checkpoint-types";
import { planAgentUndo, planFullRestore, type Snapshot, type SnapshotKind, type TreeRef, type UndoPlan } from "./undo-plan";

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

const snapshotKind = (label: string): SnapshotKind =>
  isPromptLabel(label) ? "prompt" : isAfterPromptLabel(label) ? "after" : label.startsWith("undo to ") ? "undo" : "other";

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
    if (abs === undefined) {
      result.conflicts.push(path); // its folder now leads out of the workspace
      continue;
    }
    rmSync(abs, { force: true });
    removeEmptyParents(root, abs);
    result.removedFiles.push(path);
  }
  for (const path of restore) {
    const abs = safeWorktreeTarget(store.cwd, path);
    try {
      if (abs === undefined) throw new Error("outside the workspace");
      await writeStored(store, abs, plan.content.get(path)!);
      result.restoredFiles.push(path);
    } catch {
      // Something is in the way (a folder with the user's files, or one that now leads out of the
      // workspace): left as it is, and said so.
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
