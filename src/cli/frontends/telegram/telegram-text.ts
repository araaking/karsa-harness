// Text of the Telegram front-end: splitting replies, building questions, reading answers.

import type { AskUserAnswer, AskUserRequest, PermissionOutcome, PermissionRequest } from "../../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import { parseSlashInput } from "../../session/commands";

/** First `limit` UTF-16 units of `line`, cut on a code-point boundary (never inside a surrogate pair). */
function takeCodePoints(line: string, limit: number): { head: string; rest: string } {
  let units = 0;
  let end = 0;
  for (const ch of line) {
    if (units + ch.length > limit) break;
    units += ch.length;
    end += ch.length;
  }
  if (end === 0 && line !== "") end = [...line][0]!.length; // degenerate limit: always make progress
  return { head: line.slice(0, end), rest: line.slice(end) };
}

/** Splits a reply into Telegram-sized chunks (4096), preferring line boundaries. */
export function splitTelegramText(text: string, limit = 4096): string[] {
  if (text === "") return [];
  const chunks: string[] = [];
  let cur = "";
  for (const rawLine of text.split("\n")) {
    let line = rawLine;
    const candidate = cur === "" ? line : `${cur}\n${line}`;
    if (candidate.length <= limit) {
      cur = candidate;
      continue;
    }
    if (cur !== "") chunks.push(cur);
    cur = "";
    while (line.length > limit) {
      // By code points, not UTF-16 units: slicing at 4096 could sever an emoji's surrogate
      // pair, and Telegram would reject both halves (losing the reply entirely).
      const { head, rest } = takeCodePoints(line, limit);
      chunks.push(head);
      line = rest;
    }
    cur = line;
  }
  if (cur !== "" || chunks.length === 0) chunks.push(cur);
  return chunks;
}

/** Maps a chat reply to a permission outcome, terminal-ask style. `undefined` = not an answer. */
export function parseTelegramAnswer(
  text: string,
  options: PermissionRequest["options"],
): PermissionOutcome | undefined {
  const raw = text.trim();
  const noteMatch = /^(?:n|no|reject)\s+(.+)$/i.exec(raw);
  if (noteMatch) {
    const rejectOpt = options.find((o) => o.kind === "reject_once");
    if (rejectOpt) return { outcome: "selected", optionId: rejectOpt.id, feedback: noteMatch[1]!.trim() };
  }
  const t = raw.toLowerCase();
  if (t === "") return undefined;
  if (/^\d+$/.test(t)) {
    const opt = options[Number(t) - 1];
    return opt !== undefined ? { outcome: "selected", optionId: opt.id } : undefined;
  }
  const byId = options.find((o) => o.id.toLowerCase() === t);
  if (byId !== undefined) return { outcome: "selected", optionId: byId.id };
  const byKind = (predicate: (o: PermissionRequest["options"][number]) => boolean) => {
    const opt = options.find(predicate);
    return opt !== undefined ? { outcome: "selected" as const, optionId: opt.id } : undefined;
  };
  if (t === "y" || t === "yes") return byKind((o) => o.kind === "allow_once");
  if (t === "a" || t === "always") return byKind((o) => o.kind === "allow_always" && o.id !== "allow_session");
  if (t === "s" || t === "session") return byKind((o) => o.id === "allow_session");
  if (t === "n" || t === "no") return byKind((o) => o.kind === "reject_once");
  return undefined;
}

/** The full question, `detail` included: splitting may spread it over messages but never cuts it. */
export function permissionMessage(req: PermissionRequest): string {
  const lines = req.options.map((o, i) => `${i + 1}) ${o.name}`).join("\n");
  const detail = req.detail !== undefined ? `\n\n${stripTerminalControlsMultiline(req.detail)}\n` : "";
  return `Permission needed: ${stripTerminalControls(req.summary)}${detail}\nReply with a number, or y/a/s/n:\n${lines}`;
}

export function questionMessage(req: AskUserRequest): string {
  const options = req.options ?? [];
  const question = `Question: ${stripTerminalControlsMultiline(req.question)}`;
  if (options.length === 0) return question;
  const lines = options.map((o, i) => `${i + 1}) ${stripTerminalControls(o.label)}`).join("\n");
  return `${question}\n${lines}\nReply with a number${req.allowFreeText !== false ? " or text" : ""}.`;
}

/**
 * Reads a chat reply as the answer to an `ask_user` question. `undefined` = not an answer: empty, or
 * one of the slash `commands` (other text starting with `/`, such as a path, is an answer).
 */
export function parseQuestionReply(
  text: string,
  req: AskUserRequest,
  commands: ReadonlySet<string>,
): AskUserAnswer | undefined {
  const t = text.trim();
  const slash = parseSlashInput(t);
  if (t === "" || (slash !== undefined && commands.has(slash.name))) return undefined;
  const options = req.options ?? [];
  const picked =
    (/^\d+$/.test(t) ? options[Number(t) - 1] : undefined) ?? options.find((o) => o.id.toLowerCase() === t.toLowerCase());
  if (picked !== undefined) return { kind: "option", id: picked.id };
  return req.allowFreeText !== false ? { kind: "text", text: t } : { kind: "cancelled" };
}
