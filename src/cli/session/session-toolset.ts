// The tool set of a session as a function of the session mode: base tools + memory tools + skill
// tools + extra (MCP / front-end) tools + the subagent tool, filtered by mode. Switching mode is a
// pure recomputation (`buildToolset(mode)`), not an in-place patch.

import { existsSync, statSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import {
  mcpNeutralDir,
  projectCommandsDir,
  projectMcpPath,
  projectSkillsDir,
  skillsDir,
  type Config,
  type SessionModeName,
} from "../../config";
import type { Tool } from "../../core";
import type { ServerFolders } from "../../memory";
import { findProjectInstructions, findTrustRoot, projectRulesDir } from "../../prompt";
import { createSkills, SKILL_MANAGE_TOOL, SKILLS_LIST_TOOL, SKILL_VIEW_TOOL, type Skills } from "../../skills";
import { isFolderTrusted } from "../../config";
import type { CliDeps } from "../deps";

/** The tools a mode offers the model: minimal is read-only tools only. */
export function filterToolsForMode(tools: readonly Tool[], mode: SessionModeName): Tool[] {
  if (mode === "minimal") return tools.filter((t) => t.readOnly === true);
  return [...tools];
}

export interface FolderTrust {
  trusted: boolean;
  /** Git root (or cwd) the trust decision is about; see `findTrustRoot`. */
  root: string;
  /** `root`, quoted when it contains whitespace (for `karsa trust <root>` hints). */
  quotedRoot: string;
}

const isFolder = (path: string): boolean => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Which project-supplied files exist in `cwd` that require folder trust before loading. */
export function inspectProjectTrustFiles(
  cwd: string,
  homedir: string = osHomedir(),
): {
  instructions: boolean;
  rules: boolean;
  skills: boolean;
  commands: boolean;
  mcp: boolean;
  any: boolean;
} {
  const instructions = findProjectInstructions(cwd, undefined, homedir) !== undefined;
  const rules = isFolder(projectRulesDir(findTrustRoot(cwd, homedir)));
  const skills = isFolder(projectSkillsDir(cwd));
  const commands = isFolder(projectCommandsDir(cwd));
  const mcp = existsSync(projectMcpPath(cwd));
  return { instructions, rules, skills, commands, mcp, any: instructions || rules || skills || commands || mcp };
}

/**
 * Folder trust: a project's own AGENTS.md, .agents/rules, skills and commands are instructions, so they are loaded
 * only from trusted folders (or with KARSA_TRUST_PROJECT=1 for this run). Warns once when
 * something would have been loaded.
 */
export function resolveFolderTrust(opts: {
  cwd: string;
  home: string;
  deps: Pick<CliDeps, "env" | "platform" | "homedir">;
  onWarning: (message: string) => void;
}): FolderTrust {
  const { cwd, home, deps, onWarning } = opts;
  const homedir = deps.homedir ?? osHomedir();
  const root = findTrustRoot(cwd, homedir);
  const quotedRoot = /\s/.test(root) ? `"${root}"` : root;
  const trusted = deps.env.KARSA_TRUST_PROJECT === "1" || isFolderTrusted(home, root, deps.platform);
  if (!trusted) {
    const found = inspectProjectTrustFiles(cwd, homedir);
    if (found.instructions || found.rules || found.skills || found.commands) {
      onWarning(
        `Project instructions/skills/commands in ${root} are not loaded because this folder is not trusted. ` +
          `Run \`karsa trust ${quotedRoot}\` to trust it, or set KARSA_TRUST_PROJECT=1 for this run.`,
      );
    }
  }
  return { trusted, root, quotedRoot };
}

/** What `doctor` and `setup` tell a memory provider about where a server of the user's may start. */
export function serverFolders(deps: Pick<CliDeps, "cwd" | "env" | "platform" | "homedir">, home: string): ServerFolders {
  const { trusted } = resolveFolderTrust({ cwd: deps.cwd, home, deps, onWarning: () => {} });
  return { trusted, neutralDir: mcpNeutralDir(home) };
}

export interface Toolset {
  mode: SessionModeName;
  /** Every tool of the session, regardless of mode (what the permission gate knows about). */
  all: Tool[];
  /** What the model is offered in this mode. */
  offered: Tool[];
  /** What a subagent can use (no `subagent` tool of its own), before mode filtering. */
  childTools: Tool[];
  /** Skills judged against the tools of THIS mode; `undefined` when `[skills] enabled = false`. */
  skills: Skills | undefined;
}

export interface ToolsetInputs {
  config: Pick<Config, "skills">;
  home: string;
  cwd: string;
  platform?: string | undefined;
  projectTrusted: boolean;
  base: readonly Tool[];
  memoryTools: readonly Tool[];
  extraTools?: readonly Tool[];
  subagentTool?: Tool | undefined;
  /** Name of the subagent tool, to exclude from the child's tools. */
  subagentToolName: string;
  onWarning: (message: string) => void;
}

export interface ToolsetBuilder {
  buildToolset(mode: SessionModeName): Toolset;
}

export function createToolsetBuilder(inputs: ToolsetInputs): ToolsetBuilder {
  const skillWarned = new Set<string>();
  const extra = inputs.extraTools ?? [];
  const makeSkills = (mode: SessionModeName): Skills | undefined => {
    if (!inputs.config.skills.enabled) return undefined;
    const offered = filterToolsForMode(
      [...inputs.base, ...inputs.memoryTools, ...extra, ...(inputs.subagentTool ? [inputs.subagentTool] : [])],
      mode,
    );
    return createSkills({
      ...(inputs.projectTrusted ? { projectRoot: projectSkillsDir(inputs.cwd) } : {}),
      userRoot: skillsDir(inputs.home),
      ...(inputs.platform ? { platform: inputs.platform } : {}),
      availableTools: new Set([
        ...offered.map((t) => t.name),
        SKILL_VIEW_TOOL,
        SKILLS_LIST_TOOL,
        ...(mode === "minimal" ? [] : [SKILL_MANAGE_TOOL]),
      ]),
      // Every skill call looks at the folders again; say each problem once.
      onWarning: (m) => {
        if (skillWarned.has(m)) return;
        skillWarned.add(m);
        inputs.onWarning(m);
      },
    });
  };
  return {
    buildToolset(mode) {
      const skills = makeSkills(mode);
      const all = [
        ...inputs.base,
        ...inputs.memoryTools,
        ...(skills?.tools ?? []),
        ...extra,
        ...(inputs.subagentTool ? [inputs.subagentTool] : []),
      ];
      return {
        mode,
        all,
        offered: filterToolsForMode(all, mode),
        childTools: all.filter((t) => t.name !== inputs.subagentToolName),
        skills,
      };
    },
  };
}

/** One-line summary of a tool call from the tool's own `describe`; `undefined` when it has none or it throws. */
export function describeToolCall(tools: readonly Tool[], name: string, args: unknown): string | undefined {
  const tool = tools.find((t) => t.name === name);
  if (!tool?.describe) return undefined;
  try {
    return tool.describe(args).summary;
  } catch {
    return undefined;
  }
}
