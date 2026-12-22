// Lines that mean "send this image": recognising a path, reading the file, sending it.

import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isSecretPath, realExistingSync, sniffImageBytes, type Content } from "../../../core";
import { isProtectedTarget, resolveConfigRules } from "../../../permissions";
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

/**
 * `image:` at the start of the line (a space may follow it there) or after a space, then a quoted path
 * or one word (with `\ ` spaces).
 */
const IMAGE_TOKEN = /(?:^image:\s*|(?<!\S)image:)(?:"([^"\n]+)"|'([^'\n]+)'|((?:\\ |\S)+))/gi;

/** One image named in a line: what `text.slice(start, end)` stands for. */
interface ImageRef {
  path: string;
  start: number;
  end: number;
  /** Written as `image:<path>`. */
  prefixed: boolean;
  /** When there is no such file the words stay text instead of failing the message. */
  optional: boolean;
}

/**
 * Every image a line names, in order: each `image:<path>` wherever it is, plus a pasted or dragged
 * path at the very start (see `parseImageLine`).
 */
function findImages(line: string): { text: string; images: ImageRef[] } {
  const text = line.trim();
  const images: ImageRef[] = [];
  const dragged = text.toLowerCase().startsWith("image:") ? undefined : parseImageLine(text);
  let from = 0;
  if (dragged) {
    from = splitLeadingPath(text)!.rawPath.length;
    images.push({ path: dragged.path, start: 0, end: from, prefixed: false, optional: dragged.caption !== undefined });
  }
  for (const m of text.matchAll(IMAGE_TOKEN)) {
    if (m.index < from) continue;
    const quoted = m[1] ?? m[2];
    // Punctuation typed right after a path is not part of it.
    const raw = quoted ?? m[3]!.replace(/[.,;:!?)\]]+$/, "");
    const path = normalizeImagePath(raw);
    if (!IMAGE_MEDIA[extname(path).toLowerCase()]) continue;
    const end = m.index + m[0].length - (quoted !== undefined ? 0 : m[3]!.length - raw.length);
    // A later one may be part of pasted text, so a missing file does not block the message.
    images.push({ path, start: m.index, end, prefixed: true, optional: m.index > 0 });
  }
  return { text, images };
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
  note(message: string): void;
}

/** A picture Karsa saved from the clipboard: it lies in Karsa's data folder, yet it is the user's own paste. */
function isClipboardPaste(home: string, real: string): boolean {
  const sessions = join(home, "sessions");
  const rel = relative(realExistingSync(sessions) ?? sessions, real);
  const parts = rel.split(sep);
  return !isAbsolute(rel) && parts.length === 4 && parts[0] !== ".." && parts[2] === "outputs" && parts[3]!.startsWith("paste-");
}

/**
 * Why a file may not be attached, or `undefined`. A pasted line can name any file, so what the
 * permission layer guards never goes out: secret-looking files, `.git`, Karsa's data folder and
 * whatever a read rule denies. Links are followed.
 */
function refusal({ cwd, loaded, deps }: ImageTarget, file: string): string | undefined {
  const platform = (deps.platform ?? process.platform) as NodeJS.Platform;
  const real = realExistingSync(file);
  if (real === undefined || isSecretPath(file) || isSecretPath(real)) return "it looks like a secret file, which is never attached";
  if (resolveConfigRules(loaded.config.permissions.rules, "read", file, { cwd, platform })?.effect === "deny") {
    return "reading it is denied by a permission rule";
  }
  if (!isClipboardPaste(loaded.home, real) && isProtectedTarget(file, cwd, platform)) {
    return "it is in a protected folder (.git or Karsa's data folder), which is never attached";
  }
  return undefined;
}

/**
 * Sends `line` as a message with images when it names any, keeping the order of text and images.
 * False when the line is ordinary text that should go to the model as it is.
 */
export async function sendImageLine(line: string, target: ImageTarget): Promise<boolean> {
  const { deps, loaded, cwd } = target;
  const { text, images } = findImages(line);
  const found: (ImageRef & { filePath: string })[] = [];
  for (const image of images) {
    const expanded = image.path.startsWith("~/") && deps.homedir ? join(deps.homedir, image.path.slice(2)) : image.path;
    const filePath = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
    // E.g. quoting a remote path: the message goes to the model as plain text instead.
    if (image.optional && !(await pathExists(filePath))) {
      if (image.prefixed) target.note(stripTerminalControls(`No image file at ${image.path}; it was sent as text.`));
      continue;
    }
    found.push({ ...image, filePath });
  }
  if (found.length === 0) return false;

  const maxBytes = imageByteLimitForConfig(loaded.config);
  const content: Content[] = [];
  let from = 0;
  let worded = false;
  const addText = (to?: number): void => {
    const part = text.slice(from, to).trim();
    if (part === "") return;
    worded = true;
    content.push({ type: "text", text: part });
  };
  let path = "";
  const attached: string[] = [];
  try {
    for (const image of found) {
      path = image.path;
      const why = refusal(target, image.filePath);
      if (why !== undefined) throw new Error(why);
      const info = await stat(image.filePath);
      if (!info.isFile()) throw new Error("not a file");
      if (info.size > maxBytes) {
        throw new Error(`the file is ${(info.size / (1024 * 1024)).toFixed(1)} MB; images are limited to ${maxBytes / (1024 * 1024)} MB`);
      }
      const data = await readFile(image.filePath);
      const checked = sniffImageBytes(data, maxBytes);
      if ("error" in checked) throw new Error(checked.error);
      addText(image.start);
      content.push({ type: "image", data: data.toString("base64"), mediaType: checked.mediaType });
      from = image.end;
      attached.push(`Attaching image: ${realExistingSync(image.filePath)} (${Math.ceil(data.length / 1024)} KB)`);
    }
    addText();
    if (!worded) content.push({ type: "text", text: found.length === 1 ? "What is in this image?" : "What is in these images?" });
    // Said before anything leaves the machine: the line may be pasted text the user has not read through.
    for (const file of attached) target.note(stripTerminalControls(file));
    await target.send(content);
  } catch (e) {
    if (e instanceof CliError) throw e;
    target.fail(stripTerminalControls(`Could not send the image ${path}: ${errorMessage(e)}`));
  }
  return true;
}
