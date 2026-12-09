import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { resolveShell, ShellNotFoundError } from "./shell";
import { MAX_BYTES, MAX_LINES, splitLines, truncateMiddle, truncateMiddleSampled } from "./truncate";
import { errorMessage, errorResult, validate } from "./util";

export interface BashToolOptions {
  cwd: string;
  outputsDir: string;
  shellPath?: string;
  /** Default timeout. Default 120. */
  timeoutS?: number;
  /** Upper bound for a per-call `timeout_s`. Default 600. */
  maxTimeoutS?: number;
  /** Variable names that are kept even though they look like secrets. */
  envPassthrough?: string[];
  /** Base environment of the child. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
}

export interface BashDetails {
  exitCode: number | null;
  durationS: number;
  outputPath: string;
  truncated: boolean;
  timedOut: boolean;
}

const schema = Type.Object({
  command: Type.String({ minLength: 1, description: "Shell command to run with bash." }),
  timeout_s: Type.Optional(
    Type.Integer({ minimum: 1, description: "Timeout in seconds (capped by the configured maximum)." }),
  ),
});

const SECRET_NAME = /KEY|SECRET|TOKEN/i;
const COMMAND_ENV = "KARSA_BASH_COMMAND";
/** Windows limits one environment value to 32767 characters. */
const MAX_WINDOWS_COMMAND = 30000;
const UPDATE_INTERVAL_MS = 250;
const KILL_GRACE_MS = 3000;
/** In-memory sample kept from each end of the output; the full output lives on disk. */
const SAMPLE_CAP = 256 * 1024;

/** Drops secret-looking variables unless listed in `passthrough` (case-insensitive). */
export function filterEnv(
  base: Record<string, string | undefined>,
  passthrough: readonly string[] = [],
): Record<string, string> {
  const allowed = new Set(passthrough.map((n) => n.toLowerCase()));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (SECRET_NAME.test(name) && !allowed.has(name.toLowerCase())) continue;
    out[name] = value;
  }
  return out;
}

/** Keeps the first and last part of a stream in memory; counts everything. */
class OutputSampler {
  private head = "";
  private tail = "";
  private headFull = false;
  private dropped = false;
  private newlines = 0;
  private lastChar = "";

  push(text: string): void {
    if (text === "") return;
    for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) this.newlines++;
    this.lastChar = text[text.length - 1]!;
    if (!this.headFull) {
      this.head += text;
      if (this.head.length > SAMPLE_CAP) {
        this.tail = this.head.slice(SAMPLE_CAP);
        this.head = this.head.slice(0, SAMPLE_CAP);
        this.headFull = true;
      }
    } else {
      this.tail += text;
    }
    if (this.tail.length > SAMPLE_CAP * 2) {
      this.tail = this.tail.slice(-SAMPLE_CAP);
      this.dropped = true;
    }
  }

  get lines(): number {
    return this.newlines + (this.lastChar === "" || this.lastChar === "\n" ? 0 : 1);
  }

  truncate(outputPath: string, maxLines: number, maxBytes: number) {
    if (!this.dropped) {
      return truncateMiddle(this.head + this.tail, outputPath, { maxLines, maxBytes });
    }
    const headCut = this.head.slice(0, this.head.lastIndexOf("\n") + 1);
    const tailText = this.tail.slice(-SAMPLE_CAP);
    const tailCut = tailText.slice(tailText.indexOf("\n") + 1);
    return truncateMiddleSampled(headCut, tailCut, this.lines, outputPath, { maxLines, maxBytes });
  }
}

function safeFileName(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120);
  return cleaned === "" ? "call" : cleaned;
}

async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    await new Promise<void>((done) => {
      try {
        const k = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" });
        k.on("error", () => {
          try { child.kill(); } catch {}
          done();
        });
        k.on("close", () => done());
      } catch {
        try { child.kill(); } catch {}
        done();
      }
    });
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try { child.kill("SIGKILL"); } catch {}
  }
}

