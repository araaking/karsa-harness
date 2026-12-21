import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../core";
import { errorMessage } from "../shared/errors";
import {
  discoverSkills,
  findSkill,
  isValidSkillName,
  SKILL_FILE,
  type DiscoverOptions,
  type SkillRoot,
} from "./discover";
import {
  capText,
  isFile,
  listSkillFiles,
  MAX_SKILL_VIEW_BYTES,
  MAX_VIEW_BYTES,
  MAX_VIEW_LINES,
  readHead,
  resolveInSkill,
} from "./files";
import { errorResult, looksBinary, textResult, validate } from "./util";

export interface SkillViewOptions {
  /** Skill roots, highest precedence first. */
  roots: readonly SkillRoot[];
  onWarning: (message: string) => void;
  /** Platform/tools conditions: skills that do not apply here are reported as absent. */
  condition?: DiscoverOptions;
}

const schema = Type.Object({
  name: Type.String({ minLength: 1, description: "Name of the skill, as listed in the <skills> block." }),
  file_path: Type.Optional(
    Type.String({
      minLength: 1,
      description: "A file inside the skill folder (for example references/api.md). Omit it to read SKILL.md.",
    }),
  ),
});

/** How much of a supporting file is read before it is cut (a little more than is shown, to count lines). */
const READ_LIMIT = MAX_VIEW_BYTES * 4;
const NAME_LIST_LIMIT = 30;

export function createSkillViewTool(options: SkillViewOptions): Tool {
  return {
    name: "skill_view",
    readOnly: true,
    description:
      "Load a skill listed in the <skills> block. Without file_path it returns the whole SKILL.md and the list of the skill's other files; " +
      "with file_path it returns that file (text, at most 50 KB / 2000 lines). Load a skill before following it.",
    parameters: schema,
    describe(params): ToolDescription {
      const p = (typeof params === "object" && params !== null ? params : {}) as { name?: unknown; file_path?: unknown };
      const name = typeof p.name === "string" ? p.name : "";
      const file = typeof p.file_path === "string" && p.file_path !== "" ? p.file_path : undefined;
      const resource = file ? `${name}/${file}` : name;
      return { action: "skill_view", resource, summary: file ? `View skill ${name}: ${file}` : `View skill ${name}` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("skill_view", schema, params);
      if (!v.ok) return errorResult(v.error);
      const { name, file_path: filePath } = v.value;
      if (!isValidSkillName(name)) return errorResult(`"${name}" is not a valid skill name.`);
      try {
        const skill = await findSkill(options.roots, name, options.onWarning, options.condition);
        if (!skill) {
          const names = (await discoverSkills(options.roots, () => {}, options.condition)).map((s) => s.name);
          const shown = names.slice(0, NAME_LIST_LIMIT).join(", ");
          return errorResult(
            names.length === 0
              ? `Skill "${name}" not found; there are no skills.`
              : `Skill "${name}" not found. Available: ${shown}${names.length > NAME_LIST_LIMIT ? ", ..." : ""}.`,
          );
        }

        if (filePath === undefined) {
          const head = await readHead(skill.file, MAX_SKILL_VIEW_BYTES * 2);
          const capped = capText(head.buf.toString("utf8"), MAX_SKILL_VIEW_BYTES, MAX_VIEW_LINES * 2, head.size);
          const listing = await listSkillFiles(skill.dir);
          let text = capped.text;
          if (listing.files.length > 0) {
            text += `\n\n[Other files in this skill; read one with skill_view(name, file_path):\n${listing.files.join("\n")}${
              listing.more > 0 ? `\n... and ${listing.more} more` : ""
            }]`;
          }
          return textResult(text, { name, scope: skill.scope, path: skill.file, truncated: capped.truncated });
        }

        const target = await resolveInSkill(skill.dir, filePath);
        if (!target.ok) return errorResult(target.error);
        if (target.rel === SKILL_FILE) return errorResult("Call skill_view without file_path to read SKILL.md.");
        if (!(await isFile(target.abs))) {
          return errorResult(`File "${target.rel}" not found in skill "${name}". Call skill_view("${name}") to list its files.`);
        }
        const head = await readHead(target.abs, READ_LIMIT);
        if (looksBinary(head.buf)) return errorResult(`"${target.rel}" looks like a binary file; skill_view only shows text.`);
        const capped = capText(head.buf.toString("utf8"), MAX_VIEW_BYTES, MAX_VIEW_LINES, head.size);
        return textResult(capped.text, { name, scope: skill.scope, path: target.abs, truncated: capped.truncated });
      } catch (e) {
        return errorResult(`skill_view failed: ${errorMessage(e)}`);
      }
    },
  };
}
