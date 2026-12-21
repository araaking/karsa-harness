import { spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "@sinclair/typebox";
import { filterSecretEnv } from "../core/secret-env";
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
  /** Receives non-fatal shell warnings (for example the fallback to a POSIX `sh`). Called at most once per tool. */
  onWarning?: (message: string) => void;
  /**
   * Registry of the process groups this tool starts. Defaults to the process-wide `liveBashGroups`,
   * which is killed when the process exits and when `karsa` is stopped by SIGTERM/SIGHUP.
   */
  liveGroups?: LiveGroups;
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

const COMMAND_ENV = "KARSA_BASH_COMMAND";
/** Windows limits one environment value to 32767 characters. */
const MAX_WINDOWS_COMMAND = 30000;
const UPDATE_INTERVAL_MS = 250;
const KILL_GRACE_MS = 3000;
/** In-memory sample kept from each end of the output; the full output lives on disk. */
const SAMPLE_CAP = 256 * 1024;
/** The full-output file stops growing here; a marker is written once. */
export const MAX_OUTPUT_FILE_BYTES = 64 * 1024 * 1024;
const TRUNCATED_MARKER = "\n[output truncated on disk]\n";
/** After the shell exited, wait this long for the pipes to run dry (data arriving resets the wait). */
const DRAIN_GRACE_MS = 150;
/** …but never longer than this in total, so a chatty background child cannot hold the result back. */
const DRAIN_MAX_MS = 1500;
/** Unsent progress text kept between two updates (the end of it). */
const PENDING_CAP = 256 * 1024;

/**
 * Drops secret-looking variables unless listed in `passthrough` (case-insensitive). The name filter is
 * the shared one in `core/secret-env`.
 */
export function filterEnv(
  base: Record<string, string | undefined>,
  passthrough: readonly string[] = [],
): Record<string, string> {
  return filterSecretEnv(base, passthrough);
}

// ---------------------------------------------------------------------------------------------
// Live process groups
// ---------------------------------------------------------------------------------------------

/** Process groups started by bash calls that may still hold children (`cmd &`). POSIX only; a no-op on Windows. */
export interface LiveGroups {
  add(pid: number): void;
  remove(pid: number): void;
  /** SIGKILLs every registered group and forgets them. Safe to call from a `process.on("exit")` handler. */
  killAll(): void;
  readonly size: number;
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as { code?: string }).code === "EPERM";
  }
}

/**
 * A registry of live bash process groups. `parent` makes it a per-session registry: every group is
 * also registered in the parent (so a process-exit kill still covers it), and `killAll` here ends only
 * this session's groups and takes them out of the parent too.
 */
export function createLiveGroups(options: { killOnExit?: boolean; parent?: LiveGroups } = {}): LiveGroups {
  const groups = new Set<number>();
  let hooked = false;
  const registry: LiveGroups = {
    add(pid) {
      if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 1) return;
      for (const g of [...groups]) if (!groupAlive(g)) groups.delete(g); // a dead group's id may be reused
      groups.add(pid);
      options.parent?.add(pid);
      if (options.killOnExit && !hooked) {
        hooked = true;
        process.on("exit", () => registry.killAll());
      }
    },
    remove(pid) {
      groups.delete(pid);
      options.parent?.remove(pid);
    },
    killAll() {
      for (const pid of groups) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // already gone
        }
        options.parent?.remove(pid);
      }
      groups.clear();
    },
    get size() {
      return groups.size;
    },
  };
  return registry;
}

