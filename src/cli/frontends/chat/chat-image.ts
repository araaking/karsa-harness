// Lines that mean "send this image": recognising a path, reading the file, sending it.

import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sniffImageBytes, type Content } from "../../../core";
import { stripTerminalControls } from "../../../shared/terminal-text";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import { imageByteLimitForConfig } from "../../session/llm";
import type { LoadedConfig } from "../../session/session";

const IMAGE_MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function normalizeImagePath(raw: string): string {
  let p = raw.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      // Leave unchanged so the caller reports a clear file error.
    }
  }
  // Unescape shell-escaped spaces from terminal drag-and-drop (`/path/my\ shot.png`).
  p = p.replace(/\\ /g, " ");
  return p;
}

function splitLeadingPath(input: string): { rawPath: string; caption?: string } | undefined {
  if (input.startsWith('"') || input.startsWith("'")) {
    const q = input[0]!;
    const close = input.indexOf(q, 1);
    if (close <= 1) return undefined;
    const rawPath = input.slice(0, close + 1);
    const caption = input.slice(close + 1).trim();
    return { rawPath, ...(caption ? { caption } : {}) };
  }
  // Consume non-whitespace plus `\ ` escaped spaces (macOS/Linux drag-and-drop).
  const m = /^((?:\\ |\S)+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!m) return undefined;
  const rawPath = m[1]!;
  const caption = m[2]?.trim();
  return { rawPath, ...(caption ? { caption } : {}) };
}

function looksLikeExplicitPath(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.startsWith("~/") ||
    raw.startsWith("file://") ||
    raw.startsWith('"') ||
    raw.startsWith("'") ||
    /^[A-Za-z]:[\\/]/.test(raw)
  );
}

/**
 * A chat line that means "send this image":
 * - `image:<path> [caption…]`
 * - a bare single-token path ending in an image extension (`shot.png`, `C:\pics\a.jpg`)
 * - a pasted/dragged path (`/path/shot.png`, `~/shot.png`, `file:///...`, quoted, or `\ ` escaped)
 *   optionally followed by a caption.
 */
export function parseImageLine(line: string): { path: string; caption?: string } | undefined {
  const t = line.trim();
  if (t.toLowerCase().startsWith("image:")) {
    const rest = t.slice("image:".length).trim();
    if (rest === "") return undefined;
    const split = splitLeadingPath(rest);
    if (!split) return undefined;
    const path = normalizeImagePath(split.rawPath);
    if (!IMAGE_MEDIA[extname(path).toLowerCase()]) return undefined;
    return { path, ...(split.caption ? { caption: split.caption } : {}) };
  }
  const split = splitLeadingPath(t);
  if (!split) return undefined;
  const path = normalizeImagePath(split.rawPath);
  if (!IMAGE_MEDIA[extname(path).toLowerCase()]) return undefined;
  // Bare relative filenames without caption stay supported; unprefixed paths WITH caption require a path shape.
  if (split.caption && !looksLikeExplicitPath(split.rawPath)) return undefined;
  return { path, ...(split.caption ? { caption: split.caption } : {}) };
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

export interface ImageTarget {
  deps: CliDeps;
  loaded: LoadedConfig;
  /** Folder relative paths start from. */
  cwd: string;
  send(content: Content[]): Promise<void>;
  fail(message: string): void;
}

/**
 * Sends `line` as an image message when it names one. False when the line is ordinary text that
 * should go to the model as it is.
 */
export async function sendImageLine(line: string, target: ImageTarget): Promise<boolean> {
  const image = parseImageLine(line);
  if (image === undefined) return false;
  const { deps, loaded, cwd } = target;
  const explicitPrefix = line.trimStart().toLowerCase().startsWith("image:");
  const maxBytes = imageByteLimitForConfig(loaded.config);
  const expanded = image.path.startsWith("~/") && deps.homedir ? join(deps.homedir, image.path.slice(2)) : image.path;
  const filePath = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
  const exists = await pathExists(filePath);
  // If an unprefixed pasted path+caption doesn't exist on disk (e.g. quoting a remote path),
  // let the message go to the model as plain text instead of blocking the prompt.
  if (!exists && !explicitPrefix && image.caption !== undefined) return false;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > maxBytes) {
      throw new Error(`the file is ${(info.size / (1024 * 1024)).toFixed(1)} MB; images are limited to ${maxBytes / (1024 * 1024)} MB`);
    }
    const data = await readFile(filePath);
    const checked = sniffImageBytes(data, maxBytes);
    if ("error" in checked) throw new Error(checked.error);
    await target.send([
      { type: "image", data: data.toString("base64"), mediaType: checked.mediaType },
      { type: "text", text: image.caption ?? "What is in this image?" },
    ]);
  } catch (e) {
    if (e instanceof CliError) throw e;
    target.fail(stripTerminalControls(`Could not send the image ${image.path}: ${errorMessage(e)}`));
  }
  return true;
}
