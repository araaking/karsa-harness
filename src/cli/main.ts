#!/usr/bin/env bun
import { runCli } from "./cli";
import { realDeps } from "./deps";

const code = await runCli(process.argv.slice(2), realDeps());
// Let buffered output drain before exiting, so piped output is not cut off.
await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
await new Promise<void>((resolve) => process.stderr.write("", () => resolve()));
process.exit(code);
