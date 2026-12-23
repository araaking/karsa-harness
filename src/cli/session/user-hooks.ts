// User-configured lifecycle hooks runner (`[[hooks]]` in user config ONLY — never project config) (F2-08).
// Secret-filtered environment, bounded timeout that ends the hook's whole process group, fail-closed option.
//
// A hook answers with its exit code: 0 has no objection (it never grants a permission), 2 objects (denies a
// call), and anything else is a failure of the hook, which blocks only with `fail_closed = true`. A `stop`
// hook is a check: every non-zero exit it reaches on its own asks the model to go on (with `rewake`).

import { spawn, type ChildProcess } from "node:child_process";
import type { HookEventName, UserHookConfig } from "../../config";
import type { ToolCallInfo, ToolResult } from "../../core";
import { filterSecretEnv } from "../../core";
import { AGENT_SHELL_ENV } from "../../shared/env-name";
import { compileGlob } from "../../shared/glob";
import { isGroupAlive, liveBashGroups } from "../../shared/live-groups";
import { killGroupNow, terminateTree } from "../../shared/process-tree";
import { errorMessage } from "../deps";

/** The environment holds at most this much of the payload; stdin always holds all of it. */
const MAX_ENV_PAYLOAD = 8192;
const MAX_OUTPUT_CHARS = 256 * 1024;
const KILL_GRACE_MS = 1000;
/** After the hook exited, wait this long for its pipes: a background child may keep them open. */
const DRAIN_MS = 150;

export interface HookRunOutcome {
  /** `denied`: exit 2. `failed`: any other exit but 0, or the hook did not finish. */
  status: "ok" | "denied" | "failed";
  /** The exit code; null when the hook did not finish on its own (not started, timed out, killed). */
  exitCode: number | null;
  output: string;
}

/** The payload as the environment variable carries it: whole, or valid JSON that says it was cut. */
function envPayload(payload: Record<string, unknown>): { text: string; cut: boolean } {
  const full = JSON.stringify(payload);
  if (full.length <= MAX_ENV_PAYLOAD) return { text: full, cut: false };
  const head = typeof payload.tool === "string" ? { tool: payload.tool.slice(0, 200) } : {};
  for (let keep = MAX_ENV_PAYLOAD - 512; ; keep = Math.floor(keep * 0.75)) {
    const text = JSON.stringify({ ...head, truncated: true, total_chars: full.length, preview: full.slice(0, keep) });
    if (text.length <= MAX_ENV_PAYLOAD) return { text, cut: true };
  }
}

function runOne(
  hook: UserHookConfig,
  cwd: string,
  baseEnv: Record<string, string | undefined>,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  confine?: (argv: string[]) => string[],
): Promise<HookRunOutcome> {
  return new Promise((resolve) => {
    const [cmd, ...args] = confine && hook.command.length > 0 ? confine([...hook.command]) : hook.command;
    if (!cmd) return resolve({ status: "ok", exitCode: 0, output: "" });
    const failed = (output: string): HookRunOutcome => ({ status: "failed", exitCode: null, output });
    if (signal?.aborted) return resolve(failed("cancelled"));
    const shown = envPayload(payload);
    const env = {
      ...filterSecretEnv(baseEnv),
      [AGENT_SHELL_ENV]: "1",
      KARSA_HOOK_EVENT: hook.event,
      KARSA_HOOK_PAYLOAD: shown.text,
      ...(shown.cut ? { KARSA_HOOK_PAYLOAD_TRUNCATED: "1" } : {}),
    };
    const win = process.platform === "win32";
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { cwd, env, windowsHide: true, detached: !win, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      return resolve(failed(errorMessage(e)));
    }
    const pid = child.pid;
    if (pid !== undefined) liveBashGroups.add(pid); // a forced exit ends a hook in flight

    let stdout = "";
    let stderr = "";
    let settled = false;
    let stopping = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const timeoutS = Math.min(300, Math.max(1, hook.timeoutS));

    const settle = (outcome: HookRunOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      // Finished: what it left running on purpose (a daemon it started) is the user's.
      if (pid !== undefined) liveBashGroups.remove(pid);
      resolve(outcome);
    };
    const output = () => `${stdout}${stderr ? `\n${stderr}` : ""}`.trim();
    const finish = (code: number | null) => {
      if (stopping) return;
      const status = code === 0 ? "ok" : code === 2 ? "denied" : "failed";
      settle({ status, exitCode: code, output: output() || (code === null ? "killed by a signal" : status === "ok" ? "" : `exit ${code}`) });
    };
    /** Ends the hook and everything it started: SIGTERM, then SIGKILL. */
    const stop = async (why: string) => {
      stopping = true;
      if (pid !== undefined) {
        await terminateTree(pid, KILL_GRACE_MS);
        if (!win && isGroupAlive(pid)) await killGroupNow(pid);
      }
      settle(failed(`${why}${output() ? `\n${output()}` : ""}`));
    };
    const onAbort = () => void stop("cancelled");
    const timer = setTimeout(() => void stop(`timed out after ${timeoutS}s`), timeoutS * 1000);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_OUTPUT_CHARS) stderr += chunk.toString("utf8");
    });
    child.on("error", (e) => settle(failed(errorMessage(e))));
    child.on("exit", (code) => {
      drainTimer = setTimeout(() => finish(code), DRAIN_MS);
    });
    child.on("close", (code) => finish(code));
    child.stdin?.on("error", () => {}); // a hook need not read it
    child.stdin?.end(JSON.stringify(payload));
  });
}

