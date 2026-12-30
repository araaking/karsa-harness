// End-to-end: what the desktop app relies on when it runs `karsa serve`. The ready file says where the
// server listens, and the engine, with every process its tools started, does not outlive the app.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json";
import { descendantPids, isPidAlive } from "../../src/shared/process-tree";
import { startKarsa, startKarsaUnderParent, type KarsaProcess, type KarsaRunOptions, type ParentedKarsa } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, REVIEW_OFF, sessionFolders, type Fixture } from "./support";

const TIMEOUT = 60_000;
/** The requirement: nothing is left this long after the app is gone. */
const GONE_MS = 2_000;
/** How long the app waits for a server it asked to stop, by closing its stdin. */
const QUIT_MS = 5_000;
const TOKEN = "serve-e2e-token-never-to-be-written";
const posixOnly = test.skipIf(process.platform === "win32");
/** Two sleepers: one in the process group of the shell, one that left it (`set -m`). */
const SLEEPERS = "set -m; sleep 60 & echo $! > own-group.pid; set +m; sleep 60 & echo $! > in-group.pid; wait";
/**
 * A `session_start` hook that does nothing until the file `arm` exists. Then it holds the first prompt of
 * a session, and with it the close of that session, until the file `go` exists; and it fails, so Karsa warns.
 */
const HOOK = "[ -e arm ] || exit 0; echo $$ > hook.pid; n=0; until [ -e go ] || [ $n -ge 1500 ]; do sleep 0.02; n=$((n+1)); done; touch hook-done; exit 1";

let fx: Fixture;
let ready = "";
let running: KarsaProcess[] = [];
let parents: ParentedKarsa[] = [];
let leftovers: number[] = [];
let streams = new AbortController();

beforeEach(() => {
  fx = makeFixture([{ toolCalls: [{ id: "call_bash_1", name: "bash", args: { command: SLEEPERS } }] }, { text: "done" }]);
  fx.writeConfig("none");
  ready = join(fx.root, "ready.json");
  running = [];
  parents = [];
  leftovers = [];
  streams = new AbortController();
});

afterEach(async () => {
  streams.abort();
  for (const parent of parents) parent.killParent();
  for (const p of running) leftovers.push(p.pid);
  for (const pid of leftovers) {
    if (!isPidAlive(pid)) continue;
    for (const child of await descendantPids(pid)) kill9(child);
    kill9(pid);
  }
  await Promise.all(running.map((p) => p.exited));
  await fx.cleanup();
});

function kill9(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

function options(): KarsaRunOptions {
  return { karsaHome: fx.home, cwd: fx.proj, memory: "none", env: { [KEY_NAME]: KEY_VALUE, KARSA_WEB_TOKEN: TOKEN }, timeoutMs: TIMEOUT };
}

const serveArgs = (...more: string[]) => ["serve", "--port", "0", "--ready-file", ready, ...more];

function startServe(...more: string[]): KarsaProcess {
  const p = startKarsa(serveArgs(...more), options());
  running.push(p);
  return p;
}

async function until(check: () => boolean, what: () => string, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what()}`);
    await Bun.sleep(15);
  }
}

interface Ready {
  api: number;
  port: number;
  pid: number;
  version: string;
}

async function readyInfo(stderr: () => string = () => ""): Promise<Ready> {
  await until(() => existsSync(ready), () => `the ready file\n${stderr()}`);
  return JSON.parse(readFileSync(ready, "utf8")) as Ready;
}

function api(port: number, path: string, body?: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    headers: { "content-type": "application/json", "x-karsa-token": TOKEN },
    ...(body !== undefined ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
}

async function openSession(port: number): Promise<string> {
  const created = await api(port, "/api/sessions", { cwd: fx.proj });
  expect(created.status).toBe(200);
  return ((await created.json()) as { sessionId: string }).sessionId;
}

const pidIn = (file: string): number => {
  const path = join(fx.proj, file);
  return existsSync(path) ? Number(readFileSync(path, "utf8").trim()) : 0;
};

/** Opens a session and lets the model run `SLEEPERS` in it; returns the pids of the two sleepers. */
async function runSleepers(port: number): Promise<number[]> {
  const id = await openSession(port);
  const events = await fetch(`http://127.0.0.1:${port}/api/sessions/${id}/events?token=${TOKEN}`, { signal: streams.signal });
  // Never answered: the server ends first.
  void api(port, `/api/sessions/${id}/prompt`, { text: "run it" }).catch(() => {});
  const reader = events.body!.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  let question: RegExpExecArray | null = null;
  while (question === null) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`the event stream ended without a permission question:\n${seen}`);
    seen += decoder.decode(value, { stream: true });
    question = /event: permission\ndata: (\{.*\})\n/.exec(seen);
  }
  const requestId = (JSON.parse(question[1]!) as { id: string }).id;
  expect((await api(port, `/api/sessions/${id}/permission`, { id: requestId, optionId: "allow_once" })).status).toBe(200);
  const files = ["own-group.pid", "in-group.pid"];
  await until(() => files.every((f) => pidIn(f) > 1), () => "the bash tool to start its processes");
  const pids = files.map(pidIn);
  leftovers.push(...pids);
  expect(pids.every(isPidAlive)).toBe(true);
  return pids;
}

