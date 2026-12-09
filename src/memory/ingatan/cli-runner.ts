import { spawn } from "node:child_process";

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
  timeoutMs?: number;
  /** Text written to stdin (UTF-8), then stdin is closed. */
  stdin?: string;
}

/** Runs the CLI with an argument array. Injectable so tests can fake it. */
export type CliRunner = (command: string, args: string[], options: CliRunOptions) => Promise<CliResult>;

export const DEFAULT_CLI_TIMEOUT_MS = 60_000;

/** Environment for every child process: process env + settings env + the agent identity lock. */
export function buildChildEnv(extra: Record<string, string> | undefined): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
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
    const out: Buffer[] = [];
    const err: Buffer[] = [];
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
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8") + extraErr,
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child?.kill();
      finish(null, `timed out after ${timeoutMs} ms`);
    }, timeoutMs);
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: buildChildEnv(options.env),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      finish(null, `failed to start: ${e instanceof Error ? e.message : String(e)}`);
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
