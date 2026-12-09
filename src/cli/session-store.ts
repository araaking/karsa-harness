// Finding and reading the session folders on disk (for `chat --resume` and `trajectory export`).

import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pickSessionFolder, sessionLogPath, sessionsRoot } from "../config";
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

/** Reads and replays one session log. Does not change it. */
export async function readStoredSession(dir: string, logPath: string): Promise<StoredSession> {
  let text: string;
  try {
    text = await readFile(logPath, "utf8");
  } catch (e) {
    throw new CliError(`Cannot read the session log ${logPath}: ${errorMessage(e)}`);
  }
  const parsed = replaySession(text);
  if (!parsed.ok) throw new CliError(`${logPath}: ${parsed.error}`);
  return {
    dir,
    logPath,
    replay: parsed.replay,
    entries: parsed.log.entries,
    tornTail: parsed.log.tornTail,
    validText: parsed.log.validText,
  };
}

/**
 * Loads a session to continue it. A torn last line is cut off the file first; otherwise the next
 * entry would be glued to the leftover bytes.
 */
export async function loadSessionForResume(home: string, cwd: string, ref: string): Promise<StoredSession> {
  const dir = await findSessionDir(home, cwd, ref);
  const logPath = sessionLogPath(dir);
  const stored = await readStoredSession(dir, logPath);
  if (stored.tornTail) {
    try {
      await writeFile(logPath, stored.validText, "utf8");
    } catch (e) {
      throw new CliError(`Cannot repair the torn end of ${logPath}: ${errorMessage(e)}`);
    }
  }
  return stored;
}
