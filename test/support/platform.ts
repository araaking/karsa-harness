// What the tests need to know about the system they run on.

import type { Subprocess } from "bun";
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolveShell } from "../../src/tools/shell";

const WINDOWS = process.platform === "win32";

type TestArgs = [name: string, run: () => void | Promise<unknown>, timeoutMs?: number];

/**
 * `test`, skipped on Windows. The reason says what Windows lacks and becomes part of the name, so the skips of
 * a run can be listed and counted (`grep -c "posix only:"`). A test that fails on Windows because Karsa does
 * something wrong there is not one for this: it stays red.
 */
export function posixOnly(reason: string): (...args: TestArgs) => void {
  return (name, run, timeoutMs) => {
    if (WINDOWS) test.skip(`${name} [posix only: ${reason}]`, run, timeoutMs);
    else test(name, run, timeoutMs);
  };
}

/** Checks a file's permission bits. Windows has none (every file reads as 0666), so there it checks nothing. */
export function expectMode(path: string, mode: number): void {
  if (!WINDOWS) expect(statSync(path).mode & 0o777).toBe(mode);
}

/**
 * Checks that a child that kills itself did, and did not run to its end. Windows has no signals: the process
 * ends with a failing exit code.
 */
export function expectKilled(child: Pick<Subprocess, "signalCode" | "exitCode">): void {
  if (!WINDOWS) expect(child.signalCode).toBe("SIGKILL");
  else expect([null, 0]).not.toContain(child.exitCode);
}

/**
 * Shell text that writes the pid of `$!` or `$$` to a file in the working folder, as the operating system (and
 * so `process.kill`) knows it. Git Bash has pids of its own. It names the Windows one in /proc, which for `$!`
 * is only that of the program once the forked shell has started it.
 */
export function writePid(which: "$!" | "$$", file: string): string {
  if (!WINDOWS) return `echo ${which} > ${file}`;
  const started = `while case "$(cat /proc/$p/exename)" in *sh|*sh.exe) true ;; *) false ;; esac; do sleep 0.05; done; `;
  return `p=${which}; ${which === "$!" ? started : ""}w=$(cat /proc/$p/winpid); echo $w > ${file}`;
}

/** A folder as the shell of the bash tool prints it: Git Bash has its own names (`/c/work`, `/tmp`). */
export function shellPath(folder: string): string {
  if (!WINDOWS) return folder;
  return execFileSync(resolveShell(), ["-c", 'cygpath -u "$KARSA_TEST_PATH"'], {
    env: { ...process.env, KARSA_TEST_PATH: folder },
    encoding: "utf8",
  }).trim();
}
