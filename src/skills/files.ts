// Safe access to the files inside one skill folder.

import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { errnoCode } from "../shared/errors";
import { SKILL_FILE } from "./discover";

/** A supporting file shown by `skill_view`: at most this many bytes and lines. */
export const MAX_VIEW_BYTES = 50 * 1024;
export const MAX_VIEW_LINES = 2000;
/** SKILL.md itself may be longer than a supporting file. */
export const MAX_SKILL_VIEW_BYTES = 100 * 1024;
/** How many other files `skill_view` lists. */
export const MAX_LISTED_FILES = 200;
const MAX_LIST_DEPTH = 5;

export type Resolved = { ok: true; abs: string; rel: string } | { ok: false; error: string };

function inside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The nearest ancestor of `p` (or `p` itself) that exists, resolved through links. */
async function realExisting(p: string): Promise<string | undefined> {
  let current = p;
  for (;;) {
    try {
      return await realpath(current);
    } catch (e) {
      const code = errnoCode(e);
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      current = parent;
    }
  }
}

/**
 * Resolves a path given by the model against a skill folder. Relative only; no `..`, no empty or
 * `.` segments, no drive or stream marker (`:`), no NUL; and after following links the result must
 * still be inside the folder (so a link that leaves it is refused).
 */
export async function resolveInSkill(skillDir: string, filePath: string): Promise<Resolved> {
  const raw = filePath.replace(/\\/g, "/");
  if (raw.trim() === "") return { ok: false, error: "file_path must not be empty." };
  if (raw.includes("\0") || raw.includes(":")) return { ok: false, error: `file_path "${filePath}" is not allowed.` };
  if (raw.startsWith("/") || isAbsolute(raw)) {
    return { ok: false, error: "file_path must be relative to the skill folder, not absolute." };
  }
  const segments = raw.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return { ok: false, error: `file_path "${filePath}" must not contain "..", "." or empty parts.` };
  }
  const abs = join(skillDir, ...segments);
  const root = await realExisting(skillDir);
  const real = await realExisting(abs);
  if (root === undefined || real === undefined || !inside(root, real)) {
    return { ok: false, error: `file_path "${filePath}" is outside the skill folder.` };
  }
  return { ok: true, abs, rel: segments.join("/") };
}

/** True when `abs` is a symbolic link (never follow one when writing). */
export async function isSymlink(abs: string): Promise<boolean> {
  try {
    return (await lstat(abs)).isSymbolicLink();
  } catch {
    return false;
  }
}

export async function isFile(abs: string): Promise<boolean> {
  try {
    return (await stat(abs)).isFile();
  } catch {
    return false;
  }
}

/** Reads at most `maxBytes` bytes from the start of a file. */
export async function readHead(abs: string, maxBytes: number): Promise<{ buf: Buffer; size: number }> {
  const size = (await stat(abs)).size;
  const fh = await open(abs, "r");
  try {
    const want = Math.min(size, maxBytes);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const r = await fh.read(buf, got, want - got, got);
      if (r.bytesRead === 0) break;
      got += r.bytesRead;
    }
    return { buf: buf.subarray(0, got), size };
  } finally {
    await fh.close();
  }
}

function sliceBytesStart(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

export interface Capped {
  text: string;
  truncated: boolean;
}

/**
 * The start of `text`, at most `maxLines` lines and `maxBytes` bytes, with a marker saying how much
 * is shown when something was cut. `knownBytes` is the real file size when `text` is only its head.
 */
export function capText(text: string, maxBytes: number, maxLines: number, knownBytes?: number): Capped {
  const lines = text.split("\n");
  const out: string[] = [];
  let bytes = 0;
  let cut = knownBytes !== undefined && knownBytes > Buffer.byteLength(text, "utf8");
  for (let i = 0; i < lines.length; i++) {
    const cost = Buffer.byteLength(lines[i]!, "utf8") + 1;
    if (out.length >= maxLines || bytes + cost > maxBytes) {
      if (out.length === 0) out.push(sliceBytesStart(lines[i]!, maxBytes));
      cut = true;
      break;
    }
    out.push(lines[i]!);
    bytes += cost;
  }
  if (!cut) return { text, truncated: false };
  const shown = out.length;
  // With only the head of a large file the real line count is unknown, hence the "+".
  const total = knownBytes !== undefined && knownBytes > Buffer.byteLength(text, "utf8") ? `${lines.length}+` : String(lines.length);
  const marker = `\n[truncated: showing the first ${shown} of ${total} lines; limit ${Math.round(maxBytes / 1024)} KB / ${maxLines} lines]`;
  return { text: out.join("\n") + marker, truncated: true };
}

/** Relative (forward-slash) paths of the files in a skill folder other than SKILL.md, sorted, capped. */
export async function listSkillFiles(skillDir: string): Promise<{ files: string[]; more: number }> {
  const all: string[] = [];
  async function walk(dir: string, prefix: string, depth: number): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const rel = prefix === "" ? e.name : `${prefix}/${e.name}`;
      if (e.isDirectory()) {
        if (depth < MAX_LIST_DEPTH) await walk(join(dir, e.name), rel, depth + 1);
      } else if (e.isFile() || e.isSymbolicLink()) {
        if (rel !== SKILL_FILE) all.push(rel);
      }
    }
  }
  await walk(skillDir, "", 0);
  all.sort();
  return { files: all.slice(0, MAX_LISTED_FILES), more: Math.max(0, all.length - MAX_LISTED_FILES) };
}