function configureHook(): void {
  fx.writeConfig("none", "", `${REVIEW_OFF}\n[[hooks]]\nevent = "session_start"\ncommand = ${JSON.stringify(["/bin/sh", "-c", HOOK])}\n`);
}

/** Opens a session whose first prompt stays in `HOOK`; returns the pid of the hook. */
async function holdInHook(port: number): Promise<number> {
  writeFileSync(join(fx.proj, "arm"), "");
  const id = await openSession(port);
  // Never answered before the server stops.
  void api(port, `/api/sessions/${id}/prompt`, { text: "wait" }).catch(() => {});
  await until(() => pidIn("hook.pid") > 1, () => "the session_start hook");
  const pid = pidIn("hook.pid");
  leftovers.push(pid);
  return pid;
}

const release = () => writeFileSync(join(fx.proj, "go"), "");
const hookEnded = () => existsSync(join(fx.proj, "hook-done"));
const sessionLocks = () => sessionFolders(fx.home).filter((folder) => existsSync(join(folder, "session.jsonl.lock")));

/** `karsa serve --exit-on-stdin-close` under a parent of its own, ready. */
async function startUnderParent(): Promise<{ parent: ParentedKarsa; engine: number; port: number }> {
  const parent = startKarsaUnderParent(serveArgs("--exit-on-stdin-close"), options());
  parents.push(parent);
  const engine = await parent.pid;
  leftovers.push(engine);
  const info = await readyInfo();
  expect(info.pid).toBe(engine);
  return { parent, engine, port: info.port };
}

/** The pids still alive `ms` after `since`. */
async function survivors(pids: number[], since: number, ms: number): Promise<number[]> {
  while (pids.some(isPidAlive) && Date.now() - since < ms) await Bun.sleep(15);
  return pids.filter(isPidAlive);
}

test(
  "the ready file names the port, holds no token, is private, and is removed on stop",
  async () => {
    const p = startServe("--exit-on-stdin-close");
    const info = await readyInfo(p.stderr);
    expect(info).toEqual({ api: 1, port: expect.any(Number), pid: p.pid, version: pkg.version });
    expect((await api(info.port, "/api/health")).status).toBe(200);
    expect(readFileSync(ready, "utf8")).not.toContain(TOKEN);
    if (process.platform !== "win32") expect(statSync(ready).mode & 0o777).toBe(0o600);
    p.endInput();
    expect(await p.exited).toBe(130);
    expect(existsSync(ready)).toBe(false);
  },
  TIMEOUT,
);

posixOnly(
  "without --exit-on-stdin-close a closed stdin changes nothing, and Ctrl+C removes the ready file",
  async () => {
    const p = startServe();
    const info = await readyInfo(p.stderr);
    p.endInput();
    await Bun.sleep(500);
    expect((await api(info.port, "/api/health")).status).toBe(200);
    process.kill(p.pid, "SIGINT");
    expect(await p.exited).toBe(130);
    expect(existsSync(ready)).toBe(false);
  },
  TIMEOUT,
);

test(
  "a ready file that cannot be written stops the server with an error",
  async () => {
    writeFileSync(join(fx.root, "a-file"), "");
    ready = join(fx.root, "a-file", "ready.json");
    const p = startServe();
    expect(await p.exited).toBe(1);
    expect(p.stderr()).toContain("could not write the ready file");
  },
  TIMEOUT,
);

