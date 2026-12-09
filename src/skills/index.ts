// Skills: reusable instructions kept as `SKILL.md` folders, listed by name and loaded on demand.

import type { ContextProvider, Tool } from "../core";
import { discoverSkills, type Skill, type SkillRoot } from "./discover";
import { createSkillsContextProvider } from "./index-provider";
import { createSkillManageTool } from "./skill-manage";
import { createSkillViewTool } from "./skill-view";

export {
  checkSkillText,
  discoverSkills,
  findSkill,
  isValidSkillName,
  loadSkill,
  MAX_DESCRIPTION_CHARS,
  NAME_PATTERN,
  SKILL_FILE,
  type Skill,
  type SkillRoot,
  type SkillScope,
} from "./discover";
export { parseFrontmatter, type Frontmatter } from "./frontmatter";
export { createSkillsContextProvider, MAX_INDEX_CHARS, renderSkillsBlock } from "./index-provider";
export { createSkillManageTool, MAX_SKILL_CONTENT_CHARS, MAX_SUPPORT_FILE_BYTES, replaceOnce } from "./skill-manage";
export { createSkillViewTool } from "./skill-view";

export const SKILL_VIEW_TOOL = "skill_view";
export const SKILL_MANAGE_TOOL = "skill_manage";

export interface SkillsOptions {
  /** `<cwd>/.agents/skills`: read-only for Karsa, wins over the user root. */
  projectRoot: string;
  /** `<KARSA_HOME>/skills`: the only folder Karsa writes skills to. */
  userRoot: string;
  onWarning: (message: string) => void;
}

export interface Skills {
  roots: SkillRoot[];
  /** The `<skills>` block for the first message. */
  contextProvider: ContextProvider;
  /** `skill_view` and `skill_manage`. */
  tools: Tool[];
  list(): Promise<Skill[]>;
}

/** Wires discovery, the index provider and the two tools over the two roots. */
export function createSkills(options: SkillsOptions): Skills {
  const roots: SkillRoot[] = [
    { dir: options.projectRoot, scope: "project" },
    { dir: options.userRoot, scope: "user" },
  ];
  const list = () => discoverSkills(roots, options.onWarning);
  return {
    roots,
    list,
    contextProvider: createSkillsContextProvider({ discover: list }),
    tools: [
      createSkillViewTool({ roots, onWarning: options.onWarning }),
      createSkillManageTool({ roots, userRoot: options.userRoot, onWarning: options.onWarning }),
    ],
  };
}
