// Post-edit verify reflect-loop: after a successful write/edit, run the user's configured
// verify command (e.g. `bun run typecheck`) and append its capped output to the tool result,
// so the model sees lint/type errors in the SAME turn instead of a later discovery. Opt-in
// via `[verify] command` (and active only in trusted folders with local filesystem tools);
// without it there is no hook and no cost.

import { spawn } from "node:child_process";
import type { Hooks, ToolResult } from "../../core";
import { filterEnv } from "../../tools/bash";
import { resolveShell, truncateMiddle } from "../../tools";
import { killGroupNow } from "../../shared/process-tree";
import { errorMessage } from "../deps";

const COMMAND_ENV = "KARSA_BASH_COMMAND";
const MAX_OUTPUT_BYTES = 8 * 1024;
const MAX_STREAM_CHARS = 256 * 1024;
const MAX_WINDOWS_COMMAND = 30_000;
const KILL_GRACE_MS = 3000;

export interface VerifyRun {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted?: boolean;
  spawnError?: string;
  durationMs: number;
}

/** Keeps only bounded head + tail in memory while streaming so a noisy verify command cannot OOM. */
class BoundedCapture {
  private head = "";
  private tail = "";
  private headFull = false;
  private dropped = false;

  push(text: string): void {
    if (text === "") return;
    if (!this.headFull) {
      this.head += text;
      if (this.head.length > MAX_STREAM_CHARS) {
        this.tail = this.head.slice(MAX_STREAM_CHARS);
        this.head = this.head.slice(0, MAX_STREAM_CHARS);
        this.headFull = true;
      }
    } else {
      this.tail += text;
    }
    if (this.tail.length > MAX_STREAM_CHARS * 2) {
      this.tail = this.tail.slice(-MAX_STREAM_CHARS);
      this.dropped = true;
    }
  }

  text(): string {
    if (!this.dropped) return this.head + this.tail;
    return `${this.head}\n[… truncated …]\n${this.tail.slice(-MAX_STREAM_CHARS)}`;
  }
}

export async function runVerifyCommand(
  command: string,
  cwd: string,
  opts: {
    shellPath?: string;
    baseEnv?: Record<string, string | undefined>;
    envPassthrough?: readonly string[];
    timeoutS?: number;
    platform?: string;
    signal?: AbortSignal;
  } = {},
): Promise<VerifyRun> {
  const platform = opts.platform ?? process.platform;
  const win = platform === "win32";
  if (command.includes("\0")) {
    return { exitCode: null, output: "verify.command contains a NUL character.", timedOut: false, spawnError: "invalid command", durationMs: 0 };
  }
  if (win && command.length > MAX_WINDOWS_COMMAND) {
    return {
      exitCode: null,
      output: `verify.command exceeds Windows length limit (${MAX_WINDOWS_COMMAND}).`,
      timedOut: false,
      spawnError: "command too long",
      durationMs: 0,
    };
  }

  let shell: string;
  try {
    shell = resolveShell({
      ...(opts.shellPath !== undefined ? { shellPath: opts.shellPath } : {}),
      platform,
      env: opts.baseEnv,
    });
  } catch (e) {
    const msg = errorMessage(e);
    return { exitCode: null, output: msg, timedOut: false, spawnError: msg, durationMs: 0 };
  }

  if (opts.signal?.aborted) {
    return { exitCode: null, output: "", timedOut: false, aborted: true, durationMs: 0 };
  }

  const env = filterEnv(opts.baseEnv ?? process.env, opts.envPassthrough);
  const args = win ? ["-c", `c="$${COMMAND_ENV}"; unset ${COMMAND_ENV}; eval "$c"`] : ["-c", command];
  if (win) env[COMMAND_ENV] = command;
  const timeoutMs = Math.round((opts.timeoutS ?? 120) * 1000);
  const started = Date.now();

  return new Promise<VerifyRun>((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const capture = new BoundedCapture();
    const decoders = [new TextDecoder("utf-8"), new TextDecoder("utf-8")];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, { cwd, env, windowsHide: true, detached: !win, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const msg = errorMessage(e);
      resolve({ exitCode: null, output: msg, timedOut: false, spawnError: msg, durationMs: Date.now() - started });
      return;
    }

    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const kill = (): void => {
      if (child.pid !== undefined) void killGroupNow(child.pid);
    };
    const onAbort = () => {
      aborted = true;
      kill();
      graceTimer ??= setTimeout(() => finish(null), KILL_GRACE_MS);
    };
    const finish = (exitCode: number | null, extra = "", spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      capture.push(decoders[0]!.decode());
      capture.push(decoders[1]!.decode());
      if (extra) capture.push(extra);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({
        exitCode,
        output: capture.text(),
        timedOut,
        ...(aborted ? { aborted: true } : {}),
        ...(spawnError !== undefined ? { spawnError } : {}),
        durationMs: Date.now() - started,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      graceTimer ??= setTimeout(() => finish(null), KILL_GRACE_MS);
    }, timeoutMs);
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      capture.push(decoders[0]!.decode(chunk, { stream: true }));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      capture.push(decoders[1]!.decode(chunk, { stream: true }));
    });
    child.on("error", (e) => {
      const msg = errorMessage(e);
      finish(null, msg, msg);
    });
    child.on("close", (code) => finish(code));
  });
}

