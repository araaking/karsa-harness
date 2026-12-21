import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core";
import { errorMessage } from "../shared/errors";
import { discoverSkills, type DiscoverOptions, type SkillRoot } from "./discover";
import { textResult } from "./util";

export interface SkillsListOptions {
  roots: readonly SkillRoot[];
  onWarning: (message: string) => void;
  condition?: DiscoverOptions;
}

const schema = Type.Object({});

/** `skills_list`: the same name/description lines as the `<skills>` index block, on demand. */
export function createSkillsListTool(options: SkillsListOptions): Tool {
  return {
    name: "skills_list",
    readOnly: true,
    description:
      "List the skills available in this session, one \"name: description\" line each. The same list " +
      "may already be in the <skills> block of the first message; this tool exists for when it is not, " +
      "or after skills were created or changed during the session.",
    parameters: schema,
    describe(): ToolDescription {
      return { action: "skills_list", resource: "", summary: "List skills" };
    },
    async execute(): Promise<ToolResult> {
      try {
        const skills = await discoverSkills(options.roots, options.onWarning, options.condition);
        if (skills.length === 0) return textResult("No skills available.", { count: 0 });
        const text = skills.map((s) => `${s.name}: ${s.description}`).join("\n");
        return textResult(text, { count: skills.length });
      } catch (e) {
        return { content: [{ type: "text", text: `skills_list failed: ${errorMessage(e)}` }], isError: true };
      }
    },
  };
}
