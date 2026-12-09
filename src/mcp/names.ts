// Names of MCP tools as the model sees them: `mcp__<server>__<tool>`, limited to `[a-zA-Z0-9_-]{1,64}`
// (what the model APIs accept), with collisions made unique.

export const MCP_NAME_PREFIX = "mcp__";
export const MAX_TOOL_NAME = 64;

/** Replaces every character outside `[a-zA-Z0-9_-]` with `_`. */
export function sanitizePart(part: string): string {
  return part.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function shortHash(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return h.toString(36).padStart(4, "0").slice(-4);
}

/**
 * `mcp__<server>__<tool>`, sanitised and at most 64 characters. A name that is too long is cut and
 * ends in a short hash of the full name; a name already in `taken` gets `_2`, `_3`, ... The chosen
 * name is added to `taken`.
 */
export function mcpToolName(server: string, tool: string, taken: Set<string>): string {
  const full = `${MCP_NAME_PREFIX}${sanitizePart(server)}__${sanitizePart(tool)}`;
  let base = full;
  if (base.length > MAX_TOOL_NAME) {
    base = `${full.slice(0, MAX_TOOL_NAME - 5)}_${shortHash(`${server}\u0000${tool}`)}`;
  }
  let name = base;
  for (let n = 2; taken.has(name); n++) {
    const suffix = `_${n}`;
    name = `${base.slice(0, MAX_TOOL_NAME - suffix.length)}${suffix}`;
  }
  taken.add(name);
  return name;
}
