// Finding and reading the session folders on disk (for `chat --resume` and `trajectory export`).

import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parseSessionFolder, pickSessionFolder, sessionDir, sessionLogPath, sessionsRoot } from "../config";
import { replaySession, type LogEnvelope, type ReplayResult } from "../core";
import { CliError, errorMessage } from "./deps";

export interface StoredSession {
  /** The session folder (holds `session.jsonl`, `outputs/` and `reviews/`). */
  dir: string;
  logPath: string;
  replay: ReplayResult;
  /** Every envelope of the log, in order (the header is in `replay.header`). */
  entries: LogEnvelope[];
  /** The last line of the log was cut off. */
  tornTail: boolean;
  /** The valid part of the log text, for repairing a torn tail. */
  validText: string;
  /** 1-based numbers of corrupt middle lines that were skipped (a damaged session still opens); empty when intact. */
  skippedLines: number[];
}

async function folderNames(root: string): Promise<string[]> {
  try {
    return await readdir(root);
  } catch {
    return [];
  }
}

/** A session id or `last`, looked up in the sessions of `cwd`. Returns the session folder. */
export async function findSessionDir(home: string, cwd: string, ref: string): Promise<string> {
  const root = sessionsRoot(home, cwd);
  const pick = pickSessionFolder(await folderNames(root), ref);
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
  let text: string;
  try {
    text = await readFile(logPath, "utf8");
  } catch (e) {
    throw new CliError(`Cannot read the session log ${logPath}: ${errorMessage(e)}`);
  }
  const parsed = replaySession(text, { tolerant: opts.strict !== true });
  if (!parsed.ok) throw new CliError(`${logPath}: ${parsed.error}`);
  return {
    dir,
    logPath,
    replay: parsed.replay,
    entries: parsed.log.entries,
    tornTail: parsed.log.tornTail,
    validText: parsed.log.validText,
    skippedLines: parsed.log.skippedLines,
  };
}

/**
 * Loads a session to continue it. A torn last line is cut off the file first; otherwise the next
 * entry would be glued to the leftover bytes.
 */
export async function loadSessionForResume(home: string, cwd: string, ref: string): Promise<StoredSession> {
  const dir = await findSessionDir(home, cwd, ref);
  return loadStoredSessionDir(dir);
}

/** Reads one session folder for resuming, repairing a torn last line first (see above). */
export async function loadStoredSessionDir(
  dir: string,
  logPath: string = sessionLogPath(dir),
  repair = true,
): Promise<StoredSession> {
  const stored = await readStoredSession(dir, logPath);
  if (repair && stored.tornTail) {
    try {
      await writeFile(logPath, stored.validText, "utf8");
    } catch (e) {
      throw new CliError(`Cannot repair the torn end of ${logPath}: ${errorMessage(e)}`);
    }
  }
  return stored;
}

/**
 * Finds a session in ANY project folder: `last` is the newest folder name overall (the UTC
 * timestamp prefix sorts across folders too); an id must match exactly one session overall.
 */
export async function findSessionDirAnywhere(home: string, ref: string): Promise<string> {
  const base = join(home, "sessions");
  let roots: string[] = [];
  try {
    roots = await readdir(base);
  } catch {
    roots = [];
  }
  const hits: string[] = [];
  let newest: { name: string; dir: string } | undefined;
  for (const rootName of roots) {
    const root = join(base, rootName);
    const names = await folderNames(root);
    for (const name of names) {
      if (!parseSessionFolder(name)) continue;
      if (!newest || name > newest.name) newest = { name, dir: join(root, name) };
    }
    if (ref !== "last") {
      const pick = pickSessionFolder(names, ref);
      if (pick.ok) hits.push(join(root, pick.name));
    }
  }
  if (ref === "last") {
    if (!newest) throw new CliError("There are no sessions yet.");
    return newest.dir;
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
 * Resolves a chat `--resume` reference: a path to a log/folder, `last` (the newest session in ANY
 * project), an id in this folder's sessions, or (fallback) an id in any other project. The
 * returned session keeps its own header `cwd`, so the caller should run the session in that folder.
 *
 * A session FOUND in this folder whose log fails to load surfaces that error as-is: falling back
 * to another project's session with the same id would silently continue the wrong conversation.
 * `repair: false` reads without rewriting a torn tail (branching must not touch the parent log).
 */
export async function loadSessionForChat(
  home: string,
  cwd: string,
  ref: string,
  opts?: { repair?: boolean },
): Promise<StoredSession> {
  const repair = opts?.repair ?? true;
  if (looksLikePath(ref)) {
    const { dir, logPath } = await resolveSessionRef(home, cwd, ref);
    return loadStoredSessionDir(dir, logPath, repair);
  }
  if (ref === "last") {
    const dir = await findSessionDirAnywhere(home, ref);
    return loadStoredSessionDir(dir, sessionLogPath(dir), repair);
  }
  const pick = pickSessionFolder(await folderNames(sessionsRoot(home, cwd)), ref);
  if (pick.ok) {
    return loadStoredSessionDir(join(sessionsRoot(home, cwd), pick.name), undefined, repair);
  }
  const dir = await findSessionDirAnywhere(home, ref);
  return loadStoredSessionDir(dir, sessionLogPath(dir), repair);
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
