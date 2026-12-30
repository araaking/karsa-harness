// A stand-in for `npx` starting the ACP agent, for tests only: `bun fake-npx.ts <folder> <npx arguments>`. Like
// the real one it writes a line that is not protocol and leaves a process running; then it is the fake agent,
// playing `<folder>/script.json`. What it was started with goes into the same folder:
//   argv, pids, children   one line per start: its arguments, its own pid, the pid it left running
//   env.json               the environment of the last start

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveFakeAcpAgent, type FakeAcpScript } from "./fake-acp-agent";
import { idleChild } from "./fake-program";

const [folder, ...args] = process.argv.slice(2) as [string, ...string[]];
const at = (name: string): string => join(folder, name);

appendFileSync(at("argv"), `${args.join(" ")}\n`);
appendFileSync(at("pids"), `${process.pid}\n`);
writeFileSync(at("env.json"), JSON.stringify(process.env));
appendFileSync(at("children"), `${idleChild().pid}\n`);
process.stdout.write("npm warn exec The following package was not found and will be installed\n");
await serveFakeAcpAgent(JSON.parse(readFileSync(at("script.json"), "utf8")) as FakeAcpScript);
