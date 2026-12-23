#!/usr/bin/env -S bun --no-env-file --config=/dev/null
// Those flags matter: Bun reads `bunfig.toml` (its `preload` runs code) and `.env` of the current folder
// before this file does. Every launcher must pass them (the shims of scripts/install.* do).
import { runCli } from "./cli";
import { realDeps } from "./deps";
import { errorMessage } from "../shared/errors";
import { restoreTerminal } from "./ui/terminal-state";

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
if (!process.execArgv.includes("--no-env-file") || !process.execArgv.some((a) => a.startsWith("--config="))) {
  process.stderr.write(
    "warning: karsa was started without --no-env-file and --config, so Bun loads the .env and bunfig.toml " +
      "of the current folder. Run scripts/install.sh (Windows: scripts\\install.ps1) again.\n",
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

const code = await runCli(process.argv.slice(2), realDeps());
// Let buffered output drain before exiting, so piped output is not cut off.
await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
process.exit(code);
