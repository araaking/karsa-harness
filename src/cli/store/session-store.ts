// Finding and reading the session folders on disk (for `chat --resume` and `trajectory export`).

import { createReadStream } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pickSessionFolder, sessionDir, sessionLogPath, sessionsRoot, type SessionPick } from "../../config";
import { createSessionLogParser, replayEntries, type LogEnvelope, type ReplayResult, type SessionHeader } from "../../core";
import type { Usage } from "../../llm";
import { stripTerminalControls } from "../../shared/terminal-text";
import { CliError, errorMessage } from "../../shared/errors";

export interface StoredSession {
  /** The session folder (holds `session.jsonl`, `outputs/` and `reviews/`). */
  dir: string;
  logPath: string;
  replay: ReplayResult;
  /** Every envelope of the log, in order (the header is in `replay.header`). */
  entries: LogEnvelope[];
  /** The last line of the log was cut off. */
  tornTail: boolean;
  /** 1-based numbers of corrupt middle lines that were skipped (a damaged session still opens); empty when intact. */
  skippedLines: number[];
}

/** The entries of a folder; none when it cannot be read. */
export async function folderNames(root: string): Promise<string[]> {
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}

/** True when the folder holds a log with something in it. An image pasted and never sent leaves only `outputs/`. */
async function hasLog(dir: string): Promise<boolean> {
  try {
    const path = sessionLogPath(dir);
    if (!(await stat(path)).isFile()) return false; // checked first: opening a pipe would block
    const handle = await open(path, "r");
    try {
      return (await handle.read(Buffer.alloc(1), 0, 1, 0)).bytesRead === 1;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** `pickSessionFolder` over one project's sessions; `last` passes over folders with no log to read. */
async function pickStored(root: string, ref: string): Promise<SessionPick> {
  let names = await folderNames(root);
  for (;;) {
    const pick = pickSessionFolder(names, ref);
    if (ref !== "last" || !pick.ok || (await hasLog(join(root, pick.name)))) return pick;
    names = names.filter((name) => name !== pick.name);
  }
}

/** A session id or `last`, looked up in the sessions of `cwd`. Returns the session folder. */
export async function findSessionDir(home: string, cwd: string, ref: string): Promise<string> {
  const root = sessionsRoot(home, cwd);
  const pick = await pickStored(root, ref);
  if (!pick.ok) throw new CliError(pick.error);
  return join(root, pick.name);
}

/** True when `ref` is meant as a path rather than a session id: it ends in `.jsonl` or has a separator. */
export function looksLikePath(ref: string): boolean {
  return ref.endsWith(".jsonl") || ref.includes("/") || ref.includes("\\");
}

/**
 * Resolves what the user typed to a session folder and log file: a session id or `last` (in the
 * sessions of `cwd`), a path to a `session.jsonl`, or a path to a session folder.
 */
export async function resolveSessionRef(
  home: string,
  cwd: string,
  ref: string,
): Promise<{ dir: string; logPath: string }> {
  if (!looksLikePath(ref)) {
    const dir = await findSessionDir(home, cwd, ref);
    return { dir, logPath: sessionLogPath(dir) };
  }
  const abs = isAbsolute(ref) ? ref : resolve(cwd, ref);
  try {
    if ((await stat(abs)).isDirectory()) return { dir: abs, logPath: sessionLogPath(abs) };
  } catch {
    throw new CliError(`No such file or folder: ${abs}`);
  }
  return { dir: dirname(abs), logPath: abs };
}

/** Feeds the log to the parser piece by piece, so a long log is never held as one string. */
async function parseLogFile(path: string, tolerant: boolean) {
  const parser = createSessionLogParser({ tolerant });
  let rest = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 })) {
    const lines = (rest + (chunk as string)).split("\n");
    rest = lines.pop()!;
    for (const line of lines) parser.push(line);
  }
  if (rest !== "") parser.push(rest);
  return parser.finish();
}

/**
 * Reads and replays one session log. Does not change it. User-facing loads are TOLERANT by default:
 * a corrupt line in the middle of the log is skipped (and listed in `skippedLines`) instead of making
 * the whole session unreadable; pass `{ strict: true }` to fail on it.
 */
export async function readStoredSession(
  dir: string,
  logPath: string,
  opts: { strict?: boolean } = {},
): Promise<StoredSession> {
  let parsed: Awaited<ReturnType<typeof parseLogFile>>;
  try {
    parsed = await parseLogFile(logPath, opts.strict !== true);
  } catch (e) {
    throw new CliError(`Cannot read the session log ${logPath}: ${errorMessage(e)}`);
  }
  if (!parsed.ok) throw new CliError(`${logPath}: ${parsed.error}`);
  return {
    dir,
    logPath,
    replay: replayEntries(parsed.log.header, parsed.log.entries),
    entries: parsed.log.entries,
    tornTail: parsed.log.tornTail,
    skippedLines: parsed.log.skippedLines,
  };
}

