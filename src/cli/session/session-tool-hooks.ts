// What runs around a session's tool calls besides the gate: `[verify]`, the path rules and nested
// instructions of the files touched, and the user's `post_tool` hooks.

import type { Config } from "../../config";
import { compileStreamRules, type FileStateStore, type Hooks } from "../../core";
import { createNestedInstructionsHook, createPathRules, type PathRules } from "../../prompt";
import type { CliDeps } from "../deps";
import { composeAfterToolCall } from "./after-tool";
import type { FolderTrust } from "./session-toolset";
import { buildVerifyHooks } from "./session-verify";
import { createEditBatches } from "./verify";

type Gate = NonNullable<Hooks["beforeToolCall"]>;

export interface ToolHooksInputs {
  config: Config;
  cwd: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  hiddenEnv: string[];
  trust: FolderTrust;
  clientDelegatedFs: boolean;
  fileState: FileStateStore;
  /** Whether tools run concurrently now (a live mode switch changes it). */
  parallel: () => boolean;
  halted: () => string | undefined;
  confine?: ((argv: string[]) => string[]) | undefined;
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
    ...(i.confine ? { confine: i.confine } : {}),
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
  const rules = createPathRules({ root: trust.root, cwd, trusted: trust.trusted, onWarning });
  const nested = config.instructions.nested
    ? createNestedInstructionsHook({
        root: trust.root, cwd, trusted: trust.trusted, homedir: i.deps.homedir,
        files: config.instructions.files, maxChars: config.instructions.maxChars,
      })
    : undefined;
  // One object for both, so sub-agents (which fork it) and compaction resets cover nested files too.
  const pathRules = nested ? withNestedInstructions(rules, nested, onWarning) : rules;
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
      i.postTool,
    ),
    /** Instructions injected once into messages that are now gone are injected again. */
    reset(): void {
      pathRules.reset();
    },
  };
}

/** The path rules plus the nested instruction files of what is touched, forked and reset together. */
function withNestedInstructions(
  rules: PathRules,
  nested: ReturnType<typeof createNestedInstructionsHook>,
  onWarning: (message: string) => void,
): PathRules {
  return {
    afterToolCall: composeAfterToolCall(onWarning, rules.afterToolCall, nested.afterToolCall as PathRules["afterToolCall"]),
    streamRules: () => rules.streamRules(),
    reset(): void {
      rules.reset();
      nested.reset();
    },
    fork: () => withNestedInstructions(rules.fork(), nested.fork(), onWarning),
  };
}
