// The prompt side of a session: the static system prompt and the per-turn context providers.

import type { ContextProvider } from "../../core";
import {
  buildSystemPrompt,
  createEnvironmentProvider,
  createProjectInstructionsProvider,
} from "../../prompt";
import { resolveShell } from "../../tools";
import type { Skills } from "../../skills";

/** An ACP-supplied prompt replaces the static one (memory guidance is appended); otherwise the built-in prompt. */
export function buildSessionSystem(opts: {
  systemPrompt?: string | undefined;
  memoryGuidance: string;
  skills: boolean;
}): string {
  if (opts.systemPrompt !== undefined && opts.systemPrompt.trim() !== "") {
    return opts.memoryGuidance.trim() !== ""
      ? `${opts.systemPrompt}\n\n${opts.memoryGuidance}`
      : opts.systemPrompt;
  }
  return buildSystemPrompt({ memoryGuidance: opts.memoryGuidance, skills: opts.skills });
}

export interface ContextInputs {
  cwd: string;
  additionalCwds?: string[] | undefined;
  shellPath?: string | undefined;
  env: Record<string, string | undefined>;
  now: () => number;
  platform?: string | undefined;
  projectTrusted: boolean;
  /** `[instructions]` of the config: file names, character budget, and optional user/nested toggles. */
  instructions?: { files: readonly string[]; maxChars: number; user?: boolean; nested?: boolean } | undefined;
  /** Optional path to the user-global AGENTS.md (`<home>/AGENTS.md`). */
  userInstructionsFile?: string | undefined;
  /** The user's home folder, which is not the project root of the folders under it. */
  homedir?: string | undefined;
  memoryProvider?: ContextProvider | undefined;
}

/** Providers in fixed order: environment, project instructions, memory, skills (when present). */
export function createContextProviderSet(inputs: ContextInputs): (skills: Skills | undefined) => ContextProvider[] {
  let shell: string | undefined;
  try {
    shell = resolveShell({ ...(inputs.shellPath ? { shellPath: inputs.shellPath } : {}), env: inputs.env });
  } catch {
    shell = undefined; // the bash tool reports this itself when it is used
  }
  const fixed: ContextProvider[] = [
    createEnvironmentProvider({
      cwd: inputs.cwd,
      ...(inputs.additionalCwds !== undefined ? { additionalDirs: inputs.additionalCwds } : {}),
      ...(shell !== undefined ? { shell } : {}),
      now: () => new Date(inputs.now()),
      ...(inputs.platform ? { platform: inputs.platform } : {}),
    }),
    createProjectInstructionsProvider({
      cwd: inputs.cwd,
      trusted: inputs.projectTrusted,
      homedir: inputs.homedir,
      ...(inputs.instructions?.user !== false && inputs.userInstructionsFile
        ? { userFile: inputs.userInstructionsFile }
        : {}),
      ...(inputs.instructions ? { files: inputs.instructions.files, maxChars: inputs.instructions.maxChars } : {}),
    }),
  ];
  if (inputs.memoryProvider) fixed.push(inputs.memoryProvider);
  return (skills) => (skills ? [...fixed, skills.contextProvider] : [...fixed]);
}
