// The `<skills>` block: names and descriptions only. The body of a skill is loaded with `skill_view`.

import type { ContextProvider } from "../core";
import type { Skill } from "./discover";

/** Total size of the block, in characters. */
export const MAX_INDEX_CHARS = 8000;

const HEADER =
  "Reusable instructions for kinds of task. Only names and descriptions are listed here; before following a skill, load it with skill_view(name).";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function omittedNote(n: number): string {
  return `(${n} more skill${n === 1 ? "" : "s"} not listed; call skill_view with a name to load one.)\n`;
}

/** The block for these skills, or `undefined` when there are none. Sorted by name, at most `maxChars` long. */
export function renderSkillsBlock(skills: readonly Skill[], maxChars: number = MAX_INDEX_CHARS): string | undefined {
  if (skills.length === 0) return undefined;
  const sorted = [...skills].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const open = `<skills>\n${HEADER}\n`;
  const close = "</skills>";
  const lines: string[] = [];
  let used = open.length + close.length;
  for (let i = 0; i < sorted.length; i++) {
    const line = `- ${sorted[i]!.name}: ${oneLine(sorted[i]!.description)}\n`;
    const rest = sorted.length - (i + 1);
    // What is left unlisted after this line needs its note to fit too.
    if (used + line.length + (rest > 0 ? omittedNote(rest).length : 0) > maxChars) break;
    lines.push(line);
    used += line.length;
  }
  const omitted = sorted.length - lines.length;
  return `${open}${lines.join("")}${omitted > 0 ? omittedNote(omitted) : ""}${close}`;
}

export interface SkillsContextOptions {
  /** Finds the skills when the first message is built. */
  discover: () => Promise<Skill[]>;
  maxChars?: number;
}

/** Provider for the first user message of a session; no skills means no block. */
export function createSkillsContextProvider(options: SkillsContextOptions): ContextProvider {
  return {
    async blocks() {
      const block = renderSkillsBlock(await options.discover(), options.maxChars);
      return block === undefined ? [] : [block];
    },
  };
}
