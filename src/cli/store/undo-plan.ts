// Pure planner for safe `/undo` (F1-17 / BUG-28): compares `before` (start of turn), `after`
// (end of turn), and `current` (working tree now) file hashes so user edits outside agent changes
// are never overwritten silently.

export type TreeRef = Readonly<Record<string, string | undefined>>;

export interface UndoPlan {
  /** Files the agent modified that still match `after`: safe to restore to `before`. */
  restore: string[];
  /** Files the agent created that still match `after`: safe to remove. */
  remove: string[];
  /** Files the agent touched that also changed since `after`: skipped unless forced. */
  conflicts: string[];
}

function valueOf(ref: TreeRef, key: string): string | undefined {
  return Object.hasOwn(ref, key) ? ref[key] : undefined;
}

export function planUndo(before: TreeRef, after: TreeRef, current: TreeRef): UndoPlan {
  const touched = new Set<string>([...Object.keys(before), ...Object.keys(after)]);
  const restore: string[] = [];
  const remove: string[] = [];
  const conflicts: string[] = [];

  for (const file of [...touched].sort()) {
    const b = valueOf(before, file);
    const a = valueOf(after, file);
    const c = valueOf(current, file);
    if (b === a) continue; // Agent did not change this file during the turn.
    if (c !== a) {
      // File moved again after the turn ended (user edited or deleted it).
      conflicts.push(file);
      continue;
    }
    if (b === undefined) {
      remove.push(file);
    } else {
      restore.push(file);
    }
  }
  return { restore, remove, conflicts };
}
