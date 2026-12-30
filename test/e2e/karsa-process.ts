// The ONE way end-to-end tests start `karsa`. Every run is a real subprocess (`bun src/cli/main.ts`,
// or a compiled executable).
//
// SAFETY, checked by `assertSafeSpawn` before anything is spawned:
//  - KARSA_HOME is a temp folder (never the real ~/.karsa).
//  - memory "none": the command can only be a run/chat/doctor/setup, and the config (or `--memory none`
//    for setup) must say provider "none", so no ingatan process can start.
//  - memory "ingatan" (the real provider): INGATAN_HOME is a temp folder inside the ingatan sandbox
//    (test/memory/sandbox.ts), the cwd is inside that same sandbox, and INGATAN_BUSINESS is not set.
//  - INGATAN_BUSINESS is stripped from the inherited environment in every case.

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "smol-toml";
import { assertSandboxEnv, type Sandbox } from "../memory/sandbox";

export const REPO_ROOT = resolve(import.meta.dir, "..", "..");
export const MAIN = join(REPO_ROOT, "src", "cli", "main.ts");

export interface KarsaRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface KarsaRunOptions {
  /** Temp KARSA_HOME. Required. */
  karsaHome: string;
  /** Working directory of the process: a temp project folder. Required. */
  cwd: string;
  /** What the run is allowed to reach. */
  memory: "none" | { sandbox: Sandbox };
  /** Extra environment (for example the API key variable). Must not contain KARSA_HOME or INGATAN_*. */
  env?: Record<string, string>;
  /** Text fed to the process on stdin (for `chat`). Default: no input (closed). */
  stdin?: string;
  timeoutMs?: number;
  /** A compiled `karsa` to start instead of `bun src/cli/main.ts`. */
  executable?: string;
}

function commandLine(args: string[], opts: KarsaRunOptions): string[] {
  return opts.executable !== undefined ? [opts.executable, ...args] : [process.execPath, MAIN, ...args];
}

function inside(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isTempDir(p: string): boolean {
  return inside(realOrSelf(tmpdir()), realOrSelf(p));
}

function removeNames(env: Record<string, string>, names: string[]): void {
  const lower = new Set(names.map((n) => n.toLowerCase()));
  for (const k of Object.keys(env)) if (lower.has(k.toLowerCase())) delete env[k];
}

/** Throws unless this spawn can only touch temp folders. `env` is the FINAL environment of the child. */
export function assertSafeSpawn(args: string[], env: Record<string, string>, opts: KarsaRunOptions): void {
  const home = env.KARSA_HOME;
  if (!home) throw new Error("SAFETY: KARSA_HOME is not set for the karsa subprocess");
  if (!isTempDir(home)) throw new Error(`SAFETY: KARSA_HOME ${home} is not inside the system temp folder`);
  if (inside(join(homedir(), ".karsa"), home)) throw new Error("SAFETY: KARSA_HOME points at the real ~/.karsa");
  if (!isTempDir(opts.cwd)) throw new Error(`SAFETY: cwd ${opts.cwd} is not inside the system temp folder`);
  if (Object.keys(env).some((k) => k.toLowerCase() === "ingatan_business")) {
    throw new Error("SAFETY: INGATAN_BUSINESS must never be set");
  }

  if (opts.memory === "none") {
    const command = args[0];
    // The bare version line of a compiled binary: it loads no config and touches nothing.
    const versionOfExecutable = opts.executable !== undefined && args.length === 1 && command === "--version";
    if (!versionOfExecutable && command !== "run" && command !== "chat" && command !== "doctor" && command !== "setup" && command !== "trajectory" && command !== "acp" && command !== "trust" && command !== "serve") {
      throw new Error(`SAFETY: the e2e helper only runs run, chat, doctor, setup, trajectory, acp or serve (got "${command}")`);
    }
    // Even when memory is off, never leave the real ingatan home reachable.
    const ih = env.INGATAN_HOME;
    if (!ih || !isTempDir(ih)) throw new Error("SAFETY: INGATAN_HOME must be a temp folder even when memory is none");
    if (command === "setup") {
      const i = args.indexOf("--memory");
      if (i < 0 || args[i + 1] !== "none") throw new Error('SAFETY: with memory "none", setup must be run with --memory none');
    } else {
      const configFile = join(home, "config.toml");
      if (!existsSync(configFile)) throw new Error(`SAFETY: no config at ${configFile}; cannot prove the memory provider is none`);
      const cfg = parse(readFileSync(configFile, "utf8")) as { memory?: { provider?: unknown } };
      if (cfg.memory?.provider !== "none") throw new Error('SAFETY: the config does not say [memory] provider = "none"');
    }
    return;
  }

  // The real memory provider: only inside the ingatan sandbox.
  assertSandboxEnv({ INGATAN_HOME: env.INGATAN_HOME ?? "", ...(env.INGATAN_BUSINESS ? { INGATAN_BUSINESS: env.INGATAN_BUSINESS } : {}) }, opts.cwd, opts.memory.sandbox.root);
  if (env.INGATAN_HOME !== opts.memory.sandbox.env.INGATAN_HOME) {
    throw new Error("SAFETY: INGATAN_HOME is not the sandbox's own home");
  }
  if (!inside(opts.memory.sandbox.root, home) && !isTempDir(home)) throw new Error("SAFETY: KARSA_HOME is not a temp folder");
}

/** Builds the child's environment: the inherited one, cleaned, plus the temp homes. */
export function buildEnv(opts: KarsaRunOptions): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  removeNames(env, ["INGATAN_BUSINESS", "INGATAN_AGENT", "INGATAN_HOME", "KARSA_HOME", "NO_COLOR", "KARSA_TRUST_PROJECT"]);
  for (const k of Object.keys(opts.env ?? {})) {
    if (/^(KARSA_HOME|INGATAN_)/i.test(k)) throw new Error(`SAFETY: pass ${k} through the dedicated options, not env`);
  }
  // Windows may spell the inherited one `Path`, and both would be passed on.
  if (opts.env?.PATH !== undefined) removeNames(env, ["PATH"]);
  Object.assign(env, opts.env ?? {});
  env.KARSA_HOME = opts.karsaHome;
  env.NO_COLOR = "1";
  // E2E fixture projects are the test author's own folders: trust them unless a test opts out.
  env.KARSA_TRUST_PROJECT = opts.env?.KARSA_TRUST_PROJECT ?? "1";
  env.INGATAN_HOME = opts.memory === "none" ? join(opts.karsaHome, "unused-ingatan-home") : opts.memory.sandbox.env.INGATAN_HOME!;
  return env;
}