/** The process-wide registry used by every bash tool that is not given its own. */
export const liveBashGroups: LiveGroups = createLiveGroups({ killOnExit: true });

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
        shell ??= resolveShell({
          ...(options.shellPath !== undefined ? { shellPath: options.shellPath } : {}),
          ...(options.onWarning ? { onWarn: options.onWarning } : {}),
        });
      } catch (e) {
        return errorResult(e instanceof ShellNotFoundError ? e.message : errorMessage(e));
      }

      const outputPath = join(options.outputsDir, `${safeFileName(toolCallId)}.txt`);
      try {
        await mkdir(options.outputsDir, { recursive: true, mode: 0o700 });
      } catch (e) {
        return errorResult(`Cannot create outputs directory ${options.outputsDir}: ${errorMessage(e)}`);
      }

      const finalize = async (
        sampler: OutputSampler,
        file: WriteStream | undefined,
        info: { exitCode: number | null; durationS: number; timedOut: boolean; interrupted: boolean },
      ): Promise<ToolResult> => {
        if (file && !file.destroyed) await new Promise<void>((done) => file.end(() => done()));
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

      // The full output may hold whatever the command printed, secrets included: owner-only on POSIX.
      const file = createWriteStream(outputPath, { mode: 0o600 });
      if (!win) file.on("open", () => void chmod(outputPath, 0o600).catch(() => {}));
      let fileDead = false;
      let resumeStreams = () => {};
      file.on("error", () => {
        // the full-output file is best effort: stop writing, keep the command running
        fileDead = true;
        resumeStreams();
      });
      const groups = options.liveGroups ?? liveBashGroups;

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
        const groupPid = child.pid;
        if (!win && groupPid !== undefined) groups.add(groupPid);

        let settled = false;
        let timedOut = false;
        let interrupted = false;
        let exited = false;
        let exitCode: number | null = null;
        let exitedAt = 0;
        let pending = "";
        let updateTimer: ReturnType<typeof setTimeout> | undefined;
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        let graceTimer: ReturnType<typeof setTimeout> | undefined;
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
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
            if (pending.length > PENDING_CAP) pending = pending.slice(-PENDING_CAP);
            updateTimer ??= setTimeout(emit, UPDATE_INTERVAL_MS);
          }
        };

        // Backpressure: when the disk is slower than the producer, stop reading the pipes until the
        // file stream drains, so the data waits in the kernel pipe (the producer blocks) and not in memory.
        let written = 0;
        let capped = false;
        let paused = false;
        resumeStreams = () => {
          if (!paused) return;
          paused = false;
          child.stdout?.resume();
          child.stderr?.resume();
        };
        const writeFile = (chunk: Buffer) => {
          if (capped || fileDead) return;
          let buf = chunk;
          const room = MAX_OUTPUT_FILE_BYTES - written;
          if (buf.length >= room) {
            buf = buf.subarray(0, room);
            capped = true;
          }
          written += buf.length;
          const ok = buf.length === 0 ? true : file.write(buf);
          if (capped) {
            file.write(TRUNCATED_MARKER);
            return;
          }
          if (!ok && !paused) {
            paused = true;
            child.stdout?.pause();
            child.stderr?.pause();
            file.once("drain", resumeStreams);
          }
        };

        const armDrain = () => {
          clearTimeout(drainTimer);
          const left = DRAIN_MAX_MS - (Date.now() - exitedAt);
          drainTimer = setTimeout(() => {
            // Reading is paused for the disk, not because the pipe ran dry: keep waiting (within the cap).
            if (paused && Date.now() - exitedAt < DRAIN_MAX_MS) armDrain();
            else finish(exitCode);
          }, Math.max(0, Math.min(DRAIN_GRACE_MS, left)));
        };

        const onData = (idx: 0 | 1) => (chunk: Buffer) => {
          writeFile(chunk);
          accept(decoders[idx]!.decode(chunk, { stream: true }));
          if (exited && !settled) armDrain();
        };
        child.stdout?.on("data", onData(0));
        child.stderr?.on("data", onData(1));

        const onAbort = () => {
          interrupted = true;
          stop();
        };

        const finish = (code: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutTimer);
          clearTimeout(graceTimer);
          clearTimeout(updateTimer);
          clearTimeout(drainTimer);
          signal?.removeEventListener("abort", onAbort);
          accept(decoders[0]!.decode());
          accept(decoders[1]!.decode());
          emit();
          let survivors = false;
          if (!win && groupPid !== undefined) {
            survivors = groupAlive(groupPid);
            if (!survivors) groups.remove(groupPid);
          }
          for (const stream of [child.stdout, child.stderr]) {
            if (!stream) continue;
            stream.removeAllListeners("data");
            if (survivors) {
              // A background child may still write to its inherited pipe: keep the pipe open and
              // throw its output away, so it does not die of a broken pipe. It must not keep us alive.
              stream.resume();
              (stream as unknown as { unref?: () => void }).unref?.();
            } else {
              stream.destroy();
            }
          }
          const durationS = (Date.now() - started) / 1000;
          void finalize(sampler, file, { exitCode: code, durationS, timedOut, interrupted }).then(resolve);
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
          clearTimeout(drainTimer);
          signal?.removeEventListener("abort", onAbort);
          if (!win && groupPid !== undefined) groups.remove(groupPid);
          file.end();
          resolve(errorResult(`Failed to start shell ${shell}: ${err.message}`));
        });
        // The shell's own exit ends the call. Waiting for `close` would wait for every holder of the
        // pipes, including a background child (`cmd &`); a short drain collects what is still in flight.
        child.on("exit", (code) => {
          exited = true;
          exitCode = code;
          exitedAt = Date.now();
          armDrain();
        });
        child.on("close", (code) => {
          // When the call already settled with survivors, `close` comes later, once the last background
          // holder of the pipes is gone: forget the group then, so an exit-time kill cannot hit a reused
          // pid. (No liveness probe here: an exited but not yet reaped child still counts as a member.)
          if (settled && !win && groupPid !== undefined) groups.remove(groupPid);
          finish(code ?? exitCode);
        });

        timeoutTimer = setTimeout(() => {
          timedOut = true;
          stop();
        }, timeoutS * 1000);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
}

