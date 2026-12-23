// The `[verify]` hook of a session: runs the project's check command and/or `[[verify.rules]]`
// after write tools, but only where that is safe (trusted folder, local file operations).

import type { Config } from "../../config";
import type { FileStateStore, Hooks } from "../../core";
import { AGENT_SHELL_ENV } from "../../shared/env-name";
import type { CliDeps } from "../deps";
import { createVerifyHooks, type EditBatches, type VerifyHooks } from "./verify";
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
  });
  const stopped = (): boolean => opts.halted?.() !== undefined;
  return {
    ...hooks,
    afterToolCall: async (call, result, signal) => (stopped() ? result : hooks.afterToolCall(call, result, signal)),
    ...(hooks.beforeEdit
      ? { beforeEdit: async (call, signal) => (stopped() ? undefined : hooks.beforeEdit!(call, signal)) }
      : {}),
  };
}

export function buildVerifyHook(opts: BuildVerifyHookOptions): Hooks["afterToolCall"] | undefined {
  return buildVerifyHooks(opts).afterToolCall;
}
