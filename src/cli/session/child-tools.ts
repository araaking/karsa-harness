// Sub-agent tool isolation (F1-10 / E4.5): always strips delegation, user-prompt, skill-mutating,
// and memory-writing tools, plus configured `[subagent] deny_tools`. `explore` restricts strictly
// to read-only, non-irreversible tools (no bash/write/edit). Also builds the tools a child has of its own.

import { createFileStateStore, type FileStateStore, type Tool } from "../../core";
import { createApplyPatchTool, createTools, type CreateToolsOptions } from "../../tools";

const ALWAYS_DENIED: ReadonlySet<string> = new Set([
  "subagent",
  "subagent_status",
  "ask_user",
  "skill_manage",
  "job",
]);

function isMemoryWriteTool(tool: Tool): boolean {
  const lower = tool.name.toLowerCase();
  const isMemory = lower.includes("memory__") || lower.startsWith("mem_");
  if (
    !isMemory &&
    !/(?:^|_)(?:remember|forget|retract|supersede|confirm|consolidate|consolidate_done|memory_write|save_memory|delete_memory|update_memory)$/.test(
      lower,
    )
  ) {
    return false;
  }
  return tool.readOnly !== true;
}

export type ChildKind = "general" | "explore";

export function childToolset(
  all: readonly Tool[],
  kind: ChildKind = "general",
  extraDeny: readonly string[] = [],
  memoryToolNames?: ReadonlySet<string>,
): Tool[] {
  const denied = new Set<string>([...ALWAYS_DENIED, ...extraDeny]);
  return all.filter((tool) => {
    if (denied.has(tool.name)) return false;
    if (memoryToolNames?.has(tool.name) && tool.readOnly !== true) return false;
    if (isMemoryWriteTool(tool)) return false;
    if (kind === "explore") {
      if (tool.name === "bash" || tool.name === "apply_patch") return false;
      return tool.readOnly === true && tool.irreversible !== true;
    }
    return true;
  });
}

export interface ChildToolsInputs {
  /** The session's own tool options; a child's tools are built from the same ones. */
  base: CreateToolsOptions;
  /** `apply_patch` is offered to this session's model. */
  patch: boolean;
  /** Client-side replacements (ACP) of the built-in tools, bound to one freshness view. */
  overrides: (fileState: FileStateStore) => ReadonlyMap<string, Tool>;
}

/** A child has no `job` tool, so its bash must not be able to start a background job. */
function foregroundOnly(tool: Tool): Tool {
  if (tool.name !== "bash") return tool;
  const parameters = tool.parameters as { properties?: Record<string, unknown> };
  const { background: _background, ...properties } = parameters.properties ?? {};
  return {
    ...tool,
    parameters: { ...parameters, properties },
    async execute(id, params, signal, onUpdate) {
      if ((params as { background?: unknown } | null)?.background === true) {
        const text = "Sub-agents cannot start background jobs; run the command in the foreground.";
        return { content: [{ type: "text", text }], isError: true };
      }
      return tool.execute(id, params, signal, onUpdate);
    },
  };
}

/** A child's git worktree: its root, and the folder in it that corresponds to the session's folder. */
export interface ChildFolders {
  path: string;
  cwd: string;
}

/**
 * The tools bound to a folder and to what one agent has read: file tools, bash, search and the todo
 * list, shared with nobody. With `worktree` they all work there instead of in the session's folder.
 */
export function childOwnTools(inputs: ChildToolsInputs, worktree?: ChildFolders): Tool[] {
  const { base } = inputs;
  const cwd = worktree?.cwd ?? base.cwd;
  const fileState = createFileStateStore();
  const { jobManager: _jobs, promoteOnTimeout: _promote, sandbox, ...bash } = base.bash ?? {};
  const confined =
    worktree !== undefined && sandbox && "kind" in sandbox
      ? {
          kind: sandbox.kind,
          policy: {
            ...sandbox.policy,
            // The whole worktree, not only the folder the child starts in: `..` of it is the same checkout.
            writable: [worktree.path, ...sandbox.policy.writable.filter((dir) => dir !== base.cwd)],
            // The worktree lives in Karsa's home, which the sandbox hides.
            reopen: [worktree.path],
          },
        }
      : sandbox;
  const { resumeMessages: _resumed, ...options } = base;
  const tools = createTools({ ...options, cwd, fileState, bash: { ...bash, ...(confined ? { sandbox: confined } : {}) } });
  if (inputs.patch) {
    const { diffPreviewLines: lines, diffPreviewLineChars: chars } = base;
    tools.push(createApplyPatchTool({ cwd, fileState, ...(lines !== undefined ? { diffPreviewLines: lines } : {}), ...(chars !== undefined ? { diffPreviewLineChars: chars } : {}) }));
  }
  // A delegated tool acts on the client's copy of the session folder, never on a worktree.
  const delegated = worktree === undefined ? inputs.overrides(fileState) : new Map<string, Tool>();
  return tools.map((t) => foregroundOnly(delegated.get(t.name) ?? t));
}
