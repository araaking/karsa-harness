// What ties `karsa serve` to the program that started it (the desktop app): the ready file that says
// where it listens (`--ready-file`), and the end of its stdin (`--exit-on-stdin-close`), which is how it
// learns that the program is gone, also after a `kill -9`.

import { unlink } from "node:fs/promises";
import { writePrivateFile } from "../../../shared/atomic-file";
import { liveBashGroups } from "../../../shared/live-groups";
import { descendantPids, isPidAlive, killGroupNow } from "../../../shared/process-tree";
import type { InStream } from "../../deps";

// Once stdin closed, a stop that takes too long is cut off and the process ended as it is.
/** With the parent gone, after this long: everything it started has to be gone 2 seconds after it. */
const ORPHAN_STOP_MS = 1_000;
/** With the parent still there (a normal quit) the cleanup may take this long; the app waits 5 seconds. */
const STOP_MS = 4_000;
/** How often the parent is looked for in between. */
const PARENT_POLL_MS = 100;

/** Writes the ready file (atomic, owner only). Returns the function that removes it. */
export async function writeReadyFile(path: string, port: number, version: string): Promise<() => Promise<void>> {
  await writePrivateFile(path, `${JSON.stringify({ api: 1, port, pid: process.pid, version })}\n`);
  return () => unlink(path).catch(() => {});
}

export interface StdinWatch {
  /** Call once the server has stopped: ends what it had started and is still there, then stops watching. */
  finish(): Promise<void>;
}

/** Calls `stop` when stdin closes. A process that does not get to the end of it in time is ended. */
export function watchStdinClose(stdin: InStream, stop: () => void): StdinWatch {
  // The system gives an orphan another parent: 1, or a subreaper.
  const parent = process.ppid;
  const orphaned = (): boolean => process.ppid !== parent || process.ppid === 1;
  // A parent that is gone leaves broken pipes, and an unheard EPIPE ends the process (see `crash` in
  // main.ts) in the middle of the cleanup. These stay until the process ends.
  for (const output of [process.stdout, process.stderr]) output.on("error", () => {});
  let atClose: Promise<number[]> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const descendants = (): Promise<number[]> => descendantPids(process.pid).catch(() => []);

  /** Kills the processes started by this one: those there when stdin closed, and those started since. */
  const endProcesses = async (): Promise<void> => {
    if (atClose === undefined) return;
    const pids = new Set([...(await atClose), ...(await descendants())]);
    liveBashGroups.killAll();
    await Promise.all([...pids].filter(isPidAlive).map(killGroupNow));
  };

  const closed = (): void => {
    if (atClose !== undefined) return;
    // Listed before anything is stopped: once its parent ended, a process cannot be found through it.
    atClose = descendants();
    const since = Date.now();
    const check = (): void => {
      if (orphaned() || Date.now() - since >= STOP_MS) void endProcesses().finally(() => process.exit(130));
      else deadline = setTimeout(check, PARENT_POLL_MS);
    };
    deadline = setTimeout(check, ORPHAN_STOP_MS);
    void atClose.then(stop);
  };
  const events = ["end", "close", "error"];
  for (const event of events) stdin.on(event, closed);
  // Read, so that the end arrives; whatever is sent is dropped.
  stdin.resume();

  return {
    async finish() {
      for (const event of events) stdin.off(event, closed);
      stdin.pause();
      await endProcesses();
      clearTimeout(deadline);
    },
  };
}
