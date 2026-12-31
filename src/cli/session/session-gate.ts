// The permission gate of the main agent (and its subagents): the rule-based gate from
// `permissions`, optionally observed (ACP reports decisions to the client) and optionally
// held back until the pending workspace checkpoint finished. `buildGateSet` wires a session's
// gates together with the user's lifecycle hooks.

import { permissionsPath, type Config, type PermissionMode } from "../../config";
import type { AskPermission, GateDecision, Hooks, Tool, ToolCallInfo } from "../../core";
import { createFileRuleStore, createGate, type GateOptions, type OutsideText } from "../../permissions";
import { lastingMemoryTools } from "./outside-text";
import { projectInstructionFiles } from "../../prompt";
import { SKILLS_LIST_TOOL, SKILL_VIEW_TOOL } from "../../skills";
import { ASK_USER_TOOL } from "../../tools";
import { errorMessage, type CliDeps } from "../deps";
import { profileWarnings } from "./agent-profiles";
import type { CheckpointController } from "./session-checkpoints";
import { shellBaseEnv } from "./session-env";
import type { SessionShell } from "./session-shell";
import type { FolderTrust } from "./session-toolset";
import type { SessionOptions } from "./session-types";
import { createUserHooksRunner } from "./user-hooks";

/** The instruction files the gate protects: the configured names and what the loaded file is made of. */
export function instructionFileReader(cwd: string, names: readonly string[], homedir?: string): () => string[] {
  return () => [...names, ...projectInstructionFiles(cwd, names, homedir)];
}

export interface SessionGateInputs {
  cwd: string;
  additionalCwds?: string[] | undefined;
  mode: "interactive" | "unattended";
  ask?: AskPermission | undefined;
  rules: GateOptions["rules"];
  allow: string[];
  allowAll: boolean;
  /** Where "always allow" answers persist. */
  rulesPath: string;
  platform?: string | undefined;
  /** Every tool of the session (what is "known", irreversible, read-only). */
  tools: readonly Tool[];
  memoryTools: readonly Tool[];
  skillsEnabled: boolean;
  gateObserver?: ((call: ToolCallInfo, decision: GateDecision) => void | Promise<void>) | undefined;
  checkpoints?: CheckpointController | undefined;
  isPlanMode?: (() => boolean) | undefined;
  getPermissionMode?: (() => PermissionMode) | undefined;
  folderTrusted: boolean;
  /** `[bash] shell`. */
  shell?: string | undefined;
  outsideText: OutsideText;
  repoConfigTouched?: boolean | undefined;
  onRepoConfigTouched?: GateOptions["onRepoConfigTouched"];
  /** `[instructions] files`. */
  instructionNames: readonly string[];
  homedir?: string | undefined;
  diffPreview?: boolean | undefined;
  checkEstop?: GateOptions["checkEstop"];
  getCustomMode?: GateOptions["getCustomMode"];
  preToolHook?: GateOptions["preToolHook"];
  onWarning: (message: string) => void;
}

export function buildSessionGate(inputs: SessionGateInputs): NonNullable<Hooks["beforeToolCall"]> {
  const { tools, memoryTools, onWarning } = inputs;
  const baseGate = createGate({
    cwd: inputs.cwd,
    folderTrusted: inputs.folderTrusted,
    ...(inputs.shell !== undefined ? { shell: inputs.shell } : {}),
    outsideText: inputs.outsideText,
    lastingTools: lastingMemoryTools(memoryTools),
    ...(inputs.repoConfigTouched ? { repoConfigTouched: true } : {}),
    ...(inputs.onRepoConfigTouched ? { onRepoConfigTouched: inputs.onRepoConfigTouched } : {}),
    instructionFiles: instructionFileReader(inputs.cwd, inputs.instructionNames, inputs.homedir),
    ...(inputs.additionalCwds !== undefined ? { additionalCwds: inputs.additionalCwds } : {}),
    mode: inputs.mode,
    ...(inputs.ask ? { ask: inputs.ask } : {}),
    rules: inputs.rules,
    allow: inputs.allow,
    allowAll: inputs.allowAll,
    store: createFileRuleStore(inputs.rulesPath, { onError: (e) => onWarning(e.message) }),
    irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
    defaultAllowTools: new Set([
      ...memoryTools.filter((t) => !t.irreversible).map((t) => t.name),
      ...(inputs.skillsEnabled ? [SKILL_VIEW_TOOL, SKILLS_LIST_TOOL] : []),
      // In-memory planning / user-question / read-only project history tools; none mutate files.
      "todo",
      ASK_USER_TOOL,
      ...(tools.some((t) => t.name === "history" && t.readOnly === true) ? ["history"] : []),
      // These only look at, or end, the background jobs and sub-agents this session started.
      "job",
      "subagent_status",
    ]),
    knownTools: new Set(tools.map((t) => t.name)),
    readOnlyTools: new Set(tools.filter((t) => t.readOnly === true).map((t) => t.name)),
    ...(inputs.isPlanMode ? { isPlanMode: inputs.isPlanMode } : {}),
    ...(inputs.getPermissionMode ? { getPermissionMode: inputs.getPermissionMode } : {}),
    ...(inputs.diffPreview !== undefined ? { diffPreview: inputs.diffPreview } : {}),
    ...(inputs.checkEstop ? { checkEstop: inputs.checkEstop } : {}),
    ...(inputs.getCustomMode ? { getCustomMode: inputs.getCustomMode } : {}),
    ...(inputs.preToolHook ? { preToolHook: inputs.preToolHook } : {}),
    ...(inputs.platform ? { platform: inputs.platform as NodeJS.Platform } : {}),
  });
  const observer = inputs.gateObserver;
  const observed: NonNullable<Hooks["beforeToolCall"]> = observer
    ? async (call, signal) => {
        const decision = await baseGate(call, signal);
        try {
          await observer(call, decision);
        } catch (e) {
          onWarning(`permission observer failed: ${errorMessage(e)}`);
        }
        return decision;
      }
    : baseGate;
  if (!inputs.checkpoints) return observed;
  return inputs.checkpoints.wrapGate(observed, new Set(tools.filter((t) => t.readOnly === true).map((t) => t.name)));
}

