// What a tool call looks like to an ACP client: its kind, a human title, and the files it touches.

import { isAbsolute, resolve } from "node:path";
import type { Tool, ToolDescription } from "../core";

export type ToolKind = "read" | "edit" | "delete" | "move" | "search" | "execute" | "think" | "fetch" | "switch_mode" | "other";

/** Prefix of tools that came from an MCP server (see src/mcp). */
export const MCP_TOOL_PREFIX = "mcp__";

/**
 * Kind of a tool. Karsa's own tools are mapped by name; a client's MCP tools are always `other`;
 * any other tool that only reads (`Tool.readOnly`, for example memory recall) is a `search`.
 */
export function toolKind(name: string, readOnly: boolean): ToolKind {
  switch (name) {
    case "read":
    case "skill_view":
      return "read";
    case "write":
    case "edit":
    case "skill_manage":
      return "edit";
    case "bash":
      return "execute";
    case "grep":
    case "glob":
    case "ls":
      return "search";
    case "todo":
      return "think";
    default:
      break;
  }
  if (name.startsWith(MCP_TOOL_PREFIX)) return "other";
  return readOnly ? "search" : "other";
}

/** The tool's own summary of a call, or `undefined` when it has none or it throws. */
export function describeCall(tools: readonly Tool[], name: string, args: unknown): ToolDescription | undefined {
  const tool = tools.find((t) => t.name === name);
  if (!tool?.describe) return undefined;
  try {
    return tool.describe(args);
  } catch {
    return undefined;
  }
}

export function isReadOnlyTool(tools: readonly Tool[], name: string): boolean {
  return tools.find((t) => t.name === name)?.readOnly === true;
}

/** Title of a call: the tool's one-line summary, else the tool name. */
export function callTitle(name: string, description: ToolDescription | undefined): string {
  const summary = description?.summary;
  return summary !== undefined && summary.trim() !== "" ? summary : name;
}

/** Files a call works on (path tools only), as absolute paths, for clients that follow the agent. */
export function callLocations(description: ToolDescription | undefined, cwd: string): { path: string }[] | undefined {
  if (!description) return undefined;
  const { action, resource } = description;
  if ((action === "read" || action === "write" || action === "edit") && resource !== "") {
    return [{ path: isAbsolute(resource) ? resource : resolve(cwd, resource) }];
  }
  return undefined;
}
