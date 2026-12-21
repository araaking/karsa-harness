import { spawn } from "node:child_process";
import { filterSecretEnv } from "../../core/secret-env";
import { errorMessage } from "../../shared/errors";
import { killGroupNow } from "../../shared/process-tree";

export interface CliResult {
  /** Exit code; null when the process could not start or was killed on timeout. */
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CliRunOptions {
  cwd: string;
  /** Extra env on top of the process env (settings env, sandbox). */
  env?: Record<string, string>;
  /** The environment the child's is built from. Default: the process env. */
  baseEnv?: Record<string, string | undefined>;
  timeoutMs?: number;
  /** Text written to stdin (UTF-8), then stdin is closed. */
  stdin?: string;
}

/** Runs the CLI with an argument array. Injectable so tests can fake it. */
export type CliRunner = (command: string, args: string[], options: CliRunOptions) => Promise<CliResult>;

export const DEFAULT_CLI_TIMEOUT_MS = 60_000;
/** Each of stdout and stderr keeps at most this much; the rest is dropped (the child is not slowed down). */
export const MAX_CLI_STREAM_BYTES = 4 * 1024 * 1024;

/**
 * Environment for every child process: the process env without secret-looking variables (the LLM
 * and web keys Karsa itself runs on never reach ingatan), plus its own `INGATAN_*` settings, plus
 * the settings env (a deliberate choice of the operator, so it may carry a key), plus the agent
 * identity lock.
 */
export function buildChildEnv(
  extra: Record<string, string> | undefined,
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const own = Object.keys(base).filter((k) => k.toUpperCase().startsWith("INGATAN_"));
  const env = filterSecretEnv(base, own);
  Object.assign(env, extra ?? {});
  env.INGATAN_AGENT = "karsa";
  // Karsa never sets INGATAN_BUSINESS; one the user exported themselves is their choice.
  env.PYTHONIOENCODING = "utf-8";
  env.PYTHONUTF8 = "1";
  return env;
}

/**
 * Spawns without a shell. Never throws: a spawn error or a timeout comes back as `code: null`
 * with the reason in `stderr`.
 */
export const runCli: CliRunner = (command, args, options) =>
  new Promise((resolve) => {
    const out = new BoundedBuffer(MAX_CLI_STREAM_BYTES);
    const err = new BoundedBuffer(MAX_CLI_STREAM_BYTES);
    const timeoutMs = options.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS;
    let settled = false;
    let timedOut = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (code: number | null, extraErr = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        code,
        stdout: out.text(),
        stderr: err.text() + extraErr,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      // The whole tree: a launcher (uv, a Python shim) starts the real worker as a child.
      if (child?.pid !== undefined) void killGroupNow(child.pid);
      else child?.kill();
      finish(null, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: buildChildEnv(options.env, options.baseEnv),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
        // Its own process group on POSIX, so a timeout can end the children too.
        detached: process.platform !== "win32",
      });
    } catch (e) {
      finish(null, `failed to start: ${errorMessage(e)}`);
      return;
    }
    child.stdout?.on("data", (d: Buffer) => out.push(d));
    child.stderr?.on("data", (d: Buffer) => err.push(d));
    child.on("error", (e) => finish(null, `failed to start: ${e.message}`));
    child.on("close", (code) => {
      if (!timedOut) finish(code);
    });
    child.stdin?.on("error", () => {});
    if (options.stdin !== undefined) child.stdin?.write(options.stdin, "utf8");
    child.stdin?.end();
  });

/** Collects chunks up to a byte limit; later data is counted and dropped. */
class BoundedBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  private dropped = 0;
  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    const room = this.limit - this.size;
    if (room <= 0) {
      this.dropped += chunk.length;
      return;
    }
    const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
    this.chunks.push(kept);
    this.size += kept.length;
    this.dropped += chunk.length - kept.length;
  }

  text(): string {
    const body = Buffer.concat(this.chunks).toString("utf8");
    return this.dropped > 0 ? `${body}\n[output truncated: ${this.dropped} more bytes dropped]` : body;
  }
}
