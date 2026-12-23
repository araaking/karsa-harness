// Registry of process groups started by bash calls, so they can be ended with the session or the process.

/** Process groups started by bash calls that may still hold children (`cmd &`). POSIX only; a no-op on Windows. */
export interface LiveGroups {
  add(pid: number): void;
  remove(pid: number): void;
  /**
   * SIGKILLs every registered group and forgets them, except the ones led by a pid in `spare`, which stay
   * registered. Safe to call from a `process.on("exit")` handler.
   */
  killAll(spare?: ReadonlySet<number>): void;
  readonly size: number;
}

/** True while the process group led by `pid` still has a member. POSIX only. */
export function isGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/**
 * A registry of live bash process groups. `parent` makes it a per-session registry: every group is
 * also registered in the parent (so a process-exit kill still covers it), and `killAll` here ends only
 * this session's groups and takes them out of the parent too.
 */
export function createLiveGroups(options: { killOnExit?: boolean; parent?: LiveGroups } = {}): LiveGroups {
  const groups = new Set<number>();
  let hooked = false;
  const registry: LiveGroups = {
    add(pid) {
      if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 1) return;
      for (const g of [...groups]) if (!isGroupAlive(g)) groups.delete(g); // a dead group's id may be reused
      groups.add(pid);
      options.parent?.add(pid);
      if (options.killOnExit && !hooked) {
        hooked = true;
        process.on("exit", () => registry.killAll());
      }
    },
    remove(pid) {
      groups.delete(pid);
      options.parent?.remove(pid);
    },
    killAll(spare) {
      for (const pid of [...groups]) {
        if (spare?.has(pid)) continue;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
        groups.delete(pid);
        options.parent?.remove(pid);
      }
    },
    get size() {
      return groups.size;
    },
  };
  return registry;
}

/** The process-wide registry used by every bash tool that is not given its own. */
export const liveBashGroups: LiveGroups = createLiveGroups({ killOnExit: true });
