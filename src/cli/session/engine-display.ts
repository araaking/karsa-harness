// How Claude's own tools are shown: the one-line summary, the action and resource of a call. Used for
// the chat's tool lines, permission questions and the ACP client's titles and file locations.

import type { Tool, ToolDescription } from "../../core";
import { isRecord } from "../../shared/is-record";

const MAX_SUMMARY = 200;

/** Claude tool -> [action, argument that names what it works on]. */
const SHAPES: Readonly<Record<string, readonly [string, string]>> = {
  Bash: ["bash", "command"],
  PowerShell: ["bash", "command"],
  Monitor: ["bash", "command"],
  Read: ["read", "file_path"],
  Write: ["write", "file_path"],
  Edit: ["edit", "file_path"],
  MultiEdit: ["edit", "file_path"],
  NotebookEdit: ["edit", "notebook_path"],
  Glob: ["glob", "pattern"],
  Grep: ["grep", "pattern"],
  LS: ["ls", "path"],
  WebFetch: ["web", "url"],
  WebSearch: ["web", "query"],
  Task: ["subagent", "description"],
  Agent: ["subagent", "description"],
};

const READ_ONLY: ReadonlySet<string> = new Set(["Read", "Glob", "Grep", "LS"]);

const oneLine = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SUMMARY ? `${flat.slice(0, MAX_SUMMARY - 3)}...` : flat;
};

export function describeClaudeTool(name: string, input: unknown): ToolDescription {
  const args = isRecord(input) ? input : {};
  const shape = Object.hasOwn(SHAPES, name) ? SHAPES[name]! : undefined;
  const value = shape ? args[shape[1]] : undefined;
  const resource = typeof value === "string" ? value : "";
  const summary = resource !== "" ? oneLine(resource) : Object.keys(args).length > 0 ? oneLine(JSON.stringify(args)) : name;
  return { action: shape?.[0] ?? name, resource, summary };
}

/** Stand-ins that only describe Claude's tools (they are never run by Karsa). */
export function claudeDisplayTools(): Tool[] {
  return Object.keys(SHAPES).map((name) => ({
    name,
    description: name,
    parameters: { type: "object" },
    readOnly: READ_ONLY.has(name),
    describe: (input) => describeClaudeTool(name, input),
    execute: () => Promise.reject(new Error(`${name} is run by Claude`)),
  }));
}
