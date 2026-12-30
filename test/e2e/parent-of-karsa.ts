// Stands in for the desktop app in end-to-end tests: starts the command given to it with its stdin held
// open, reports the pid, and waits to be killed. Start it only through `startKarsaUnderParent`.

const child = Bun.spawn(process.argv.slice(2), { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
process.stdout.write(`${child.pid}\n`);
// A line from the test: close the child's stdin and stay, as an app that is quitting does.
process.stdin.once("data", () => void child.stdin.end());
await child.exited;
process.exit(0);

export {};