/** The header of a session log, from its first line only. */
async function readSessionHeader(logPath: string): Promise<SessionHeader> {
  const parser = createSessionLogParser({ tolerant: true });
  const reading = createReadStream(logPath, { encoding: "utf8", highWaterMark: 64 * 1024 });
  let start = "";
  try {
    for await (const chunk of reading) {
      start = (start + (chunk as string)).trimStart();
      const end = start.indexOf("\n");
      if (end < 0) continue;
      start = start.slice(0, end);
      break;
    }
  } catch (e) {
    throw new CliError(`Cannot read the session log ${logPath}: ${errorMessage(e)}`);
  }
  parser.push(start);
  const parsed = parser.finish();
  if (!parsed.ok) throw new CliError(`${logPath}: ${parsed.error}`);
  return parsed.log.header;
}

/** Loads a session to continue it. A torn last line is repaired by the log sink, under its lock. */
export async function loadSessionForResume(home: string, cwd: string, ref: string): Promise<StoredSession> {
  const dir = await findSessionDir(home, cwd, ref);
  return readStoredSession(dir, sessionLogPath(dir));
}

/** Every project's session folders: those whose id is `ref`, or for `last` the newest one with a log. */
export async function scanSessionDirs(home: string, ref: string): Promise<{ hits: string[]; newest: string | undefined }> {
  const base = join(home, "sessions");
  const hits: string[] = [];
  let newest: { name: string; dir: string } | undefined;
  for (const rootName of await folderNames(base)) {
    const root = join(base, rootName);
    const pick = await pickStored(root, ref);
    if (!pick.ok) continue;
    if (ref !== "last") hits.push(join(root, pick.name));
    else if (!newest || pick.name > newest.name) newest = { name: pick.name, dir: join(root, pick.name) };
  }
  return { hits, newest: newest?.dir };
}

/**
 * Finds a session in ANY project folder: `last` is the newest folder name overall (the UTC
 * timestamp prefix sorts across folders too); an id must match exactly one session overall.
 */
export async function findSessionDirAnywhere(home: string, ref: string): Promise<string> {
  const { hits, newest } = await scanSessionDirs(home, ref);
  if (ref === "last") {
    if (!newest) throw new CliError("There are no sessions yet.");
    return newest;
  }
  if (hits.length === 1) return hits[0]!;
  if (hits.length > 1) {
    throw new CliError(
      `The session id "${ref}" matches more than one session:\n${hits.map((h) => `  ${h}`).join("\n")}\nUse the folder path to pick one.`,
    );
  }
  throw new CliError(`No session "${ref}" found in any project folder.`);
}

/**
 * Resolves a chat `--resume` reference: a path to a log/folder, `last` (the newest session of this
 * folder, else the newest of ANY project), an id in this folder's sessions, or (fallback) an id in any
 * other project. The returned session keeps its own header `cwd`, so the caller should run the session
 * in that folder. `notice` is told when `last` had to take another folder's session.
 *
 * A session FOUND in this folder whose log fails to load surfaces that error as-is: falling back
 * to another project's session with the same id would silently continue the wrong conversation.
 */
export async function loadSessionForChat(
  home: string,
  cwd: string,
  ref: string,
  notice?: (message: string) => void,
): Promise<StoredSession> {
  const { dir, logPath, elsewhere } = await locateForChat(home, cwd, ref);
  const stored = await readStoredSession(dir, logPath);
  if (elsewhere) notice?.(resumingFrom(stored.replay.header));
  return stored;
}

/** Which session `loadSessionForChat` would load, without reading more of its log than the header. */
export async function findSessionForChat(
  home: string,
  cwd: string,
  ref: string,
  notice?: (message: string) => void,
): Promise<{ dir: string; logPath: string; header: SessionHeader }> {
  const { dir, logPath, elsewhere } = await locateForChat(home, cwd, ref);
  const header = await readSessionHeader(logPath);
  if (elsewhere) notice?.(resumingFrom(header));
  return { dir, logPath, header };
}

const resumingFrom = (header: SessionHeader): string => stripTerminalControls(`resuming the session from ${header.cwd}`);

/** `elsewhere`: `last` had to take another folder's session. */
async function locateForChat(home: string, cwd: string, ref: string): Promise<{ dir: string; logPath: string; elsewhere: boolean }> {
  if (looksLikePath(ref)) return { ...(await resolveSessionRef(home, cwd, ref)), elsewhere: false };
  const here = await pickStored(sessionsRoot(home, cwd), ref);
  const dir = here.ok ? join(sessionsRoot(home, cwd), here.name) : await findSessionDirAnywhere(home, ref);
  return { dir, logPath: sessionLogPath(dir), elsewhere: ref === "last" && !here.ok };
}

