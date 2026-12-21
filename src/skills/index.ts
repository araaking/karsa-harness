// Skills: reusable instructions kept as `SKILL.md` folders, listed by name and loaded on demand.

import type { ContextProvider, Tool } from "../core";
import { discoverSkills, type DiscoverOptions, type Skill, type SkillRoot } from "./discover";
import { createSkillsContextProvider } from "./index-provider";
import type { HostLookup } from "./netguard";
import { createSkillManageTool } from "./skill-manage";
import { createSkillViewTool } from "./skill-view";
import { createSkillsListTool } from "./skills-list";

export {
  checkSkillText,
  discoverSkills,
  findSkill,
  isValidSkillName,
  loadSkill,
  MAX_DESCRIPTION_CHARS,
  NAME_PATTERN,
  skillApplies,
  SKILL_FILE,
  type DiscoverOptions,
  type Skill,
  type SkillRoot,
  type SkillScope,
} from "./discover";
export {
  COMMAND_NAME_PATTERN,
  expandCommand,
  loadCommands,
  MAX_COMMAND_CHARS,
  type CommandDef,
} from "./commands";
export { createSkillsContextProvider, MAX_INDEX_CHARS, renderSkillsBlock } from "./index-provider";
export {
  createSkillManageTool,
  MAX_IMPORT_CHARS,
  MAX_SKILL_CONTENT_CHARS,
  MAX_SUPPORT_FILE_BYTES,
  replaceOnce,
  stagedSkillManage,
} from "./skill-manage";
export {
  acceptPendingSkill,
  listPendingSkills,
  pendingSkillsDir,
  rejectPendingSkill,
  type PendingSkill,
} from "./pending";
export { createSkillViewTool } from "./skill-view";
export { createSkillsListTool } from "./skills-list";

export const SKILL_VIEW_TOOL = "skill_view";
export const SKILL_MANAGE_TOOL = "skill_manage";
export const SKILLS_LIST_TOOL = "skills_list";

export interface SkillsOptions {
  /** `<cwd>/.agents/skills`: read-only for Karsa, wins over the user root. Omit for an
   * untrusted folder: its project skills are then not discovered at all. */
  projectRoot?: string;
  /** `<KARSA_HOME>/skills`: the only folder Karsa writes skills to. */
  userRoot: string;
  onWarning: (message: string) => void;
  /** Platform for `platforms:` conditions. Default `process.platform`. */
  platform?: string;
  /** Tools present in the session, for `tools:` conditions. */
  availableTools?: ReadonlySet<string>;
  /** Fetch override for `skill_manage` import_url (tests). Default global `fetch`. */
  fetch?: typeof fetch;
  /** Host resolver for the `import_url` public-host check (tests). Default: the system resolver. */
  lookup?: HostLookup;
  /** Skip the `import_url` public-host check (tests that use a local server only; the CLI never sets it). */
  allowPrivateHosts?: boolean;
}

export interface Skills {
  roots: SkillRoot[];
  /** The `<skills>` block for the first message. */
  contextProvider: ContextProvider;
  /** `skill_view`, `skills_list` and `skill_manage`. */
  tools: Tool[];
  list(): Promise<Skill[]>;
}

/** Wires discovery, the index provider and the two tools over the two roots. */
export function createSkills(options: SkillsOptions): Skills {
  const roots: SkillRoot[] = [
    ...(options.projectRoot !== undefined ? [{ dir: options.projectRoot, scope: "project" as const }] : []),
    { dir: options.userRoot, scope: "user" },
  ];
  const condition: DiscoverOptions = {
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.availableTools !== undefined ? { availableTools: options.availableTools } : {}),
  };
  const list = () => discoverSkills(roots, options.onWarning, condition);
  return {
    roots,
    list,
    contextProvider: createSkillsContextProvider({ discover: list }),
    tools: [
      createSkillViewTool({ roots, onWarning: options.onWarning, condition }),
      createSkillsListTool({ roots, onWarning: options.onWarning, condition }),
      createSkillManageTool({
        roots,
        userRoot: options.userRoot,
        onWarning: options.onWarning,
        condition,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
        ...(options.lookup !== undefined ? { lookup: options.lookup } : {}),
        ...(options.allowPrivateHosts === true ? { allowPrivateHosts: true } : {}),
      }),
    ],
  };
}
export { parseFrontmatter, type Frontmatter } from "../shared/frontmatter";
