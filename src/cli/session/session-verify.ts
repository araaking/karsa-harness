// The `[verify]` hook of a session: runs the project's check command after write tools, but only
// where that is safe (trusted folder, local file operations).

import type { Config } from "../../config";
import type { Hooks } from "../../core";
import type { CliDeps } from "../deps";
import { createVerifyHook, type EditBatches } from "./verify";
import { shellBaseEnv } from "./session-env";
import type { FolderTrust } from "./session-toolset";

export function buildVerifyHook(opts: {
  config: Config;
  cwd: string;
  deps: Pick<CliDeps, "env" | "platform">;
  hiddenEnv: string[];
  trust: FolderTrust;
  clientDelegatedFs: boolean;
  batches: EditBatches;
  parallel: () => boolean;
  onWarning: (message: string) => void;
}): Hooks["afterToolCall"] | undefined {
  const { config, trust, onWarning, deps } = opts;
  if (config.verify?.command === undefined) return undefined;
  if (!trust.trusted) {
    onWarning(
      `Verification command in ${trust.root} is disabled because this folder is not trusted. ` +
        `Run \`karsa trust ${trust.quotedRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
    );
    return undefined;
  }
  if (opts.clientDelegatedFs) {
    onWarning(
      `Verification command "${config.verify.command}" is skipped because file operations are delegated to the ACP client.`,
    );
    return undefined;
  }
  return createVerifyHook({
    command: config.verify.command,
    cwd: opts.cwd,
    ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
    baseEnv: shellBaseEnv(deps.env, opts.hiddenEnv),
    envPassthrough: config.bash.envPassthrough,
    ...(config.verify.timeoutS !== undefined ? { timeoutS: config.verify.timeoutS } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    batches: opts.batches,
    parallel: opts.parallel,
    onWarning,
  });
}
