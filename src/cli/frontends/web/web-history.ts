// The conversation of a stored session, for a client that shows it without starting the session.
// Read-only: the log is not locked, repaired or written, so `karsa chat` may be writing it.

import { stat } from "node:fs/promises";
import { sessionLogPath } from "../../../config";
import { conversationItems, type ConversationItem, type LogEnvelope } from "../../../core";
import { isRecord } from "../../../shared/is-record";
import { CliError, errorMessage } from "../../deps";
import { findStoredSessionDirAnywhere, makeTitle, readStoredTitle } from "../../store/session-list";
import { looksLikePath, readStoredSession } from "../../store/session-store";

export const DEFAULT_HISTORY_ITEMS = 400;
const MAX_HISTORY_ITEMS = 2000;
/** Each tool result, each string in a call's arguments, and a call's id and name. */
const MAX_STRING_CHARS = 8_000;
/** A message (prompt, reply, compaction summary) is read whole: cut only when it is enormous. */
const MAX_MESSAGE_CHARS = 200_000;
/** The arguments of one call, in JSON bytes. Room for the largest `edit`: 50 pairs of cut strings. */
const MAX_ARGS_BYTES = 3_000_000;
/** All items of one answer, in JSON bytes. More than any one item can be, so the newest always fits. */
const MAX_ITEMS_BYTES = 4_000_000;
/** Arguments nested deeper than this are emptied. */
const MAX_DEPTH = 32;

export type HistoryItem = ConversationItem & { clipped?: true };

export interface SessionHistory {
  sessionId: string;
  cwd: string;
  title?: string;
  items: HistoryItem[];
  /** How many older items are not in `items`. */
  omitted: number;
}

/** What cutting one item has left to spend, and whether it lost anything. */
interface Cut {
  left: number;
  clipped: boolean;
}

function text(value: string, max: number, cut: Cut): string {
  if (value.length <= max) return value;
  cut.clipped = true;
  // Never end on the first half of a surrogate pair.
  const last = value.charCodeAt(max - 1);
  return value.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** Pays for `value` and its comma or colon. Once something does not fit, nothing after it does. */
function fits(value: unknown, cut: Cut): boolean {
  const bytes = Buffer.byteLength(JSON.stringify(value)) + 1;
  if (bytes <= cut.left) {
    cut.left -= bytes;
    return true;
  }
  cut.left = 0;
  cut.clipped = true;
  return false;
}

/**
 * A parsed JSON value with its strings cut. It keeps its shape; only when it is still too big or too
 * deep are entries left out. `undefined`: none of it fits (JSON has no such value of its own).
 */
function bounded(value: unknown, cut: Cut, depth: number): unknown {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) {
    const leaf = typeof value === "string" ? text(value, MAX_STRING_CHARS, cut) : value;
    return fits(leaf, cut) ? leaf : undefined;
  }
  const list = Array.isArray(value);
  if (!fits(list ? [] : {}, cut)) return undefined;
  if (depth >= MAX_DEPTH) {
    if (Object.keys(value).length > 0) cut.clipped = true;
    return list ? [] : {};
  }
  if (list) {
    const out: unknown[] = [];
    for (const item of value as unknown[]) {
      const kept = bounded(item, cut, depth + 1);
      if (kept === undefined) break;
      out.push(kept);
    }
    return out;
  }
  const entries = Object.entries(value);
  const out: [string, unknown][] = new Array(entries.length);
  // Plain values first, so a `path` written after a huge `edits` list is not lost with it.
  for (const nested of [false, true]) {
    for (let i = 0; i < entries.length; i++) {
      const [key, item] = entries[i]!;
      if ((typeof item === "object" && item !== null) !== nested) continue;
      if (!fits(key, cut)) break;
      const kept = bounded(item, cut, depth + 1);
      if (kept !== undefined) out[i] = [key, kept];
    }
  }
  // Not by assignment: a key may be `__proto__`. `filter` drops the holes of left-out entries.
  return Object.fromEntries(out.filter(Boolean));
}

function historyItem(item: ConversationItem): HistoryItem {
  const cut: Cut = { left: MAX_ARGS_BYTES, clipped: false };
  const short = (value: string) => text(value, MAX_STRING_CHARS, cut);
  let out: ConversationItem;
  if (item.kind === "tool_call") {
    out = { kind: item.kind, id: short(item.id), name: short(item.name), args: bounded(item.args, cut, 0) };
  } else if (item.kind === "tool_result") {
    out = { ...item, id: short(item.id), text: short(item.text) };
  } else {
    out = { ...item, text: text(item.text, MAX_MESSAGE_CHARS, cut) };
  }
  return cut.clipped ? { ...out, clipped: true } : out;
}

/** The last `limit` items that together stay under `MAX_ITEMS_BYTES`, oldest first. */
function newest(all: ConversationItem[], limit: number): HistoryItem[] {
  const out: HistoryItem[] = [];
  let left = MAX_ITEMS_BYTES;
  for (let i = all.length - 1; i >= 0 && out.length < limit; i--) {
    const item = historyItem(all[i]!);
    left -= Buffer.byteLength(JSON.stringify(item)) + 1;
    if (left < 0) break;
    out.push(item);
  }
  return out.reverse();
}

/** The first prompt, as the session list names a session that has no saved title. */
function firstPrompt(entries: LogEnvelope[]): string | undefined {
  for (const e of entries) {
    if (e.type !== "user/message" || !isRecord(e.data) || typeof e.data.text !== "string") continue;
    const title = makeTitle(e.data.text);
    if (title !== undefined) return title;
  }
  return undefined;
}

/**
 * The history of the stored session `id`, of whichever project holds it: the newest `limit` items, or
 * the newest of the first `before` ones. With `before` = the `omitted` of one answer, the next has the
 * items just before it.
 */
export async function readSessionHistory(home: string, id: string, limit: number, before?: number): Promise<SessionHistory> {
  // Ids only, as for `resumeId`: a client must not point the server at a file or folder.
  if (looksLikePath(id)) throw new CliError("the session id must be an id, not a path.", 400);
  // It fails only when the id names sessions of more than one project.
  const dir = await findStoredSessionDirAnywhere(home, id).catch((e: unknown) => {
    throw new CliError(errorMessage(e), 409);
  });
  const isLog = dir !== undefined && (await stat(sessionLogPath(dir)).then((s) => s.isFile(), () => false));
  if (!isLog) throw new CliError(`no stored session: ${id}`, 404);
  const stored = await readStoredSession(dir, sessionLogPath(dir));
  const all = conversationItems(stored.entries).slice(0, before);
  const items = newest(all, Math.min(limit, MAX_HISTORY_ITEMS));
  const title = (await readStoredTitle(dir)) ?? firstPrompt(stored.entries);
  const { header } = stored.replay;
  return {
    sessionId: header.id,
    cwd: header.cwd,
    ...(title !== undefined ? { title } : {}),
    items,
    omitted: all.length - items.length,
  };
}
