// The state folder of `test/mcp/stateful-server.ts`: which processes it started and what ran.

import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const STATEFUL_SERVER = join(import.meta.dir, "..", "mcp", "stateful-server.ts");

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function until(check: () => boolean, ms = 8000): Promise<boolean> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

export async function serverState() {
  const dir = await mkdtemp(join(tmpdir(), "karsa-mcpstate-"));
  const lines = (file: string): string[] => {
    try {
      return readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean);
    } catch {
      return [];
    }
  };
  const pids = () => lines("pids").map(Number);
  return {
    dir,
    /** Every process the server was started as, in order. */
    pids,
    /** How often `append` or `append_crash` ran. */
    executed: () => lines("executed").length,
    /** Kills the server from outside, between two calls. Its client has seen it end when this returns. */
    async kill(): Promise<void> {
      const pid = pids().at(-1)!;
      process.kill(pid, "SIGKILL");
      await until(() => !alive(pid));
      // Elsewhere a killed child answers signal 0 until its parent has collected it. On Windows it is gone at
      // once, and the client, which is this process, still has the event before it.
      if (process.platform === "win32") await new Promise((r) => setTimeout(r, 200));
    },
    async cleanup(): Promise<void> {
      // Only processes this server started (they wrote their own pids).
      for (const pid of pids()) if (alive(pid)) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export type ServerState = Awaited<ReturnType<typeof serverState>>;
