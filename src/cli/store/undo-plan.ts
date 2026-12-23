// Pure planners for `/undo` and `/rewind files` (F1-17 / F2-03, BUG-28): from the snapshots of a
// session and the worktree now, which files can go back without ever overwriting or deleting something
// the user did. Anything that cannot be told apart from a user change is a conflict, and a file that
// existed before without being stored is never removed.

/** Path -> `mode:blob` of every file a snapshot stored. */
export type TreeRef = Readonly<Record<string, string | undefined>>;

/** `prompt`: before a turn; `after`: its end; `undo`: made by /undo or /rewind; `other`: a safety commit. */
export type SnapshotKind = "prompt" | "after" | "undo" | "other";

export interface Snapshot {
  kind: SnapshotKind;
  files: TreeRef;
  /** End snapshot only: paths changed after the turn was over, so the user may have written them. */
  late?: ReadonlySet<string> | undefined;
  /**
   * Paths that existed at this snapshot but were not stored (too large, ignored, nested repository);
   * an entry ending in `/` covers everything below it. `undefined`: not known.
   */
  unstored?: readonly string[] | undefined;
}

export interface UndoPlan {
  /** Files to write back with `content`. */
  restore: string[];
  /** Files the agent created: to delete. */
  remove: string[];
  /** Also changed by someone else: skipped unless forced (forcing restores, or removes without `content`). */
  conflicts: string[];
  /** Files that look new but existed before without being stored: never deleted, and not restorable. */
  kept: string[];
  /** What `restore` (and a forced conflict) writes. */
  content: Map<string, string>;
}

const valueOf = (ref: TreeRef, key: string): string | undefined => (Object.hasOwn(ref, key) ? ref[key] : undefined);

function covers(entries: readonly string[], path: string): boolean {
  return entries.some((e) => (e.endsWith("/") ? path.startsWith(e) : e === path));
}

const emptyPlan = (): UndoPlan => ({ restore: [], remove: [], conflicts: [], kept: [], content: new Map() });

function pathsOf(snapshots: readonly TreeRef[]): string[] {
  const all = new Set<string>();
  for (const files of snapshots) for (const path of Object.keys(files)) all.add(path);
  return [...all].sort();
}

/**
 * `chain` starts at the prompt to go back to and runs forward in time (every `prompt` directly followed
 * by its `after`); `current` is the worktree now; `exists` says whether a path `current` does not
 * list is on disk anyway (ignored, too large).
 *
 * The agent's changes are the `prompt` -> `after` steps. A file goes back to what it was right before
 * the first of them, so user edits made before that survive. Any other change after it (between turns,
 * after the last turn, or while an end snapshot ran) is a conflict; the steps of an earlier /undo are
 * Karsa's own.
 */
export function planAgentUndo(chain: readonly Snapshot[], current: TreeRef, exists: (path: string) => boolean): UndoPlan {
  const plan = emptyPlan();
  const start = chain[0];
  if (!start) return plan;
  for (const path of pathsOf([...chain.map((s) => s.files), current])) {
    let origin: Snapshot | undefined;
    let original: string | undefined;
    let userTouched = false;
    for (let i = 1; i < chain.length; i++) {
      const prev = chain[i - 1]!;
      const next = chain[i]!;
      const a = valueOf(prev.files, path);
      const b = valueOf(next.files, path);
      if (a === b) continue;
      if (prev.kind === "prompt" && next.kind === "after") {
        if (!origin) {
          origin = prev;
          original = a;
        }
        if (next.late?.has(path)) userTouched = true;
      } else if (next.kind === "undo") {
        // Karsa put the file back itself: nothing of the agent is left in it.
        if (origin && b === original) {
          origin = undefined;
          userTouched = false;
        }
      } else if (origin) {
        userTouched = true;
      }
    }
    if (!origin) continue;
    const now = valueOf(current, path);
    const untracked = now === undefined && exists(path);
    if (now === original && !untracked) continue; // already as it was
    const conflict = userTouched || untracked || now !== valueOf(chain.at(-1)!.files, path);
    if (original === undefined) {
      if ([origin, start].some((s) => s.unstored === undefined || covers(s.unstored, path))) {
        plan.kept.push(path);
        continue;
      }
    } else {
      plan.content.set(path, original);
    }
    if (conflict) plan.conflicts.push(path);
    else (original === undefined ? plan.remove : plan.restore).push(path);
  }
  return plan;
}

/**
 * `/undo all`: the worktree becomes what `target` stored. Files `target` could not store stay (a
 * snapshot without that list, from an older version, is restored as before).
 */
export function planFullRestore(target: Snapshot, current: TreeRef): UndoPlan {
  const plan = emptyPlan();
  for (const path of pathsOf([target.files, current])) {
    const wanted = valueOf(target.files, path);
    if (wanted === valueOf(current, path)) continue;
    if (wanted !== undefined) {
      plan.content.set(path, wanted);
      plan.restore.push(path);
    } else if (target.unstored && covers(target.unstored, path)) {
      plan.kept.push(path);
    } else {
      plan.remove.push(path);
    }
  }
  return plan;
}