/** Parses a `--at <seq>` branch point; `undefined` means the whole log. */
export function parseBranchAt(value: string | undefined, lastSeq: number): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new CliError(`--at must be a whole number >= 0 (got "${value}").`, 2);
  if (n > lastSeq) throw new CliError(`--at ${n} is past the end of the log (last seq ${lastSeq}).`, 2);
  return n;
}

export interface BranchOptions {
  newId: string;
  nowMs: number;
  /** Copy entries up to this `seq` (default: the whole log). Must not exceed the log's last seq. */
  atSeq?: number;
}

/**
 * Branches a session: a NEW session folder whose log is the parent's header (new id, `parentId`
 * and `branchFromSeq` recorded) plus the copied entry prefix. Continuing the branch appends to
 * the branch log only; the parent is untouched. Compaction entries inside the prefix replay
 * exactly as they did in the parent.
 */
export async function branchStoredSession(
  home: string,
  stored: StoredSession,
  opts: BranchOptions,
): Promise<StoredSession> {
  // The engine keeps the conversation itself: a copy of the log would not copy it.
  if (stored.replay.header.engine) {
    throw new CliError(`Session ${stored.replay.header.id} ran on an external engine, which keeps its own history: it cannot be branched.`);
  }
  const atSeq = opts.atSeq;
  const entries = atSeq !== undefined ? stored.entries.filter((e) => e.seq <= atSeq) : stored.entries;
  const lastSeq = entries.length > 0 ? entries[entries.length - 1]!.seq : 0;
  const header = {
    ...stored.replay.header,
    id: opts.newId,
    createdAt: opts.nowMs,
    parentId: stored.replay.header.id,
    branchFromSeq: lastSeq,
  };
  const dir = sessionDir(home, header.cwd, opts.newId, opts.nowMs);
  const logPath = sessionLogPath(dir);
  try {
    // Private like the logs the session sink writes: folder 0700, log 0600 (POSIX; ignored on Windows).
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const text = `${[JSON.stringify(header), ...entries.map((e) => JSON.stringify(e))].join("\n")}\n`;
    // `wx`: a (timestamp, id) collision must fail loudly instead of overwriting an existing log.
    await writeFile(logPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (e) {
    throw new CliError(`Cannot create the branch in ${dir}: ${errorMessage(e)}`);
  }
  return readStoredSession(dir, logPath);
}

export interface SeedOptions {
  newId: string;
  nowMs: number;
  model: string;
  /** The model the user picked in the parent (`/model`), which the new session goes on with. */
  modelSwitch?: { model: string; provider?: { id: string; name: string } } | undefined;
  /** The first message of the new session. */
  text: string;
  /** What writing `text` cost, so the new session's totals include it. */
  spent?: { usage: Usage; cost: number | undefined; droppedMessages: number };
}

/**
 * A NEW session that continues `parent` from one message instead of its log (`/handoff`). The
 * header records `parentId`, as a branch does; the parent is not touched.
 */
export async function createSeededSession(home: string, parent: StoredSession, opts: SeedOptions): Promise<StoredSession> {
  const { newId, nowMs, spent } = opts;
  const { cwd, id } = parent.replay.header;
  const header = { type: "session", version: 1, id: newId, createdAt: nowMs, cwd, model: opts.model, parentId: id };
  const entries = [
    // Replaying a compaction of an empty history changes nothing; it carries the cost.
    ...(spent
      ? [
          {
            type: "compaction/run",
            data: {
              summary: `Handoff from session ${id}.`,
              keepRecent: 1,
              droppedMessages: spent.droppedMessages,
              via: "llm",
              usage: spent.usage,
              ...(spent.cost !== undefined ? { cost: spent.cost } : {}),
            },
          },
        ]
      : []),
    ...(opts.modelSwitch ? [{ type: "model/switch", data: opts.modelSwitch }] : []),
    { type: "user/message", data: { text: opts.text } },
  ].map((entry, i) => ({ type: entry.type, seq: i + 1, time: nowMs, data: entry.data }));
  const dir = sessionDir(home, cwd, newId, nowMs);
  const logPath = sessionLogPath(dir);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const text = `${[header, ...entries].map((line) => JSON.stringify(line)).join("\n")}\n`;
    await writeFile(logPath, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (e) {
    throw new CliError(`Cannot create the new session in ${dir}: ${errorMessage(e)}`);
  }
  return readStoredSession(dir, logPath);
}