/** The `[verify] …` block appended to a successful write/edit result. */
export function formatVerifyBlock(command: string, run: VerifyRun): string {
  const secs = Math.round(run.durationMs / 1000);
  const head = run.timedOut
    ? `[verify] ${command} -> timed out after ${secs}s`
    : run.aborted
      ? `[verify] ${command} -> cancelled (${secs}s)`
      : `[verify] ${command} -> exit ${run.exitCode ?? "?"} (${secs}s)`;
  const body = run.output.trim();
  if (body === "") return head;
  const cut = truncateMiddle(body, undefined, { maxBytes: MAX_OUTPUT_BYTES, maxLines: 120 });
  return `${head}\n${cut.text}`;
}

export interface VerifyHookOptions {
  command: string;
  cwd: string;
  shellPath?: string;
  baseEnv?: Record<string, string | undefined>;
  envPassthrough?: readonly string[];
  timeoutS?: number;
  platform?: string;
  onWarning?: (message: string) => void;
  /** Which write/edit calls the model asked for together; see {@link createEditBatches}. */
  batches?: EditBatches;
  /** False while the session runs tools one at a time: the later calls of a batch are not queued yet. */
  parallel?: () => boolean;
  /** Injection seam for tests. */
  run?: typeof runVerifyCommand;
}

const isEdit = (name: string): boolean => name === "write" || name === "edit";

/** Remembers, for every write/edit call, the ids of the write/edit calls after it in the same model reply. */
export interface EditBatches {
  /** Feed every assistant reply before its tools run (`message_end`). */
  note(content: readonly { type: string; id?: string; name?: string }[]): void;
  later(callId: string): readonly string[];
}

export function createEditBatches(): EditBatches {
  const after = new Map<string, readonly string[]>();
  return {
    note(content) {
      const ids = content.filter((c) => c.type === "tool_call" && isEdit(c.name ?? "")).map((c) => c.id ?? "");
      ids.forEach((id, i) => after.set(id, ids.slice(i + 1)));
    },
    later: (callId) => after.get(callId) ?? [],
  };
}

const SKIPPED = "[verify] not run yet: a later edit in this turn runs it.";

/** The `afterToolCall` hook: verify runs only after successful `write`/`edit` results, serialized across parallel edits. */
export function createVerifyHook(opts: VerifyHookOptions): NonNullable<Hooks["afterToolCall"]> {
  const run = opts.run ?? runVerifyCommand;
  let warnedShell = false;
  let queue: Promise<void> = Promise.resolve();
  const waiting = new Set<string>();

  const warnOnce = (msg: string): void => {
    if (warnedShell) return;
    warnedShell = true;
    opts.onWarning?.(`the verify command could not run: ${msg}`);
  };

  /** True when a newer edit of the same batch will run the command anyway. */
  const superseded = (callId: string): boolean => {
    if (!opts.batches) return waiting.size > 0;
    const later = opts.batches.later(callId);
    return opts.parallel?.() === false ? later.length > 0 : later.some((id) => waiting.has(id));
  };

  const append = (result: ToolResult, text: string): ToolResult => ({
    ...result,
    content: [...result.content, { type: "text", text: `\n${text}` }],
  });

  return async (call, result, signal) => {
    if (!isEdit(call.name) || signal?.aborted) return result;
    const prev = queue;
    let release!: () => void;
    queue = new Promise<void>((r) => (release = r));
    waiting.add(call.id);
    await prev;
    waiting.delete(call.id);
    if (superseded(call.id)) {
      release();
      return append(result, SKIPPED);
    }
    try {
      if (signal?.aborted) return result;
      const verifyRun = await run(opts.command, opts.cwd, {
        ...(opts.shellPath !== undefined ? { shellPath: opts.shellPath } : {}),
        ...(opts.baseEnv !== undefined ? { baseEnv: opts.baseEnv } : {}),
        ...(opts.envPassthrough !== undefined ? { envPassthrough: opts.envPassthrough } : {}),
        ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
        ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      if (verifyRun.spawnError !== undefined) {
        warnOnce(verifyRun.spawnError);
        return result;
      }
      if (verifyRun.aborted) return result;
      return append(result, formatVerifyBlock(opts.command, verifyRun));
    } catch (e) {
      warnOnce(errorMessage(e));
      return result;
    } finally {
      release();
    }
  };
}
