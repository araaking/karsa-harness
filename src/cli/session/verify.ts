// Post-edit verify reflect-loop: after a successful write/edit, run the user's configured
// verify command (e.g. `bun run typecheck`) and append its capped output to the tool result,
// so the model sees lint/type errors in the SAME turn instead of a later discovery. Opt-in
// via `[verify] command` (and active only in trusted folders with local filesystem tools);
// without it there is no hook and no cost.

import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import type { VerifyRuleConfig } from "../../config";
import { hashContent, type FileStateStore, type FileStatus, type Hooks, type ToolCallInfo, type ToolResult } from "../../core";
import { compileGlob } from "../../shared/glob";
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

export async function runVerifyArgv(
  argv: readonly string[],
  cwd: string,
  opts: {
    baseEnv?: Record<string, string | undefined>;
    envPassthrough?: readonly string[];
    timeoutS?: number;
    signal?: AbortSignal;
  } = {},
): Promise<VerifyRun> {
  if (argv.length === 0 || argv[0]!.trim() === "") {
    return { exitCode: null, output: "verify rule command is empty.", timedOut: false, spawnError: "invalid command", durationMs: 0 };
  }
  if (argv.some((a) => a.includes("\0"))) {
    return { exitCode: null, output: "verify rule command contains a NUL character.", timedOut: false, spawnError: "invalid command", durationMs: 0 };
  }
  if (opts.signal?.aborted) {
    return { exitCode: null, output: "", timedOut: false, aborted: true, durationMs: 0 };
  }

  const env = filterEnv(opts.baseEnv ?? process.env, opts.envPassthrough);
  const timeoutMs = Math.round((opts.timeoutS ?? 120) * 1000);
  const started = Date.now();
  const win = process.platform === "win32";

  return new Promise<VerifyRun>((resolvePromise) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const capture = new BoundedCapture();
    const decoders = [new TextDecoder("utf-8"), new TextDecoder("utf-8")];
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        detached: !win,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      const msg = errorMessage(e);
      resolvePromise({ exitCode: null, output: msg, timedOut: false, spawnError: msg, durationMs: Date.now() - started });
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
      resolvePromise({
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
  command?: string;
  rules?: readonly VerifyRuleConfig[];
  fileState?: FileStateStore;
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
  /** Injection seams for tests. */
  run?: typeof runVerifyCommand;
  runArgv?: typeof runVerifyArgv;
}

export interface VerifyHooks {
  afterToolCall: NonNullable<Hooks["afterToolCall"]>;
  /** Captures a one-time baseline for matching `check` rules before the first allowed edit. */
  beforeEdit: (call: ToolCallInfo, signal?: AbortSignal) => Promise<void>;
}

const isEdit = (name: string): boolean => name === "write" || name === "edit" || name === "apply_patch";

function editedTargets(call: ToolCallInfo, cwd: string): { abs: string; rel: string }[] {
  const rawPaths: string[] = [];
  if (call.resources && call.resources.length > 0) {
    for (const r of call.resources) if (r.resource) rawPaths.push(r.resource);
  } else if (call.describe?.resource) {
    rawPaths.push(call.describe.resource);
  } else {
    const args = typeof call.args === "object" && call.args !== null ? (call.args as Record<string, unknown>) : {};
    if (typeof args.path === "string" && args.path !== "") rawPaths.push(args.path);
  }
  const seen = new Set<string>();
  const out: { abs: string; rel: string }[] = [];
  for (const p of rawPaths) {
    const abs = resolve(cwd, p);
    if (seen.has(abs)) continue;
    seen.add(abs);
    const rel = relative(cwd, abs).replace(/\\/g, "/");
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    out.push({ abs, rel });
  }
  return out;
}

function diagnosticLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim() !== "");
}

function substituteFile(argv: readonly string[], rel: string): string[] {
  return argv.map((arg) => (arg.includes("{file}") ? arg.replaceAll("{file}", rel) : arg));
}

function countLines(text: string): number {
  if (text === "") return 0;
  return text.split(/\r?\n/).length;
}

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

/**
 * Creates both `beforeEdit` (one-time baseline capture for `[[verify.rules]]` check rules) and
 * `afterToolCall` (legacy `[verify] command` plus `[[verify.rules]]` check/format rules).
 */
export function createVerifyHooks(opts: VerifyHookOptions): VerifyHooks {
  const run = opts.run ?? runVerifyCommand;
  const runArgv = opts.runArgv ?? runVerifyArgv;
  const compiledRules = (opts.rules ?? []).map((rule) => ({
    rule,
    match: compileGlob(rule.glob),
    label: rule.command.join(" "),
  }));
  const baselines = new Map<string, Set<string>>();
  const warned = new Set<string>();
  let queue: Promise<void> = Promise.resolve();
  const waiting = new Set<string>();

  const baselineKey = (ruleIdx: number, rel: string): string => {
    const usesFile = compiledRules[ruleIdx]!.rule.command.some((a) => a.includes("{file}"));
    return usesFile ? `${ruleIdx}\0${rel}` : `${ruleIdx}\0*`;
  };

  const warnOnce = (key: string, msg: string): void => {
    if (warned.has(key)) return;
    warned.add(key);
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

  const matchingRuleIndices = (targets: readonly { abs: string; rel: string }[]): Map<number, { abs: string; rel: string }[]> => {
    const matched = new Map<number, { abs: string; rel: string }[]>();
    for (let i = 0; i < compiledRules.length; i++) {
      const entry = compiledRules[i]!;
      const hits = targets.filter((t) => entry.match(t.rel));
      if (hits.length > 0) matched.set(i, hits);
    }
    return matched;
  };

  const captureRuleBaseline = async (ruleIdx: number, rel: string, signal?: AbortSignal): Promise<void> => {
    const key = baselineKey(ruleIdx, rel);
    if (baselines.has(key)) return;
    const entry = compiledRules[ruleIdx]!;
    if (entry.rule.kind !== "check") return;
    const argv = substituteFile(entry.rule.command, rel);
    const baseRun = await runArgv(argv, opts.cwd, {
      ...(opts.baseEnv !== undefined ? { baseEnv: opts.baseEnv } : {}),
      ...(opts.envPassthrough !== undefined ? { envPassthrough: opts.envPassthrough } : {}),
      timeoutS: entry.rule.timeoutS ?? opts.timeoutS ?? 120,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (baseRun.spawnError !== undefined || baseRun.aborted) return;
    baselines.set(key, new Set(diagnosticLines(baseRun.output)));
  };

  const beforeEdit = async (call: ToolCallInfo, signal?: AbortSignal): Promise<void> => {
    if (compiledRules.length === 0 || !isEdit(call.name) || signal?.aborted) return;
    const targets = editedTargets(call, opts.cwd);
    if (targets.length === 0) return;
    const matched = matchingRuleIndices(targets);
    for (const [idx, hits] of matched) {
      if (signal?.aborted) break;
      const usesFile = compiledRules[idx]!.rule.command.some((a) => a.includes("{file}"));
      const list = usesFile ? hits : [hits[0]!];
      for (const hit of list) {
        if (signal?.aborted) break;
        await captureRuleBaseline(idx, hit.rel, signal).catch((e) => {
          warnOnce(`base:${idx}`, errorMessage(e));
        });
      }
    }
  };

  const afterToolCall: NonNullable<Hooks["afterToolCall"]> = async (call, result, signal) => {
    if (!isEdit(call.name) || result.isError || signal?.aborted) return result;
    const prev = queue;
    let release!: () => void;
    queue = new Promise<void>((r) => (release = r));
    waiting.add(call.id);
    await prev;
    waiting.delete(call.id);

    const blocks: string[] = [];
    const runLegacy = opts.command !== undefined;
    const isSuperseded = runLegacy && superseded(call.id);
    try {
      if (signal?.aborted) return result;
      if (isSuperseded) {
        blocks.push(SKIPPED);
      } else if (opts.command !== undefined) {
        const verifyRun = await run(opts.command, opts.cwd, {
          ...(opts.shellPath !== undefined ? { shellPath: opts.shellPath } : {}),
          ...(opts.baseEnv !== undefined ? { baseEnv: opts.baseEnv } : {}),
          ...(opts.envPassthrough !== undefined ? { envPassthrough: opts.envPassthrough } : {}),
          ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
          ...(opts.platform !== undefined ? { platform: opts.platform } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        if (verifyRun.spawnError !== undefined) {
          warnOnce("cmd", verifyRun.spawnError);
        } else if (!verifyRun.aborted) {
          blocks.push(formatVerifyBlock(opts.command, verifyRun));
        }
      }

      if (compiledRules.length > 0 && !signal?.aborted) {
        const targets = editedTargets(call, opts.cwd);
        const matched = matchingRuleIndices(targets);
        for (const [idx, hits] of matched) {
          if (signal?.aborted) break;
          const { rule, label } = compiledRules[idx]!;
          const usesFile = rule.command.some((a) => a.includes("{file}"));
          const invocations = usesFile ? hits : [hits[0]!];
          for (const target of invocations) {
            if (signal?.aborted) break;
            const argv = substituteFile(rule.command, target.rel);
            const shownCmd = usesFile ? argv.join(" ") : label;

            // Snapshot FileState status BEFORE running formatters so we only refresh fresh/partial entries.
            const beforeStatuses = new Map<string, FileStatus>();
            if (rule.kind === "format" && opts.fileState) {
              const refreshList = usesFile ? [target] : hits;
              for (const t of refreshList) {
                try {
                  const [st, buf] = await Promise.all([stat(t.abs), readFile(t.abs)]);
                  const status = opts.fileState.check(t.abs, {
                    mtimeMs: st.mtimeMs,
                    size: st.size,
                    hash: hashContent(buf),
                  });
                  beforeStatuses.set(t.abs, status);
                } catch {
                  // skip unreadable target
                }
              }
            }

            const ruleRun = await runArgv(argv, opts.cwd, {
              ...(opts.baseEnv !== undefined ? { baseEnv: opts.baseEnv } : {}),
              ...(opts.envPassthrough !== undefined ? { envPassthrough: opts.envPassthrough } : {}),
              timeoutS: rule.timeoutS ?? opts.timeoutS ?? 120,
              ...(signal !== undefined ? { signal } : {}),
            });
            if (ruleRun.spawnError !== undefined) {
              warnOnce(`rule:${idx}`, ruleRun.spawnError);
              continue;
            }
            if (ruleRun.aborted) continue;

            const secs = Math.round(ruleRun.durationMs / 1000);
            if (rule.kind === "format") {
              if (ruleRun.exitCode === 0 && opts.fileState) {
                for (const [abs, prevStatus] of beforeStatuses) {
                  if (prevStatus !== "fresh" && prevStatus !== "partial") continue;
                  try {
                    const [st, buf] = await Promise.all([stat(abs), readFile(abs)]);
                    const hash = hashContent(buf);
                    const seen =
                      prevStatus === "partial"
                        ? { first: 1, last: 0, total: countLines(buf.toString("utf8")) }
                        : undefined;
                    opts.fileState.recordWrite(abs, { mtimeMs: st.mtimeMs, size: st.size }, hash, seen);
                  } catch {
                    opts.fileState.forget(abs);
                  }
                }
              }
              if (ruleRun.exitCode !== 0 || ruleRun.timedOut) {
                blocks.push(formatVerifyBlock(shownCmd, ruleRun));
              } else {
                blocks.push(`[verify:format] ${shownCmd} -> exit 0 (${secs}s)`);
              }
              continue;
            }

            // `check` rule: inject only NEW diagnostics vs baseline.
            const lines = diagnosticLines(ruleRun.output);
            const bKey = baselineKey(idx, target.rel);
            const baseline = baselines.get(bKey);
            if (baseline === undefined) {
              baselines.set(bKey, new Set(lines));
              if (ruleRun.exitCode !== 0 || ruleRun.timedOut || lines.length > 0) {
                blocks.push(formatVerifyBlock(shownCmd, ruleRun));
              }
              continue;
            }
            const fresh = lines.filter((l) => !baseline.has(l));
            if (fresh.length > 0) {
              const cut = truncateMiddle(fresh.join("\n"), undefined, { maxBytes: MAX_OUTPUT_BYTES, maxLines: 120 });
              const head = ruleRun.timedOut
                ? `[verify:check] ${shownCmd} -> timed out after ${secs}s (${fresh.length} new diagnostic line${fresh.length === 1 ? "" : "s"})`
                : `[verify:check] ${shownCmd} -> exit ${ruleRun.exitCode ?? "?"} (${secs}s, ${fresh.length} new diagnostic line${fresh.length === 1 ? "" : "s"})`;
              blocks.push(`${head}\n${cut.text}`);
            } else if (ruleRun.exitCode !== 0 || ruleRun.timedOut) {
              blocks.push(
                ruleRun.timedOut
                  ? `[verify:check] ${shownCmd} -> timed out after ${secs}s`
                  : `[verify:check] ${shownCmd} -> exit ${ruleRun.exitCode ?? "?"} (${secs}s, 0 new diagnostics vs baseline)`,
              );
            }
          }
        }
      }

      return blocks.length > 0 ? append(result, blocks.join("\n")) : result;
    } catch (e) {
      warnOnce("err", errorMessage(e));
      return blocks.length > 0 ? append(result, blocks.join("\n")) : result;
    } finally {
      release();
    }
  };

  return { afterToolCall, beforeEdit };
}

/** The `afterToolCall` hook: verify runs only after successful `write`/`edit`/`apply_patch` results, serialized across parallel edits. */
export function createVerifyHook(opts: VerifyHookOptions): NonNullable<Hooks["afterToolCall"]> {
  return createVerifyHooks(opts).afterToolCall;
}
