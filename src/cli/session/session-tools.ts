// The tools of a session's main agent: the built-in ones (with any client replacements), the optional
// web and `apply_patch` tools, and the builder that makes the tool set of each mode from all sources.

import type { Config } from "../../config";
import { createFileStateStore, type FileStateStore, type Message, type SecretRedactor, type Tool } from "../../core";
import type { McpTools } from "../../mcp";
import { createApplyPatchTool, createAskUserTool, createTools, createWebFetchTool, createWebSearchTool } from "../../tools";
import type { CliDeps } from "../deps";
import { childOwnTools, type ChildFolders } from "./child-tools";
import { imageByteLimitForConfig } from "./llm";
import { mergeSessionMcp } from "./mcp-config";
import { shellBaseEnv } from "./session-env";
import type { SessionShell } from "./session-shell";
import { createHistoryTool, createToolsetBuilder, type FolderTrust, type ToolsetBuilder } from "./session-toolset";
import type { SessionOptions } from "./session-types";
import { SUBAGENT_TOOL } from "./subagent";

export interface BaseToolsInputs {
  config: Config;
  cwd: string;
  outputsDir: string;
  env: CliDeps["env"];
  hiddenEnv: string[];
  /** Options of the bash tool from the session's shell. */
  shellBash: SessionShell["bash"];
  resumeMessages?: Message[] | undefined;
  model: string;
  toolOverrides?: SessionOptions["toolOverrides"];
  onWarning: (message: string) => void;
  /** `SessionOptions.fullDiffPreview`. */
  fullDiffPreview?: boolean | undefined;
}

/** What a permission question shows of a change when the whole of it is wanted. */
const FULL_DIFF_LINES = 20_000;
const FULL_DIFF_LINE_CHARS = 20_000;

export interface SessionBaseTools {
  /** What the main agent has read (edit/write check it). */
  fileState: FileStateStore;
  base: Tool[];
  webTools: Tool[];
  patchTools: Tool[];
  /** The tools one other agent has of its own (a sub-agent, in a worktree if asked; the reviewer). */
  ownFileTools: (worktree?: ChildFolders) => Tool[];
}

// `resumeMessages` is apart from the rest: `ownFileTools` holds what it is built from for the session.
export function buildBaseTools({ resumeMessages, ...i }: BaseToolsInputs): SessionBaseTools {
  const { config, cwd } = i;
  // Each agent has its own record of what it has read: the main one here, and a new one for every
  // other agent, whose history is not the main one's.
  const overridesFor = (fileState: FileStateStore) => new Map((i.toolOverrides?.(fileState) ?? []).map((t) => [t.name, t]));
  const fileState = createFileStateStore(); // empty again after a resume
  const full = i.fullDiffPreview === true;
  const configured = config.permissions.diffPreviewLines;
  const diffPreviewLines = full ? Math.max(configured ?? 0, FULL_DIFF_LINES) : (configured ?? 200);
  const diffPreviewLineChars = full ? FULL_DIFF_LINE_CHARS : undefined;
  const toolOptions: Parameters<typeof createTools>[0] = {
    cwd,
    outputsDir: i.outputsDir,
    bash: {
      ...(config.bash.shell !== undefined ? { shellPath: config.bash.shell } : {}),
      timeoutS: config.bash.timeoutS,
      maxTimeoutS: config.bash.maxTimeoutS,
      envPassthrough: config.bash.envPassthrough,
      condense: config.bash.condense,
      onWarning: i.onWarning,
      ...i.shellBash,
    },
    baseEnv: shellBaseEnv(i.env, i.hiddenEnv),
    fileState,
    maxImageBytes: imageByteLimitForConfig(config),
    searchBackend: config.search?.backend ?? "builtin",
    diffPreviewLines,
    ...(diffPreviewLineChars !== undefined ? { diffPreviewLineChars } : {}),
    editAnchors: config.edit?.anchors === true,
  };
  const created = createTools({ ...toolOptions, ...(resumeMessages ? { resumeMessages } : {}) });
  const delegated = overridesFor(fileState);
  const base = created.map((t) => delegated.get(t.name) ?? t);
  // Optional `web_fetch` / `web_search` tools (F2-10).
  const webTools: Tool[] = [];
  if (config.web?.enabled) {
    webTools.push(createWebFetchTool({ maxChars: config.web.maxChars, injectionScan: config.security?.injectionScan === "warn" }));
    if (config.web.search === "searxng" || config.web.search === "brave") {
      const key = config.web.apiKeyEnv ? i.env[config.web.apiKeyEnv] : undefined;
      webTools.push(
        createWebSearchTool({
          provider: config.web.search,
          ...(config.web.searchUrl ? { searchUrl: config.web.searchUrl } : {}),
          ...(key ? { apiKey: key } : {}),
          maxChars: config.web.maxChars,
          injectionScan: config.security?.injectionScan === "warn",
        }),
      );
    }
  }
  // Optional `apply_patch` tool when model matches `[edit] patch_models` (F2-13).
  const patchModels = config.edit?.patchModels ?? [];
  const patchTools: Tool[] = patchModels.includes(i.model) || patchModels.includes("*")
    ? [createApplyPatchTool({ cwd, fileState, diffPreviewLines, ...(diffPreviewLineChars !== undefined ? { diffPreviewLineChars } : {}) })]
    : [];
  const ownFileTools = (worktree?: ChildFolders): Tool[] =>
    childOwnTools({ base: toolOptions, patch: patchTools.length > 0, overrides: overridesFor }, worktree);
  return { fileState, base, webTools, patchTools, ownFileTools };
}

export interface SessionToolsetInputs {
  config: Config;
  home: string;
  cwd: string;
  sessionId: string;
  platform?: string | undefined;
  trust: FolderTrust;
  redactor?: SecretRedactor | undefined;
  tools: SessionBaseTools;
  /** `subagent_status`, when children may run in the background. */
  statusTools: Tool[];
  subagentTool?: Tool | undefined;
  memoryTools: Tool[];
  /** The configured MCP servers and the client's. */
  mcpSets: readonly (McpTools | undefined)[];
  outputsDir: string;
  takenNames: string[];
  askUser?: SessionOptions["askUser"];
  extraTools?: Tool[] | undefined;
  onWarning: (message: string) => void;
}

export function buildSessionToolset(i: SessionToolsetInputs): { mcp: McpTools; builder: ToolsetBuilder } {
  const { config, home, cwd, onWarning } = i;
  // Off by default (G2): `[sessions] history_tool = true`.
  const historyTools = config.sessions?.historyTool === true
    ? [createHistoryTool({ home, cwd, currentSessionId: i.sessionId, ...(i.redactor ? { redactor: i.redactor } : {}), injectionScan: config.security?.injectionScan === "warn" })]
    : [];
  // Both sets of servers connected at once, so they are combined (and a name clash settled) now.
  const mcp = mergeSessionMcp(i.mcpSets, { config, outputsDir: i.outputsDir, takenNames: i.takenNames, onWarning });
  const builder = createToolsetBuilder({
    config, home, cwd, platform: i.platform, projectTrusted: i.trust.trusted, base: i.tools.base,
    memoryTools: i.memoryTools,
    extraTools: [
      ...i.tools.webTools,
      ...i.tools.patchTools,
      ...i.statusTools,
      ...historyTools,
      ...mcp.tools,
      ...(i.askUser ? [createAskUserTool(i.askUser)] : []),
      ...(i.extraTools ?? []),
    ],
    subagentTool: i.subagentTool, subagentToolName: SUBAGENT_TOOL, onWarning,
  });
  return { mcp, builder };
}
