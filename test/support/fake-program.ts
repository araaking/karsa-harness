// Stand-ins for programs Karsa starts (`claude`, `npx`, `rg`), written in TypeScript and run by the bun that
// runs the tests, so that they work the same on every system.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const WINDOWS = process.platform === "win32";

/**
 * Makes `name` in the folder `bin` run `script` with `first` in front of its own arguments; returns its path. On
 * Windows it is a `.cmd` file, which is what npm installs there (`npx.cmd`, `claude.cmd`).
 */
export function fakeProgram(bin: string, name: string, script: string, first: readonly string[] = []): string {
  mkdirSync(bin, { recursive: true });
  const command = [process.execPath, "--no-env-file", script, ...first].map((arg) => `"${arg}"`).join(" ");
  const path = join(bin, WINDOWS ? `${name}.cmd` : name);
  writeFileSync(path, WINDOWS ? `@${command} %*\r\n` : `#!/bin/sh\nexec ${command} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

let shared: string | undefined;

/**
 * The same for a program that is one process in real life too. The shell script becomes its program (`exec`), but
 * a `.cmd` file runs under a cmd.exe, and ending that leaves the program behind. So on Windows it is a compiled
 * executable, built once and used by every test of a file: what it is to do goes through the environment, and
 * the file ends with `afterAll(removeFakeExecutables)`.
 */
export function fakeExecutable(bin: string, name: string, script: string): string {
  if (!WINDOWS) return fakeProgram(bin, name, script);
  shared ??= mkdtempSync(join(tmpdir(), "karsa-fake-program-"));
  const path = join(shared, `${name}.exe`);
  if (!existsSync(path)) {
    const flags = ["--compile", "--no-compile-autoload-dotenv", "--no-compile-autoload-bunfig"];
    const built = spawnSync(process.execPath, ["build", ...flags, script, "--outfile", path], { cwd: shared, encoding: "utf8" });
    if (built.status !== 0) throw new Error(`could not build ${name}: ${built.stdout}${built.stderr}`);
  }
  return path;
}

export function removeFakeExecutables(): void {
  // Windows deletes no executable that is still ending.
  if (shared !== undefined) rmSync(shared, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  shared = undefined;
}

/** `PATH` for a copy of `process.env`, which on Windows may already hold it as `Path`: both would be passed on. */
export function pathEnv(path: string): Record<string, string | undefined> {
  const others = Object.keys(process.env).filter((name) => name !== "PATH" && name.toUpperCase() === "PATH");
  return { ...Object.fromEntries(others.map((name) => [name, undefined])), PATH: path };
}

/** `bin`, then the programs of the system, but no other `claude` or `npx`: a test never starts the real ones. */
export function onlyFakes(bin: string): string {
  if (!WINDOWS) return `${bin}:/usr/bin:/bin`;
  const real = (dir: string) => ["claude", "npx"].some((name) => ["", ".exe", ".cmd", ".bat", ".com"].some((ext) => existsSync(join(dir, name + ext))));
  return [bin, ...(process.env.PATH ?? "").split(delimiter).filter((dir) => dir !== "" && !real(dir))].join(delimiter);
}

/** A process that does nothing for a minute and holds none of the caller's pipes, for a tree that must be ended. */
export function idleChild(): ChildProcess {
  // Not in the caller's folder, which a test deletes.
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { cwd: tmpdir(), stdio: "ignore" });
  child.unref();
  return child;
}
