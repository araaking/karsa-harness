#!/usr/bin/env bun
import { runCli } from "./cli";
import { realDeps } from "./deps";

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

const code = await runCli(process.argv.slice(2), realDeps());
// Let buffered output drain before exiting, so piped output is not cut off.
await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
process.exit(code);
