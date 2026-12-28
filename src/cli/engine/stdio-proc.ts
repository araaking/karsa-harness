// Shared child-process timing, bounded descendant scan and teardown for external engine drivers.

import type { ChildProcess } from "node:child_process";
import type { LiveGroups } from "../../shared/live-groups";
import { descendantPids, isPidAlive, killGroupNow, terminateTree } from "../../shared/process-tree";

/** How long a cancelled prompt may take to end before the driver gives up. */
export const ABORT_GRACE_MS = 5_000;
/** How long stdin EOF may take to exit the child cleanly before force-termination. */
export const EXIT_WAIT_MS = 1_500;
export const KILL_GRACE_MS = 2_000;
export const STDERR_CHARS = 2_000;
/** Bound on draining a child's stdout after exit (in case a grandchild keeps the pipe open). */
export const DRAIN_WAIT_MS = 500;
/** Bound on scanning the process table during abort so cancelling stays responsive. */
export const DESCENDANT_SCAN_TIMEOUT_MS = 250;

/** Waits for `task`, at most `ms`; the timer never outlives the wait. */
export async function within(task: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([task, new Promise((r) => (timer = setTimeout(r, ms)))]).catch(() => {});
  clearTimeout(timer);
}

/** Descendants of `pid`, or `[]` when `pid` is absent/invalid or the scan times out. */
export async function listDescendantsBounded(pid: number | undefined, timeoutMs = DESCENDANT_SCAN_TIMEOUT_MS): Promise<number[]> {
  if (pid === undefined || pid <= 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      descendantPids(pid).catch(() => [] as number[]),
      new Promise<number[]>((resolve) => {
        timer = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export interface EndEngineProcOptions {
  child: ChildProcess;
  exited: Promise<void>;
  groups: LiveGroups;
  extraPids?: readonly number[];
  beforeEnd?: () => Promise<void>;
}

/** Ends an engine child process and every descendant it started (captured before it exits). */
export async function endEngineProc(o: EndEngineProcOptions): Promise<void> {
  const pid = o.child.pid;
  if (pid === undefined) return;
  const below = new Set([...(o.extraPids ?? []), ...(await descendantPids(pid).catch(() => []))]);
  if (o.beforeEnd) await o.beforeEnd();
  o.child.stdin?.end();
  await within(o.exited, EXIT_WAIT_MS);
  await terminateTree(pid, KILL_GRACE_MS);
  if (process.platform !== "win32") await killGroupNow(pid);
  await Promise.all([...below].filter(isPidAlive).map((child) => terminateTree(child, KILL_GRACE_MS)));
  o.groups.remove(pid);
}
