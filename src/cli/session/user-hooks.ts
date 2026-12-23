// User-configured lifecycle hooks runner (`[[hooks]]` in user config ONLY — never project config) (F2-08).
// Secret-filtered environment, bounded timeout, fail-closed option.

import { execFile } from "node:child_process";
import type { HookEventName, UserHookConfig } from "../../config";
import type { ToolCallInfo, ToolResult } from "../../core";
import { filterSecretEnv } from "../../core";
import { compileGlob } from "../../shared/glob";
import { errorMessage } from "../deps";

export interface HookRunOutcome {
  ok: boolean;
  output: string;
}

function runOne(
  hook: UserHookConfig,
  cwd: string,
  baseEnv: Record<string, string | undefined>,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<HookRunOutcome> {
  return new Promise((resolve) => {
    const cmd = hook.command[0];
    if (!cmd) return resolve({ ok: true, output: "" });
    const env = {
      ...filterSecretEnv(baseEnv),
      KARSA_HOOK_EVENT: hook.event,
      KARSA_HOOK_PAYLOAD: JSON.stringify(payload).slice(0, 8192),
    };
    const child = execFile(
      cmd,
      hook.command.slice(1),
      { cwd, env, timeout: Math.min(300, Math.max(1, hook.timeoutS)) * 1000, maxBuffer: 256 * 1024, signal },
      (err, stdout, stderr) => {
        const combined = `${stdout ?? ""}${stderr ? `\n${stderr}` : ""}`.trim();
        if (err) {
          resolve({ ok: false, output: combined || errorMessage(err) });
          return;
        }
        resolve({ ok: true, output: combined });
      },
    );
    child.on("error", (e) => resolve({ ok: false, output: errorMessage(e) }));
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
}) {
  const byEvent = (event: HookEventName) => opts.hooks.filter((h) => h.event === event);

  return {
    /** Returns a denial reason when a `pre_tool` hook blocks the call (exit 0 never grants allow). */
    async preTool(call: ToolCallInfo, signal: AbortSignal): Promise<string | undefined> {
      for (const hook of byEvent("pre_tool")) {
        if (!matchesHook(hook, call.name)) continue;
        const res = await runOne(hook, opts.cwd, opts.baseEnv, { tool: call.name, args: call.args }, signal);
        if (!res.ok) {
          if (hook.failClosed || res.output !== "") {
            return `Blocked by user pre_tool hook (${hook.command[0]}): ${res.output || "non-zero exit"}`;
          }
          opts.onWarning(`pre_tool hook "${hook.command[0]}" failed: ${res.output}`);
        }
      }
      return undefined;
    },
    async postTool(call: ToolCallInfo, result: ToolResult, signal?: AbortSignal): Promise<ToolResult> {
      const notes: string[] = [];
      for (const hook of byEvent("post_tool")) {
        if (!matchesHook(hook, call.name)) continue;
        const res = await runOne(hook, opts.cwd, opts.baseEnv, { tool: call.name, isError: result.isError === true }, signal);
        if (!res.ok) {
          if (hook.failClosed) {
            return { ...result, isError: true, content: [...result.content, { type: "text", text: `\n[post_tool hook failed: ${res.output}]` }] };
          }
          opts.onWarning(`post_tool hook "${hook.command[0]}" failed: ${res.output}`);
        } else if (res.output) {
          notes.push(`[hook: ${res.output.slice(0, 1000)}]`);
        }
      }
      if (notes.length === 0) return result;
      return { ...result, content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text: `\n${text}` }))] };
    },
    async stop(info: { nudges: number; toolCallsSinceNudge: number }): Promise<string | undefined> {
      for (const hook of byEvent("stop")) {
        const res = await runOne(hook, opts.cwd, opts.baseEnv, info);
        if (!res.ok && hook.rewake) {
          return `[stop hook ${hook.command[0]}]: ${res.output || "check failed — please fix before finishing."}`;
        }
      }
      return undefined;
    },
    async sessionStart(): Promise<void> {
      for (const hook of byEvent("session_start")) {
        const res = await runOne(hook, opts.cwd, opts.baseEnv, {});
        if (!res.ok) opts.onWarning(`session_start hook "${hook.command[0]}" failed: ${res.output}`);
      }
    },
  };
}
