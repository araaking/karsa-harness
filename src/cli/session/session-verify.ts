// The `[verify]` hook of a session: runs the project's check command and/or `[[verify.rules]]`
// after write tools, but only where that is safe (trusted folder, local file operations).

import type { Config } from "../../config";
import type { FileStateStore, Hooks } from "../../core";
import { AGENT_SHELL_ENV } from "../../shared/env-name";
import type { CliDeps } from "../deps";
import { createVerifyHooks, isEdit, runVerifyArgv, runVerifyCommand, type EditBatches, type VerifyHooks } from "./verify";
import { shellBaseEnv } from "./session-env";
import type { FolderTrust } from "./session-toolset";

export interface BuildVerifyHookOptions {
  config: Config;
  cwd: string;
  deps: Pick<CliDeps, "env" | "platform">;
  hiddenEnv: string[];
  trust: FolderTrust;
  clientDelegatedFs: boolean;
  fileState?: FileStateStore;
  batches: EditBatches;
  parallel: () => boolean;
  onWarning: (message: string) => void;
  /** The reason no program may be started now (emergency stop). */
  halted?: () => string | undefined;
  /** The argv a program is started as while it may (a network stop cuts it off). */
  confine?: (argv: string[]) => string[];
}

export function buildVerifyHooks(opts: BuildVerifyHookOptions): Partial<VerifyHooks> {
  const { config, trust, onWarning, deps } = opts;
  const hasCommand = config.verify?.command !== undefined;
  const hasRules = (config.verify?.rules?.length ?? 0) > 0;
  if (!hasCommand && !hasRules) return {};
  if (!trust.trusted) {
    onWarning(
      `Verification command/rules in ${trust.root} are disabled because this folder is not trusted. ` +
        `Run \`karsa trust ${trust.quotedRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
    );
    return {};
  }
  if (opts.clientDelegatedFs) {
    const label = config.verify?.command ?? "[[verify.rules]]";
    onWarning(
      `Verification "${label}" is skipped because file operations are delegated to the ACP client.`,
    );
    return {};
  }
  const hooks = createVerifyHooks({
    ...(hasCommand ? { command: config.verify!.command! } : {}),
    ...(hasRules ? { rules: config.verify!.rules! } : {}),
    ...(opts.fileState ? { fileState: opts.fileState } : {}),
    cwd: opts.cwd,
    ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
    baseEnv: { ...shellBaseEnv(deps.env, opts.hiddenEnv), [AGENT_SHELL_ENV]: "1" },
    envPassthrough: config.bash.envPassthrough,
    ...(config.verify?.timeoutS !== undefined ? { timeoutS: config.verify.timeoutS } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    batches: opts.batches,
    parallel: opts.parallel,
    onWarning,
    ...(opts.confine
      ? {
          run: (command, cwd, o) => runVerifyCommand(command, cwd, { ...o, wrap: opts.confine! }),
          runArgv: (argv, cwd, o) => runVerifyArgv(argv, cwd, { ...o, wrap: opts.confine! }),
        }
      : {}),
  });
  // Said once per stop, at the first edit that would have been verified.
  let told = false;
  const stopped = (): string | undefined => {
    const why = opts.halted?.();
    if (why === undefined) told = false;
    return why;
  };
  return {
    ...hooks,
    async afterToolCall(call, result, signal) {
      const why = stopped();
      if (why === undefined) return hooks.afterToolCall(call, result, signal);
      if (!told && isEdit(call.name) && !result.isError) {
        told = true;
        onWarning(`[verify] skipped: ${why}`);
      }
      return result;
    },
    ...(hooks.beforeEdit
      ? { beforeEdit: async (call, signal) => (stopped() === undefined ? hooks.beforeEdit!(call, signal) : undefined) }
      : {}),
  };
}

export function buildVerifyHook(opts: BuildVerifyHookOptions): Hooks["afterToolCall"] | undefined {
  return buildVerifyHooks(opts).afterToolCall;
}
