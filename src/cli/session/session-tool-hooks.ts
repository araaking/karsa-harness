// What runs around a session's tool calls besides the gate: `[verify]`, the path rules and nested
// instructions of the files touched, and the user's `post_tool` hooks.

import type { Config } from "../../config";
import { compileStreamRules, type FileStateStore, type Hooks } from "../../core";
import { createNestedInstructionsHook, createPathRules } from "../../prompt";
import type { CliDeps } from "../deps";
import { composeAfterToolCall } from "./after-tool";
import type { FolderTrust } from "./session-toolset";
import { buildVerifyHooks } from "./session-verify";
import { createEditBatches } from "./verify";

type Gate = NonNullable<Hooks["beforeToolCall"]>;

export interface ToolHooksInputs {
  config: Config;
  cwd: string;
  deps: Pick<CliDeps, "env" | "platform">;
  hiddenEnv: string[];
  trust: FolderTrust;
  clientDelegatedFs: boolean;
  fileState: FileStateStore;
  /** Whether tools run concurrently now (a live mode switch changes it). */
  parallel: () => boolean;
  halted: () => string | undefined;
  gate: Gate;
  postTool?: Hooks["afterToolCall"] | undefined;
  onWarning: (message: string) => void;
}

export function buildToolHooks(i: ToolHooksInputs) {
  const { config, cwd, trust, onWarning } = i;
  const batches = createEditBatches();
  const verify = buildVerifyHooks({
    config, cwd, deps: i.deps, hiddenEnv: i.hiddenEnv, trust, clientDelegatedFs: i.clientDelegatedFs,
    fileState: i.fileState, batches, parallel: i.parallel, onWarning, halted: i.halted,
  });
  const gate: Gate = verify.beforeEdit
    ? async (call, signal) => {
        const decision = await i.gate(call, signal);
        if (decision.decision === "allow") {
          await verify.beforeEdit!(call, signal).catch(() => {});
        }
        return decision;
      }
    : i.gate;
  const pathRules = createPathRules({ root: trust.root, cwd, trusted: trust.trusted, onWarning });
  const nestedInstr = config.instructions.nested
    ? createNestedInstructionsHook({ root: trust.root, cwd, trusted: trust.trusted, files: config.instructions.files, maxChars: config.instructions.maxChars })
    : undefined;
  return {
    batches,
    verify,
    gate,
    pathRules,
    streamRules: compileStreamRules(pathRules.streamRules(), onWarning),
    afterToolCall: composeAfterToolCall(
      onWarning,
      verify.afterToolCall,
      pathRules.afterToolCall,
      nestedInstr?.afterToolCall as typeof pathRules.afterToolCall | undefined,
      i.postTool,
    ),
    /** Instructions injected once into messages that are now gone are injected again. */
    reset(): void {
      pathRules.reset();
      nestedInstr?.reset();
    },
  };
}
