// Turns the content blocks of a `session/prompt` into the one text prompt the agent takes.
// Baseline blocks (`text`, `resource_link`) are always accepted; embedded text resources are
// advertised (`embeddedContext`); image, audio and binary resources are not, and are refused.

import { invalidParams } from "./jsonrpc";

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function blockToText(block: unknown, i: number): string {
  if (!isObject(block) || typeof block.type !== "string") {
    throw invalidParams(`prompt[${i}] must be a content block with a type.`);
  }
  switch (block.type) {
    case "text":
      if (typeof block.text !== "string") throw invalidParams(`prompt[${i}].text must be a string.`);
      return block.text;
    case "resource_link": {
      if (typeof block.name !== "string" || typeof block.uri !== "string") {
        throw invalidParams(`prompt[${i}] (resource_link) needs a string name and uri.`);
      }
      return `[resource_link] ${block.name} ${block.uri}`;
    }
    case "resource": {
      const r = block.resource;
      if (!isObject(r) || typeof r.uri !== "string") throw invalidParams(`prompt[${i}].resource needs a uri.`);
      if (typeof r.text !== "string") {
        throw invalidParams(`prompt[${i}]: binary resources are not supported (only embedded text resources).`);
      }
      // A body that contains the closing tag must not end the block early.
      const body = r.text.replace(/<\/resource>/g, "<\\/resource>");
      return `<resource uri="${escapeAttribute(r.uri)}">\n${body}\n</resource>`;
    }
    case "image":
    case "audio":
      throw invalidParams(`prompt[${i}]: ${block.type} content is not supported (this agent does not advertise it).`);
    default:
      throw invalidParams(`prompt[${i}]: unknown content block type "${block.type}".`);
  }
}

/** The blocks joined with a newline. An empty prompt is an error. */
export function promptToText(prompt: unknown): string {
  if (!Array.isArray(prompt)) throw invalidParams("prompt must be an array of content blocks.");
  const text = prompt.map(blockToText).join("\n");
  if (text.trim() === "") throw invalidParams("The prompt is empty.");
  return text;
}
