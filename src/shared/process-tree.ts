// Ending a child process together with everything it started. One implementation for bash, verify,
// the MCP servers and the memory server.

import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";

const TASKKILL_GIVE_UP_MS = 5_000;
const PS_TIMEOUT_MS = 2_000;
const AFTER_KILL_WAIT_MS = 1_000;
const POLL_MS = 25;

/** True while a process with this pid exists (a permission error counts as alive). */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

/** Signals the process group when `pid` leads one, else the process alone. POSIX only. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    signalPid(pid, signal); // not a group leader (or gone)
  }
}

/** `[pid, ppid]` of every process: `/proc` on Linux, `ps` elsewhere. Empty when neither works. */
async function processTable(): Promise<[number, number][]> {
  if (process.platform === "linux") {
    try {
      const pids = (await readdir("/proc")).filter((n) => /^\d+$/.test(n));
      const rows = await Promise.all(
        pids.map(async (n): Promise<[number, number] | undefined> => {
          try {
            // `pid (comm) state ppid …`; comm may hold spaces and brackets, so read after the last `)`.
            const stat = await readFile(`/proc/${n}/stat`, "utf8");
            const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
            return Number.isInteger(ppid) ? [Number(n), ppid] : undefined;
          } catch {
            return undefined; // ended while we were reading
          }
        }),
      );
      return rows.filter((r) => r !== undefined);
    } catch {
      return [];
    }
  }
  return new Promise((resolve) => {
    execFile("ps", ["-A", "-o", "pid=,ppid="], { timeout: PS_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(
        stdout
          .split("\n")
          .map((l) => l.trim().split(/\s+/).map(Number))
          .filter((p): p is [number, number] => p.length === 2 && p.every(Number.isInteger)),
      );
    });
  });
}

/** Every descendant of `pid` (children first level first). POSIX only; `[]` on Windows. */
export async function descendantPids(pid: number): Promise<number[]> {
  if (process.platform === "win32") return [];
  const children = new Map<number, number[]>();
  for (const [child, parent] of await processTable()) {
    const list = children.get(parent);
    if (list) list.push(child);
    else children.set(parent, [child]);
  }
  const out: number[] = [];
  const seen = new Set([pid]);
  const queue = [pid];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    for (const child of children.get(next) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

function taskkill(pid: number): Promise<void> {
  return new Promise((resolve) => {
    try {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
      const giveUp = setTimeout(() => {
        killer.kill();
        resolve();
      }, TASKKILL_GIVE_UP_MS);
      const done = () => {
        clearTimeout(giveUp);
        resolve();
      };
      killer.on("error", () => {
        signalPid(pid, "SIGKILL");
        done();
      });
      killer.on("close", done);
    } catch {
      signalPid(pid, "SIGKILL");
      resolve();
    }
  });
}

/**
 * Force-kills a process that was started as its own group leader (`detached: true`), group included.
 * Synchronous on POSIX; on Windows the returned promise resolves when `taskkill` finished. Never throws.
 */
export function killGroupNow(pid: number): Promise<void> {
  if (process.platform === "win32") return taskkill(pid);
  signalGroup(pid, "SIGKILL");
  return Promise.resolve();
}

/**
 * Asks a process tree to end (SIGTERM), waits up to `graceMs`, then force-kills what is left. The
 * descendants are collected before the first signal, so a server started through a launcher
 * (`sh -c`, npx, uvx) goes too even though the launcher does not lead a process group. Never throws.
 */
export async function terminateTree(pid: number, graceMs: number): Promise<void> {
  if (process.platform === "win32") return taskkill(pid);
  const tree = [pid, ...(await descendantPids(pid))];
  const anyAlive = () => tree.some(isPidAlive);
  const waitUntilGone = async (ms: number) => {
    const until = Date.now() + ms;
    while (anyAlive() && Date.now() < until) await new Promise((r) => setTimeout(r, POLL_MS));
  };
  signalGroup(pid, "SIGTERM");
  for (const child of tree.slice(1)) signalPid(child, "SIGTERM");
  await waitUntilGone(graceMs);
  if (!anyAlive()) return;
  signalGroup(pid, "SIGKILL");
  for (const child of tree.slice(1)) if (isPidAlive(child)) signalPid(child, "SIGKILL");
  await waitUntilGone(AFTER_KILL_WAIT_MS);
}

/** What ending its server takes of a library's stdio transport. */
export interface ServerTransport {
  /** The server's pid while the transport holds it, else null. */
  readonly pid: number | null;
  close(): Promise<void>;
}

/**
 * The close function of a server a library started for us (an MCP transport), ending everything the server
 * started too. Call it before the library uses `transport`: the tree is listed in front of the first close
 * of the transport, because the library also closes it by itself (a failed handshake) and forgets the pid,
 * and once a launcher ends, its children cannot be found through it.
 *
 * The function runs `closeClient`, force-ends the tree when that takes longer than `graceMs`, then ends
 * whatever is left of it. Without a `transport` (a remote server) only the time limit applies. It never
 * throws, and later calls return the first promise.
 */
export function treeCloser(
  transport: ServerTransport | undefined,
  closeClient: () => Promise<unknown>,
  graceMs: number,
): () => Promise<void> {
  let listed: Promise<number[]> | undefined;
  const processes = (): Promise<number[]> =>
    (listed ??= (async () => {
      const pid = transport?.pid;
      return pid ? [pid, ...(await descendantPids(pid))] : [];
    })());
  if (transport) {
    const closeTransport = transport.close.bind(transport);
    transport.close = async () => {
      await processes();
      await closeTransport();
    };
  }

  let closing: Promise<void> | undefined;
  return () =>
    (closing ??= (async () => {
      const tree = await processes();
      const pid = tree[0];
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killer = new Promise<void>((resolve) => {
        killTimer = setTimeout(() => {
          // Awaited: a fire-and-forget kill races process exit and can orphan the server.
          if (pid) void terminateTree(pid, graceMs).then(resolve, resolve);
          else resolve();
        }, graceMs);
      });
      try {
        await Promise.race([closeClient().catch(() => {}), killer]);
      } finally {
        if (killTimer) clearTimeout(killTimer);
      }
      await Promise.all(tree.filter(isPidAlive).map((p) => terminateTree(p, graceMs)));
    })());
}
