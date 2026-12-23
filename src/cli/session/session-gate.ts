// The permission gate of the main agent (and its subagents): the rule-based gate from
// `permissions`, optionally observed (ACP reports decisions to the client) and optionally
// held back until the pending workspace checkpoint finished.

import type { PermissionMode } from "../../config";
import type { AskPermission, GateDecision, Hooks, Tool, ToolCallInfo } from "../../core";
import { createFileRuleStore, createGate, type GateOptions } from "../../permissions";
import { projectInstructionFiles } from "../../prompt";
import { SKILLS_LIST_TOOL, SKILL_VIEW_TOOL } from "../../skills";
import { ASK_USER_TOOL } from "../../tools";
import { errorMessage } from "../deps";
import type { CheckpointController } from "./session-checkpoints";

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