function matchesHook(hook: UserHookConfig, target: string): boolean {
  if (!hook.match || hook.match.trim() === "" || hook.match === "*") return true;
  return compileGlob(hook.match)(target);
}

export function createUserHooksRunner(opts: {
  hooks: readonly UserHookConfig[];
  cwd: string;
  baseEnv: Record<string, string | undefined>;
  onWarning: (msg: string) => void;
  /** The reason no program may be started now (emergency stop). */
  halted?: () => string | undefined;
  /** The argv a hook is started as while it may (a network stop cuts it off). */
  confine?: (argv: string[]) => string[];
}) {
  const byEvent = (event: HookEventName) => opts.hooks.filter((h) => h.event === event);
  const warnFailed = (hook: UserHookConfig, res: HookRunOutcome) =>
    opts.onWarning(`${hook.event} hook "${hook.command[0]}" failed: ${res.output}`);
  const run = (hook: UserHookConfig, payload: Record<string, unknown>, signal?: AbortSignal) =>
    runOne(hook, opts.cwd, opts.baseEnv, payload, signal, opts.confine);
  // Said once per stop, when a hook would have run.
  let told = false;
  const halted = (): string | undefined => {
    const why = opts.halted?.();
    if (why === undefined) told = false;
    else if (!told) {
      told = true;
      opts.onWarning(`user hooks skipped: ${why}`);
    }
    return why;
  };

  return {
    /** Returns a denial reason when a `pre_tool` hook blocks the call (exit 0 never grants allow). */
    async preTool(call: ToolCallInfo, signal: AbortSignal): Promise<string | undefined> {
      for (const hook of byEvent("pre_tool")) {
        if (!matchesHook(hook, call.name)) continue;
        // A check that may not run cannot have passed.
        const why = halted();
        if (why !== undefined) return `Blocked: the user pre_tool hook (${hook.command[0]}) was not started. ${why}`;
        const res = await run(hook, { tool: call.name, args: call.args }, signal);
        if (signal.aborted) return "the request was cancelled";
        if (res.status === "denied") return `Blocked by user pre_tool hook (${hook.command[0]}): ${res.output}`;
        if (res.status === "failed") {
          if (hook.failClosed) return `Blocked: the user pre_tool hook (${hook.command[0]}) failed and has fail_closed = true: ${res.output}`;
          warnFailed(hook, res);
        }
      }
      return undefined;
    },
    async postTool(call: ToolCallInfo, result: ToolResult, signal?: AbortSignal): Promise<ToolResult> {
      const notes: string[] = [];
      let isError = result.isError === true;
      for (const hook of byEvent("post_tool")) {
        if (!matchesHook(hook, call.name) || halted() !== undefined) continue;
        const res = await run(hook, { tool: call.name, isError: result.isError === true }, signal);
        if (res.status === "ok") {
          if (res.output) notes.push(`[hook: ${res.output.slice(0, 1000)}]`);
        } else if (res.status === "denied" || hook.failClosed) {
          isError = true;
          notes.push(`[post_tool hook ${res.status === "denied" ? "reported a problem" : "failed"}: ${res.output.slice(0, 1000)}]`);
        } else {
          warnFailed(hook, res);
        }
      }
      if (notes.length === 0) return result;
      return {
        ...result,
        ...(isError ? { isError } : {}),
        content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text: `\n${text}` }))],
      };
    },
    async stop(info: { nudges: number; toolCallsSinceNudge: number }): Promise<string | undefined> {
      for (const hook of byEvent("stop")) {
        if (halted() !== undefined) return undefined;
        const res = await run(hook, info);
        if (res.status === "ok") continue;
        if (hook.rewake && (res.exitCode !== null || hook.failClosed)) {
          return `[stop hook ${hook.command[0]}]: ${res.output || "check failed — please fix before finishing."}`;
        }
        warnFailed(hook, res);
      }
      return undefined;
    },
    async sessionStart(): Promise<void> {
      for (const hook of byEvent("session_start")) {
        if (halted() !== undefined) continue;
        const res = await run(hook, {});
        if (res.status !== "ok") warnFailed(hook, res);
      }
    },
  };
}
