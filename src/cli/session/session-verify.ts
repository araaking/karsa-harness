// The `[verify]` hook of a session: runs the project's check command and/or `[[verify.rules]]`
// after write tools, but only where that is safe (trusted folder, local file operations).

import type { Config } from "../../config";
import type { FileStateStore, Hooks } from "../../core";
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
  return createVerifyHooks({
    ...(hasCommand ? { command: config.verify!.command! } : {}),
    ...(hasRules ? { rules: config.verify!.rules! } : {}),
    ...(opts.fileState ? { fileState: opts.fileState } : {}),
    cwd: opts.cwd,
    ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
    baseEnv: shellBaseEnv(deps.env, opts.hiddenEnv),
    envPassthrough: config.bash.envPassthrough,
    ...(config.verify?.timeoutS !== undefined ? { timeoutS: config.verify.timeoutS } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    batches: opts.batches,
    parallel: opts.parallel,
    onWarning,
  });
}

export function buildVerifyHook(opts: BuildVerifyHookOptions): Hooks["afterToolCall"] | undefined {
  return buildVerifyHooks(opts).afterToolCall;
}
