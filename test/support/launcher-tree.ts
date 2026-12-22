// A stdio MCP server behind a launcher that also runs something in the background (BUG-53): the shape in
// which processes stay behind. POSIX only (`sh`).

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAlive } from "../../src/shared/process-tree";

// A background child with a child of its own, holding none of the launcher's pipes, so that the client's
// close returns at once. Launcher, child and grandchild record their pids in the file given as $1.
const BACKGROUND = `sh -c 'sleep 60 & echo $! >> "$0"; echo $$ >> "$0"; wait' "$1" </dev/null >/dev/null 2>&1 &
echo $$ >> "$1"`;

/** `server` is the script the launcher runs with bun when it is to answer. */
export async function launcherTree(server: string) {
  const dir = await mkdtemp(join(tmpdir(), "karsa-mcp-tree-"));
  const pidFile = join(dir, "pids");
  const pids = (): number[] =>
    existsSync(pidFile) ? readFileSync(pidFile, "utf8").split("\n").filter(Boolean).map(Number) : [];
  return {
    dir,
    pids,
    /** Arguments of `sh`. A `mute` launcher reads stdin and never answers the handshake. */
    args(mode: "serves" | "mute"): string[] {
      const foreground = mode === "serves" ? '"$2" "$3"' : "cat >/dev/null";
      return ["-c", `${BACKGROUND}\n${foreground}\ntrue`, "launcher", pidFile, process.execPath, server];
    },
    /** The three pids, once all of them are recorded (fewer after 5 s: the caller's assertion fails). */
    async started(): Promise<number[]> {
      const until = Date.now() + 5000;
      while (pids().length < 3 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      return pids();
    },
    /** A failing test must not leave its processes running. */
    async cleanup(): Promise<void> {
      for (const pid of pids()) if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export type LauncherTree = Awaited<ReturnType<typeof launcherTree>>;
