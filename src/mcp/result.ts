// MCP tool results -> `ToolResult`. Text content is kept as text; anything else is summarised as text.

import type { ToolResult } from "../core";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function size(data: unknown): string {
  return typeof data === "string" ? `${data.length} base64 characters` : "unknown size";
}

function partToText(part: unknown): string {
  if (!isObject(part)) return `[unsupported content]`;
  switch (part.type) {
    case "text":
      return typeof part.text === "string" ? part.text : "";
    case "image":
    case "audio":
      return `[${part.type}: ${typeof part.mimeType === "string" ? part.mimeType : "unknown type"}, ${size(part.data)} not shown]`;
    case "resource_link":
      return `[resource_link] ${String(part.name ?? "")} ${String(part.uri ?? "")}`.trimEnd();
    case "resource": {
      const r = part.resource;
      if (isObject(r) && typeof r.text === "string") return r.text;
      return `[resource ${isObject(r) ? String(r.uri ?? "") : ""}: binary content not shown]`.replace(" :", ":");
    }
    default:
      return `[unsupported content: ${String(part.type)}]`;
  }
}

/** The text a model sees for an MCP `callTool` response. `isError` is passed through. */
export function mapCallResult(res: unknown): ToolResult {
  const r = isObject(res) ? res : {};
  const parts = Array.isArray(r.content) ? r.content : [];
  let text = parts.map(partToText).join("\n");
  if (text === "" && r.structuredContent !== undefined) {
    try {
      text = JSON.stringify(r.structuredContent);
    } catch {
      text = "";
    }
  }
  if (text === "") text = "(the tool returned no content)";
  return { content: [{ type: "text", text }], ...(r.isError === true ? { isError: true } : {}) };
}
