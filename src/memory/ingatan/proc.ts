import { spawn } from "node:child_process";

/** True while a process with this pid exists (permission errors count as alive). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/** Signals the process group when `pid` leads one, else the process alone. POSIX only. */
function signalTree(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // not a group leader (or gone): fall through to the single process
  }
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

/** Kills the whole tree at once. On Windows `taskkill /T /F`; resolves when the kill finished. */
export function killTreeNow(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    signalTree(pid, "SIGKILL");
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      const giveUp = setTimeout(() => {
        killer.kill();
        resolve();
      }, 5_000);
      killer.on("error", () => {
        clearTimeout(giveUp);
        resolve();
      });
      killer.on("close", () => {
        clearTimeout(giveUp);
        resolve();
      });
    } catch {
      resolve();
    }
  });
}

/**
 * Asks the process to end (SIGTERM), waits up to `graceMs` for it to go, then force-kills it. On
 * Windows the whole tree is force-killed at once. Resolves when the process is gone or the
 * kill has been sent; never throws.
 */
export async function terminateTree(pid: number, graceMs: number): Promise<void> {
  if (process.platform === "win32") return killTreeNow(pid);
  signalTree(pid, "SIGTERM");
  const deadline = Date.now() + graceMs;
  while (isAlive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  if (isAlive(pid)) {
    signalTree(pid, "SIGKILL");
    const until = Date.now() + 1_000;
    while (isAlive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  }
}