/** Runs `karsa <args>` in `opts.cwd` and collects exit code, stdout and stderr. */
export async function runKarsa(args: string[], opts: KarsaRunOptions): Promise<KarsaRun> {
  if (!opts.karsaHome) throw new Error("SAFETY: karsaHome is required");
  const env = buildEnv(opts);
  assertSafeSpawn(args, env, opts);

  const timeoutMs = opts.timeoutMs ?? (opts.memory === "none" ? 60_000 : 240_000);
  const proc = Bun.spawn(commandLine(args, opts), {
    cwd: opts.cwd,
    env,
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code: timedOut ? null : code, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null) proc.kill(); // never leave a process behind, even when the caller throws
  }
}

/** A running `karsa` you talk to while it runs (`karsa acp`): same safety checks as `runKarsa`. */
export interface KarsaProcess {
  readonly pid: number;
  /** Every complete line written to stdout so far. */
  readonly stdoutLines: string[];
  /** Everything written to stderr so far. */
  stderr(): string;
  /** Writes one line to stdin. */
  sendLine(line: string): void;
  /** Closes stdin (end of input). */
  endInput(): void;
  /** Resolves with the exit code once the process ends; `null` when it had to be killed. */
  readonly exited: Promise<number | null>;
  /** Waits until `check()` is true (polling), or throws after `timeoutMs`. */
  waitFor(check: () => boolean, what: string, timeoutMs?: number): Promise<void>;
  kill(): void;
}

export function startKarsa(args: string[], opts: KarsaRunOptions): KarsaProcess {
  if (!opts.karsaHome) throw new Error("SAFETY: karsaHome is required");
  const env = buildEnv(opts);
  assertSafeSpawn(args, env, opts);
  const proc = Bun.spawn(commandLine(args, opts), {
    cwd: opts.cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdoutLines: string[] = [];
  let stderrText = "";
  let killed = false;

  const pump = async (stream: ReadableStream<Uint8Array>, onText: (t: string) => void): Promise<void> => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) onText(decoder.decode(chunk, { stream: true }));
  };
  let buffer = "";
  const out = pump(proc.stdout, (t) => {
    buffer += t;
    let i = buffer.indexOf("\n");
    while (i >= 0) {
      stdoutLines.push(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
      i = buffer.indexOf("\n");
    }
  });
  const err = pump(proc.stderr, (t) => (stderrText += t));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const timer = setTimeout(() => {
    killed = true;
    proc.kill();
  }, timeoutMs);
  const exited = (async () => {
    const code = await proc.exited;
    await Promise.allSettled([out, err]);
    clearTimeout(timer);
    return killed ? null : code;
  })();

  return {
    pid: proc.pid,
    stdoutLines,
    stderr: () => stderrText,
    sendLine(line) {
      proc.stdin.write(`${line}\n`);
      proc.stdin.flush();
    },
    endInput() {
      proc.stdin.end();
    },
    exited,
    async waitFor(check, what, waitMs = 30_000) {
      const start = Date.now();
      while (!check()) {
        if (Date.now() - start > waitMs) throw new Error(`timed out waiting for ${what}
stderr: ${stderrText.slice(-1500)}`);
        await new Promise((r) => setTimeout(r, 15));
      }
    },
    kill() {
      killed = true;
      proc.kill();
    },
  };
}

/** A `karsa` started by a parent of its own, for tests of what happens when that parent is killed. */
export interface ParentedKarsa {
  /** Resolves with the pid of `karsa`. */
  readonly pid: Promise<number>;
  /** `kill -9` on the parent: nobody tells `karsa`, its pipes just close. */
  killParent(): void;
  /** The parent closes the stdin of `karsa` and stays alive. */
  closeInput(): void;
}

/** Same safety checks as `runKarsa`; test/e2e/parent-of-karsa.ts stands between the test and `karsa`. */
export function startKarsaUnderParent(args: string[], opts: KarsaRunOptions): ParentedKarsa {
  if (!opts.karsaHome) throw new Error("SAFETY: karsaHome is required");
  const env = buildEnv(opts);
  assertSafeSpawn(args, env, opts);
  const parent = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "parent-of-karsa.ts"), ...commandLine(args, opts)], {
    cwd: opts.cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  const pid = (async () => {
    let text = "";
    for await (const chunk of parent.stdout) {
      text += new TextDecoder().decode(chunk);
      if (text.includes("\n")) break;
    }
    const n = Number(text.trim());
    if (!Number.isInteger(n) || n <= 1) throw new Error(`the parent of karsa did not report a pid (got "${text}")`);
    return n;
  })();
  return {
    pid,
    killParent: () => parent.kill("SIGKILL"),
    closeInput() {
      parent.stdin.write("close\n");
      parent.stdin.flush();
    },
  };
}