posixOnly(
  "closing stdin stops the server and its running tools",
  async () => {
    const p = startServe("--exit-on-stdin-close");
    const pids = await runSleepers((await readyInfo(p.stderr)).port);
    const since = Date.now();
    p.endInput();
    expect(await p.exited).toBe(130);
    expect(await survivors(pids, since, GONE_MS)).toEqual([]);
    expect(existsSync(ready)).toBe(false);
  },
  TIMEOUT,
);

posixOnly(
  "a killed parent takes the engine and every tool process with it within 2 seconds",
  async () => {
    const { parent, engine, port } = await startUnderParent();
    const pids = await runSleepers(port);
    const since = Date.now();
    parent.killParent();
    expect(await survivors([engine, ...pids], since, GONE_MS)).toEqual([]);
    expect(existsSync(ready)).toBe(false);
  },
  TIMEOUT,
);

posixOnly(
  "a server that ignores being asked to stop does not outlive a killed parent, nor does the engine",
  async () => {
    const stubborn = join(import.meta.dir, "..", "mcp", "stubborn-server.ts");
    fx.writeConfig("none", "", `${REVIEW_OFF}\n[mcp.servers.stubborn]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(stubborn)}]\n`);
    const { parent, engine, port } = await startUnderParent();
    await openSession(port);
    const servers = await descendantPids(engine);
    leftovers.push(...servers);
    expect(servers.filter(isPidAlive).length).toBeGreaterThan(0);
    const since = Date.now();
    parent.killParent();
    expect(await survivors([engine, ...servers], since, GONE_MS)).toEqual([]);
    expect(existsSync(ready)).toBe(false);
  },
  TIMEOUT,
);

posixOnly(
  "a warning written after the parent is gone does not stop the cleanup",
  async () => {
    configureHook();
    const { parent, engine, port } = await startUnderParent();
    const pids = await runSleepers(port);
    await holdInHook(port);
    const since = Date.now();
    parent.killParent();
    await until(() => !existsSync(ready), () => "the server to start stopping", GONE_MS);
    release();
    expect(await survivors([engine, ...pids], since, GONE_MS)).toEqual([]);
    // The hook ended by itself, so Karsa had its failure to report.
    expect(hookEnded()).toBe(true);
  },
  TIMEOUT,
);

posixOnly(
  "with the parent still there, a cleanup of more than a second completes",
  async () => {
    configureHook();
    const p = startServe("--exit-on-stdin-close");
    const { port } = await readyInfo(p.stderr);
    await holdInHook(port);
    expect(sessionLocks()).toHaveLength(1);
    p.endInput();
    await Bun.sleep(1_800);
    release();
    expect(await p.exited).toBe(130);
    expect(hookEnded()).toBe(true);
    expect(p.stderr()).toContain('session_start hook "/bin/sh" failed');
    // The session was closed to the end: its log was released.
    expect(sessionLocks()).toEqual([]);
  },
  TIMEOUT,
);

posixOnly(
  "with the parent still there, a cleanup that does not end is cut off before the parent gives up",
  async () => {
    configureHook();
    const p = startServe("--exit-on-stdin-close");
    const { port } = await readyInfo(p.stderr);
    const hook = await holdInHook(port);
    const since = Date.now();
    p.endInput();
    expect(await p.exited).toBe(130);
    expect(Date.now() - since).toBeGreaterThan(3_500);
    expect(Date.now() - since).toBeLessThan(QUIT_MS);
    expect(await survivors([hook], since, QUIT_MS)).toEqual([]);
  },
  TIMEOUT,
);

posixOnly(
  "a parent killed while the cleanup is still running takes the engine with it within 2 seconds",
  async () => {
    configureHook();
    const { parent, engine, port } = await startUnderParent();
    const hook = await holdInHook(port);
    parent.closeInput();
    await Bun.sleep(1_500);
    expect(isPidAlive(engine)).toBe(true);
    const since = Date.now();
    parent.killParent();
    expect(await survivors([engine, hook], since, GONE_MS)).toEqual([]);
  },
  TIMEOUT,
);
