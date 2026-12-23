// The session modes there are: the built-in ones and the `[modes.<name>]` tables (F2-07).

import { MODES, type CustomModeConfig, type SessionModeName } from "./schema";

/** The built-in modes, then the `[modes.<name>]` ones. */
export function modeNames(modes: Record<string, CustomModeConfig> | undefined): string[] {
  return [...new Set<string>([...MODES, ...Object.keys(modes ?? {})])];
}

/** The mode a typed name means: exactly, else without regard to case. */
export function findMode(modes: Record<string, CustomModeConfig> | undefined, typed: string): SessionModeName | undefined {
  const names = modeNames(modes);
  const lower = typed.toLowerCase();
  return names.find((n) => n === typed) ?? names.find((n) => n.toLowerCase() === lower);
}

/** `[modes.<name>]`; an own key only (`constructor` is not a mode). */
export function modeTable(modes: Record<string, CustomModeConfig> | undefined, name: string): CustomModeConfig | undefined {
  return modes && Object.hasOwn(modes, name) ? modes[name] : undefined;
}