export function createBashTool(options: BashToolOptions): Tool {
  const defaultTimeout = options.timeoutS ?? 120;
  const maxTimeout = Math.max(options.maxTimeoutS ?? 600, defaultTimeout);
  let shell: string | undefined;

  return {
    name: "bash",
    description:
      `Run a shell command with bash in the working directory. stdout and stderr are combined. ` +
      `Default timeout ${defaultTimeout}s (max ${maxTimeout}s via timeout_s); on timeout the whole process tree is killed. ` +
      `Output beyond ${MAX_LINES} lines or ${MAX_BYTES / 1024} KB is cut in the middle; the full output is saved to a file named in the result.`,
    parameters: schema,
    describe(params): ToolDescription {
      const raw = (params as { command?: unknown } | null)?.command;
      const command = typeof raw === "string" ? raw : "";
      const oneLine = command.replace(/\s+/g, " ").trim();
      const shown = oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
      return { action: "bash", resource: command, summary: `Run: ${shown}` };
    },
    async execute(toolCallId, params, signal, onUpdate): Promise<ToolResult> {
      const v = validate("bash", schema, params);
      if (!v.ok) return errorResult(v.error);
      const { command } = v.value;
      const timeoutS = Math.min(Math.max(v.value.timeout_s ?? defaultTimeout, 1), maxTimeout);
      const win = process.platform === "win32";

      if (command.includes("\0")) return errorResult("Invalid parameters for bash: command contains a NUL character.");
      if (win && command.length > MAX_WINDOWS_COMMAND) {
        return errorResult(
          `Command is too long (${command.length} characters; limit ${MAX_WINDOWS_COMMAND} on Windows). Write the script to a file with the write tool and run that.`,
        );
      }

      try {
        shell ??= resolveShell({ shellPath: options.shellPath });
      } catch (e) {
        return errorResult(e instanceof ShellNotFoundError ? e.message : errorMessage(e));
      }

      const outputPath = join(options.outputsDir, `${safeFileName(toolCallId)}.txt`);
      try {
        await mkdir(options.outputsDir, { recursive: true });
      } catch (e) {
        return errorResult(`Cannot create outputs directory ${options.outputsDir}: ${errorMessage(e)}`);
      }

      const finalize = async (
        sampler: OutputSampler,
        file: WriteStream | undefined,
        info: { exitCode: number | null; durationS: number; timedOut: boolean; interrupted: boolean },
      ): Promise<ToolResult> => {
        if (file) await new Promise<void>((done) => file.end(() => done()));
        // Room for the marker is reserved inside truncateMiddle; the status line is one more line.
        const cut = sampler.truncate(outputPath, MAX_LINES - 1, MAX_BYTES - 128);
        const secs = info.durationS.toFixed(1);
        const status = info.timedOut
          ? `[killed after ${timeoutS}s timeout]`
          : info.interrupted
            ? "[interrupted]"
            : `[exit ${info.exitCode ?? "?"}, ${secs}s]`;
        let text = cut.text;
        if (text !== "" && !text.endsWith("\n")) text += "\n";
        text += status;
        const details: BashDetails = {
          exitCode: info.exitCode,
          durationS: info.durationS,
          outputPath,
          truncated: cut.truncated,
          timedOut: info.timedOut,
        };
        const isError = info.timedOut || info.interrupted || info.exitCode !== 0;
        return { content: [{ type: "text", text }], details, ...(isError ? { isError: true } : {}) };
      };

      const sampler = new OutputSampler();
      if (signal?.aborted) {
        return finalize(sampler, undefined, { exitCode: null, durationS: 0, timedOut: false, interrupted: true });
      }

      const env = filterEnv(options.baseEnv ?? process.env, options.envPassthrough);
      // Windows: the command travels in an environment variable. Passing it as an argument
      // was observed to lose backslashes in Git Bash (see report); an env value is byte-exact.
      // The variable is copied and removed before the command runs so it does not leak into
      // the processes the command starts.
      const args = win
        ? ["-c", `c="$${COMMAND_ENV}"; unset ${COMMAND_ENV}; eval "$c"`]
        : ["-c", command];
      if (win) env[COMMAND_ENV] = command;

      const file = createWriteStream(outputPath);
      file.on("error", () => {}); // the full-output file is best effort

      return new Promise<ToolResult>((resolve) => {
        const started = Date.now();
        let child: ChildProcess;
        try {
          child = spawn(shell!, args, {
            cwd: options.cwd,
            env,
            windowsHide: true,
            detached: !win,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch (e) {
          file.end();
          resolve(errorResult(`Failed to start shell ${shell}: ${errorMessage(e)}`));
          return;
        }

        let settled = false;
        let timedOut = false;
        let interrupted = false;
        let pending = "";
        let updateTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        const decoders = [new TextDecoder("utf-8"), new TextDecoder("utf-8")];

        const emit = () => {
          updateTimer = undefined;
          if (pending === "") return;
          const chunk = pending;
          pending = "";
          try { onUpdate?.({ output: chunk }); } catch {}
        };

        const accept = (text: string) => {
          if (text === "") return;
          sampler.push(text);
          if (onUpdate) {
            pending += text;
            updateTimer ??= setTimeout(emit, UPDATE_INTERVAL_MS);
          }
        };

        const onData = (idx: 0 | 1) => (chunk: Buffer) => {
          file.write(chunk);
          accept(decoders[idx]!.decode(chunk, { stream: true }));
        };
        child.stdout?.on("data", onData(0));
        child.stderr?.on("data", onData(1));

        const onAbort = () => {
          interrupted = true;
          stop();
        };

        const finish = (exitCode: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(graceTimer);
          clearTimeout(updateTimer);
          signal?.removeEventListener("abort", onAbort);
          accept(decoders[0]!.decode());
          accept(decoders[1]!.decode());
          emit();
          child.stdout?.destroy();
          child.stderr?.destroy();
          const durationS = (Date.now() - started) / 1000;
          void finalize(sampler, file, { exitCode, durationS, timedOut, interrupted }).then(resolve);
        };

        const stop = () => {
          void killTree(child).then(() => {
            // 'close' normally follows; do not hang if a pipe is held open.
            graceTimer = setTimeout(() => finish(null), KILL_GRACE_MS);
          });
        };

        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(updateTimer);
          signal?.removeEventListener("abort", onAbort);
          file.end();
          resolve(errorResult(`Failed to start shell ${shell}: ${err.message}`));
        });
        child.on("close", (code) => finish(code));

        timeoutTimer = setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutS * 1000);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

