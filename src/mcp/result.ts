// MCP tool results -> `ToolResult`. Text stays text, images become real image content parts,
// and anything else is summarised as text (audio and binary resources are never inlined).

import { MAX_IMAGE_BYTES_ANTHROPIC, sniffImage, type Content, type ToolResult } from "../core";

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
    case "audio":
      return `[audio: ${typeof part.mimeType === "string" ? part.mimeType : "unknown type"}, ${size(part.data)} not shown]`;
    case "image":
      // Reached only when the image fields were unusable (empty data/mimeType): summarise, never inline garbage.
      return `[image: ${typeof part.mimeType === "string" && part.mimeType !== "" ? part.mimeType : "unknown type"}, ${size(part.data)} not shown]`;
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

/**
 * The content a model sees for an MCP `callTool` response. `isError` is passed through. An image is
 * only sent on when its bytes are a supported format within `maxImageBytes`.
 */
export function mapCallResult(res: unknown, maxImageBytes: number = MAX_IMAGE_BYTES_ANTHROPIC): ToolResult {
  const r = isObject(res) ? res : {};
  const parts = Array.isArray(r.content) ? r.content : [];
  const content: Content[] = [];
  const pushText = (text: string): void => {
    if (text === "") return;
    const last = content[content.length - 1];
    if (last?.type === "text") last.text += (last.text === "" ? "" : "\n") + text;
    else content.push({ type: "text", text });
  };
  for (const part of parts) {
    if (
      isObject(part) && part.type === "image" &&
      typeof part.data === "string" && part.data !== "" &&
      typeof part.mimeType === "string" && part.mimeType !== ""
    ) {
      const checked = sniffImage(part.data, maxImageBytes);
      if ("error" in checked) pushText(`[image: ${part.mimeType}, ${size(part.data)} not shown: ${checked.error}]`);
      else content.push({ type: "image", data: part.data, mediaType: checked.mediaType });
    } else {
      pushText(partToText(part));
    }
  }
  // Whitespace-only text is no text: left in, it would hide the fallbacks below.
  for (let i = content.length - 1; i >= 0; i--) {
    const c = content[i]!;
    if (c.type === "text" && c.text.trim() === "") content.splice(i, 1);
  }
  if (content.length === 0 && r.structuredContent !== undefined) {
    try {
      const text = JSON.stringify(r.structuredContent);
      if (text !== undefined) pushText(text);
    } catch {
      // fall through to the placeholder
    }
  }
  if (content.length === 0) content.push({ type: "text", text: "(the tool returned no content)" });
  return { content, ...(r.isError === true ? { isError: true } : {}) };
}
