#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// Those flags matter: Bun reads `bunfig.toml` (its `preload` runs code) and `.env` of the current folder
// before this file does. Every launcher must pass them (the shims of scripts/install.* do).
import { resolve } from "node:path";
import { runCli } from "./cli";
import { realDeps } from "./deps";
import { errorMessage } from "../shared/errors";
import { GREP_REGEX_CHILD_ARG, ignoreProgramsInWorkingFolder, isCompiled } from "../shared/runtime";
import { shimRefresh, startedWithLauncherFlags } from "./launcher";
import { restoreTerminal } from "./ui/terminal-state";

ignoreProgramsInWorkingFolder(process.env, process.platform);

// In `karsa acp` stdout belongs to the protocol: one JSON-RPC message per line and nothing else.
// A stray console.log anywhere (our code or a library) must not corrupt it, so it goes to stderr.
if (process.argv[2] === "acp") {
  const toStderr = (...args: unknown[]): void => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  // A client that went away must not crash us with EPIPE; the end of its input is what stops us.
  process.stdout.on("error", () => {});
}

// An old shim, or `bun run` by hand. Too late to stop what Bun already loaded, but not too late to say.
// The compiled executable has no launcher: it is built not to load either file (scripts/build-engine.sh).
if (!isCompiled() && !startedWithLauncherFlags(process.execArgv)) {
  process.stderr.write(
    "warning: karsa was started without --no-env-file and --config, so Bun loads the .env and bunfig.toml " +
      "of the current folder. Rewrite the launcher with:\n" +
      `  ${shimRefresh(process.platform, resolve(import.meta.dir, "..", "..")).manual}\n`,
  );
}

// Last resort for a bug nobody caught: give the terminal back, say one line, fail.
function crash(error: unknown): void {
  restoreTerminal();
  try {
    if (process.stdin.isTTY) process.stdin.setRawMode(false);
    process.stderr.write(`error: ${errorMessage(error).split("\n")[0]}\n`);
  } catch {
    // The terminal is gone; the exit code still says it.
  }
  process.exit(1);
}
process.on("uncaughtException", crash);
process.on("unhandledRejection", crash);

// The executable has no source file to start as a child, so `grep` starts the executable again with
// this argument (src/tools/grep-regex.ts). Not a command: it answers over IPC until it is killed.
if (isCompiled() && process.argv[2] === GREP_REGEX_CHILD_ARG) {
  await import("../tools/grep-regex-child");
} else {
  const code = await runCli(process.argv.slice(2), realDeps());
  // Let buffered output drain before exiting, so piped output is not cut off.
  await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
  process.exit(code);
}
