// Stored sessions for the ACP front-end: finding one by id, and `session/list`.
// Layout on disk: `<home>/sessions/<encoded-cwd>/<timestamp>_<id>/session.jsonl`.

import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { parseSessionFolder, pickSessionFolder, sessionLogPath, sessionsRoot } from "../config";
import type { ConversationItem } from "../core";
import { atomicWriteFile, conversationItems } from "../core";
import { readStoredSession } from "./session-store";

/** How much of a log is read to find its header and first user message. */
const HEAD_BYTES = 128 * 1024;
export const TITLE_MAX = 80;

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

/**
 * The folder of one stored session of `cwd`, by exact id; `undefined` when there is none. (`last` is
 * not an id here: an ACP client names a session it was given.)
 */
export async function findSessionFolder(home: string, cwd: string, sessionId: string): Promise<string | undefined> {
  if (sessionId === "last") return undefined;
  const root = sessionsRoot(home, cwd);
  const pick = pickSessionFolder(await names(root), sessionId);
  return pick.ok ? join(root, pick.name) : undefined;
}

/**
 * The folder of one stored session in ANY project, by exact id; `undefined` when there is none.
 * An id matching sessions in MORE THAN ONE project is ambiguous and throws: callers that DELETE
 * by this result must never silently pick the first hit and erase another project's log.
 */
export async function findStoredSessionDirAnywhere(home: string, sessionId: string): Promise<string | undefined> {
  if (sessionId === "last") return undefined;
  const base = join(home, "sessions");
  const hits: string[] = [];
  for (const rootName of await names(base)) {
    const root = join(base, rootName);
    const pick = pickSessionFolder(await names(root), sessionId);
    if (pick.ok) hits.push(join(root, pick.name));
  }
  if (hits.length > 1) {
    throw new Error(
      `The session id "${sessionId}" matches sessions in more than one project:\n${hits.map((h) => `  ${h}`).join("\n")}\nRefusing to guess.`,
    );
  }
  return hits[0];
}

/** The conversation of a stored session as a person would see it; `undefined` when there is no such session. */
export async function readStoredConversation(home: string, cwd: string, sessionId: string): Promise<ConversationItem[] | undefined> {
  const dir = await findSessionFolder(home, cwd, sessionId);
  if (!dir) return undefined;
  const stored = await readStoredSession(dir, sessionLogPath(dir));
  return conversationItems(stored.entries);
}

/** Sidecar storing a client-chosen (or generated) session title without modifying session.jsonl. */
export function sessionTitlePath(dir: string): string {
  return join(dir, "title.txt");
}

export async function saveStoredTitle(dir: string, title: string): Promise<void> {
  const flat = title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
  await atomicWriteFile(sessionTitlePath(dir), flat, { mode: 0o600 });
}

export async function readStoredTitle(dir: string): Promise<string | undefined> {
  try {
    const text = (await readFile(sessionTitlePath(dir), "utf8")).trim();
    return text === "" ? undefined : text;
  } catch {
    return undefined;
  }
}

/** One line, cut to `TITLE_MAX` characters. */
export function makeTitle(text: string): string | undefined {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return undefined;
  return flat.length > TITLE_MAX ? `${flat.slice(0, TITLE_MAX - 3)}...` : flat;
}

/** The session's cwd (from the header) and title (the first user text) in the first lines of a log. */
export function summarizeLogHead(text: string): {
  cwd?: string;
  title?: string;
  parentId?: string;
  branchFromSeq?: number;
} {
  const out: { cwd?: string; title?: string; parentId?: string; branchFromSeq?: number } = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue; // a cut-off last line of the chunk
    }
    if (typeof value !== "object" || value === null) continue;
    const v = value as Record<string, unknown>;
    if (v.type === "session" && typeof v.cwd === "string") {
      out.cwd = v.cwd;
      if (typeof v.parentId === "string" && v.parentId !== "") out.parentId = v.parentId;
      if (typeof v.branchFromSeq === "number" && Number.isFinite(v.branchFromSeq)) out.branchFromSeq = v.branchFromSeq;
    }
    else if (v.type === "user/message" && out.title === undefined) {
      const data = v.data as { text?: unknown } | undefined;
      if (typeof data?.text === "string") {
        const title = makeTitle(data.text);
        if (title !== undefined) out.title = title;
      }
    }
    if (out.title !== undefined && out.cwd !== undefined) break;
  }
  return out;
}

async function readHead(path: string): Promise<string> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

interface Found {
  dir: string;
  name: string;
  id: string;
  mtimeMs: number;
}

async function collect(root: string): Promise<Found[]> {
  const out: Found[] = [];
  for (const name of await names(root)) {
    const parsed = parseSessionFolder(name);
    if (!parsed) continue;
    const dir = join(root, name);
    try {
      const info = await stat(sessionLogPath(dir));
      out.push({ dir, name, id: parsed.id, mtimeMs: info.mtimeMs });
    } catch {
      // a folder without a log is not a session
    }
  }
  return out;
}

/** One list line: id, time, folder, title, and branch origin when there is one. */
export function formatListedSession(s: ListedSession): string {
  const branch =
    s.parentId !== undefined
      ? `  [branch of ${s.parentId}${s.branchFromSeq !== undefined ? ` @${s.branchFromSeq}` : ""}]`
      : "";
  return `${s.sessionId}  ${s.updatedAt}  ${s.cwd}${s.title ? `  ${s.title}` : ""}${branch}`;
}

export interface ListedSession {
  sessionId: string;
  cwd: string;
  title?: string;
  updatedAt: string;
  /** Present when the session was branched from another one. */
  parentId?: string;
  branchFromSeq?: number;
}

/**
 * Sessions of one working directory, or of every project when `cwd` is not given; newest first (by
 * the time the log was last written). Only the page asked for is read.
 */
export async function listStoredSessions(
  home: string,
  params: { cwd?: string; offset: number; limit: number },
): Promise<{ sessions: ListedSession[]; hasMore: boolean }> {
  let found: Found[] = [];
  if (params.cwd !== undefined) {
    found = await collect(sessionsRoot(home, params.cwd));
  } else {
    const base = join(home, "sessions");
    for (const dir of await names(base)) found.push(...(await collect(join(base, dir))));
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const page = found.slice(params.offset, params.offset + params.limit);
  const sessions: ListedSession[] = [];
  for (const f of page) {
    let head: ReturnType<typeof summarizeLogHead>;
    try {
      head = summarizeLogHead(await readHead(sessionLogPath(f.dir)));
    } catch {
      continue;
    }
    const cwd = params.cwd ?? head.cwd;
    if (cwd === undefined) continue;
    const savedTitle = await readStoredTitle(f.dir);
    const title = savedTitle ?? head.title;
    sessions.push({
      sessionId: f.id,
      cwd,
      ...(title !== undefined ? { title } : {}),
      updatedAt: new Date(f.mtimeMs).toISOString(),
      ...(head.parentId !== undefined ? { parentId: head.parentId } : {}),
      ...(head.branchFromSeq !== undefined ? { branchFromSeq: head.branchFromSeq } : {}),
    });
  }
  return { sessions, hasMore: found.length > params.offset + params.limit };
}
