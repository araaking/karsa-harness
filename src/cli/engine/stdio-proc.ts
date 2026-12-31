// Shared child-process timing, bounded descendant scan and teardown for external engine drivers.

import { win32 } from "node:path";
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

/**
 * What to spawn for the configured `command`. Windows cannot start a batch file (`npx.cmd`, `claude.cmd`)
 * by its path without a shell, and is refused (EINVAL). By name it can, with every argument quoted safely:
 * so a batch file is started by its name, with its folder first on the PATH.
 */
export function engineProgram(
  command: string,
  env: Record<string, string | undefined>,
  platform: string = process.platform,
): { command: string; env: Record<string, string | undefined> } {
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) return { command, env };
  const { dir, name } = win32.parse(command);
  if (dir === "") return { command: name, env };
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH" && env[k] !== undefined) ?? "PATH";
  return { command: name, env: { ...env, [key]: env[key] ? `${dir};${env[key]}` : dir } };
}
