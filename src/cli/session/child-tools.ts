// Sub-agent tool isolation (F1-10 / E4.5): always strips delegation, user-prompt, skill-mutating,
// and memory-writing tools, plus configured `[subagent] deny_tools`. `explore` restricts strictly
// to read-only, non-irreversible tools (no bash/write/edit).

import type { Tool } from "../../core";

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
