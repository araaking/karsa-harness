// Turns the content blocks of a `session/prompt` into agent content parts: text stays text,
// embedded text resources become tagged text, images become image parts (base64). Audio and
// binary resources are refused.

import type { Content } from "../core";
import { invalidParams } from "./jsonrpc";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function blockToPart(block: unknown, i: number): Content {
  if (!isObject(block) || typeof block.type !== "string") {
    throw invalidParams(`prompt[${i}] must be a content block with a type.`);
  }
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") throw invalidParams(`prompt[${i}].text must be a string.`);
      return { type: "text", text: block.text };
    case "resource_link": {
      if (typeof block.name !== "string" || typeof block.uri !== "string") {
        throw invalidParams(`prompt[${i}] (resource_link) needs a string name and uri.`);
      }
      return { type: "text", text: `[resource_link] ${block.name} ${block.uri}` };
    }
    case "resource": {
      const r = block.resource;
      if (!isObject(r) || typeof r.uri !== "string") throw invalidParams(`prompt[${i}].resource needs a uri.`);
      if (typeof r.text !== "string") {
        throw invalidParams(`prompt[${i}]: binary resources are not supported (only embedded text resources).`);
      }
      // A body that contains the closing tag must not end the block early.
      const body = r.text.replace(/<\/resource>/g, "<\\/resource>");
      return { type: "text", text: `<resource uri="${escapeAttribute(r.uri)}">\n${body}\n</resource>` };
    }
    case "image": {
      if (typeof block.data !== "string" || block.data === "" || typeof block.mimeType !== "string" || block.mimeType === "") {
        throw invalidParams(`prompt[${i}] (image) needs base64 data and a mimeType.`);
      }
      return { type: "image", data: block.data, mediaType: block.mimeType };
    }
    case "audio":
      throw invalidParams(`prompt[${i}]: audio content is not supported (this agent does not advertise it).`);
    default:
      throw invalidParams(`prompt[${i}]: unknown content block type "${block.type}".`);
  }
}

/**
 * The prompt blocks as agent content parts. An empty prompt (no text and no image) is an error.
 */
export function promptToParts(prompt: unknown): Content[] {
  if (!Array.isArray(prompt)) throw invalidParams("prompt must be an array of content blocks.");
  const parts = prompt.map((b, i) => blockToPart(b, i));
  const hasText = parts.some((p) => p.type === "text" && p.text.trim() !== "");
  const hasImage = parts.some((p) => p.type === "image");
  if (!hasText && !hasImage) throw invalidParams("The prompt is empty.");
  return parts;
}

/**
 * The blocks joined as plain text (images become a marker). Kept for callers that only have a
 * text prompt; the server prefers `promptToParts` so images reach the model.
 */
export function promptToText(prompt: unknown): string {
  const parts = promptToParts(prompt);
  return parts.map((p) => (p.type === "text" ? p.text : p.type === "image" ? "[image]" : "")).join("\n");
}
