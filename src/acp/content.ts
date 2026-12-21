// Turns the content blocks of a `session/prompt` into agent content parts: text stays text,
// embedded text resources become tagged text, images become image parts (base64). Audio and
// binary resources are refused.

import { MAX_IMAGE_BYTES_ANTHROPIC, sniffImage, type Content } from "../core";
import { invalidParams } from "./jsonrpc";

export interface PromptContentOptions {
  /**
   * Largest accepted image, decoded. The ACP layer does not know the provider, so the default is the
   * strictest provider limit (Anthropic, 5 MB); the wiring layer can pass a larger one.
   */
  maxImageBytes?: number;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function blockToPart(block: unknown, i: number, opts: PromptContentOptions): Content {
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
      // The media type is what the bytes say, not what the client claims; svg, heic, non-base64 and
      // oversized data are refused before the session ever sees them.
      const checked = sniffImage(block.data, opts.maxImageBytes ?? MAX_IMAGE_BYTES_ANTHROPIC);
      if ("error" in checked) throw invalidParams(`prompt[${i}] (image, ${block.mimeType}): ${checked.error}.`);
      return { type: "image", data: block.data, mediaType: checked.mediaType };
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
export function promptToParts(prompt: unknown, opts: PromptContentOptions = {}): Content[] {
  if (!Array.isArray(prompt)) throw invalidParams("prompt must be an array of content blocks.");
  const parts = prompt.map((b, i) => blockToPart(b, i, opts));
  const hasText = parts.some((p) => p.type === "text" && p.text.trim() !== "");
  const hasImage = parts.some((p) => p.type === "image");
  if (!hasText && !hasImage) throw invalidParams("The prompt is empty.");
  return parts;
}

/**
 * The blocks joined as plain text (images become a marker). Kept for callers that only have a
 * text prompt; the server prefers `promptToParts` so images reach the model.
 */
export function promptToText(prompt: unknown, opts: PromptContentOptions = {}): string {
  return partsToText(promptToParts(prompt, opts));
}

/** Already converted parts as plain text (images become a marker). */
export function partsToText(parts: readonly Content[]): string {
  return parts.map((p) => (p.type === "text" ? p.text : p.type === "image" ? "[image]" : "")).join("\n");
}