export interface GateSetInputs {
  opts: Pick<SessionOptions, "mode" | "ask" | "gateObserver" | "allow" | "allowAll" | "additionalCwds" | "repoConfigTouched">;
  config: Config;
  home: string;
  cwd: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  hiddenEnv: string[];
  trust: FolderTrust;
  tools: readonly Tool[];
  memoryTools: readonly Tool[];
  skillsEnabled: boolean;
  checkpoints: CheckpointController | undefined;
  shell: Pick<SessionShell, "halted" | "confine" | "checkEstop">;
  customMode: NonNullable<GateOptions["getCustomMode"]>;
  isPlanMode: () => boolean;
  getPermissionMode: () => PermissionMode;
  outsideText: OutsideText;
  /** Any of the session's gates saw `.git` written. */
  onRepoConfigTouched: () => void;
  onWarning: (message: string) => void;
}

export function buildGateSet(i: GateSetInputs) {
  const { opts, config, home, cwd, deps, trust, onWarning } = i;
  // User lifecycle hooks (`[[hooks]]`, strictly user config only, F2-08).
  const hooksIn = (at: string) =>
    config.hooks && config.hooks.length > 0
      ? createUserHooksRunner({ hooks: config.hooks, cwd: at, baseEnv: shellBaseEnv(deps.env, i.hiddenEnv), onWarning, halted: i.shell.halted, confine: i.shell.confine })
      : undefined;
  const userHooks = hooksIn(cwd);
  for (const warning of profileWarnings({ home, cwd, trusted: trust.trusted })) onWarning(warning);

  const shared = {
    cwd, additionalCwds: opts.additionalCwds, rules: config.permissions.rules,
    allow: opts.allow, allowAll: opts.allowAll, rulesPath: permissionsPath(home, cwd), platform: deps.platform,
    tools: i.tools, memoryTools: i.memoryTools, skillsEnabled: i.skillsEnabled,
    isPlanMode: i.isPlanMode,
    getPermissionMode: i.getPermissionMode, folderTrusted: trust.trusted, onWarning,
    shell: config.bash.shell, outsideText: i.outsideText,
    repoConfigTouched: opts.repoConfigTouched, onRepoConfigTouched: i.onRepoConfigTouched,
    instructionNames: config.instructions.files, homedir: deps.homedir,
    diffPreview: config.permissions.diffPreview ?? true,
    checkEstop: i.shell.checkEstop,
    ...(userHooks ? { preToolHook: userHooks.preTool } : {}),
  };
  const gate = buildSessionGate({
    ...shared,
    mode: opts.mode, ask: opts.ask, gateObserver: opts.gateObserver, checkpoints: i.checkpoints, getCustomMode: i.customMode,
  });
  // Background children use an unattended gate so they never block waiting for interactive prompts.
  const unattendedGate = buildSessionGate({
    ...shared,
    mode: "unattended",
    getCustomMode: i.customMode,
  });
  // A worktree child's gate and hooks: the session's, judged against the worktree (no checkpoints).
  const worktreeHooks = (at: string) => {
    const hooks = hooksIn(at);
    const atWorktree = { ...shared, cwd: at, mode: opts.mode, ask: opts.ask, gateObserver: opts.gateObserver, getCustomMode: i.customMode };
    return { gate: buildSessionGate({ ...atWorktree, ...(hooks ? { preToolHook: hooks.preTool } : {}) }), postTool: hooks?.postTool };
  };
  return { userHooks, gate, unattendedGate, worktreeHooks };
}
