// Asks the user about a permission request in the terminal.

import type { AskPermission, PermissionRequest } from "../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../shared/terminal-text";
import type { OutStream } from "../deps";
import type { LineReader } from "./io";

export interface TerminalAskOptions {
  reader: LineReader;
  out: OutStream;
  /** Called before the question, so streamed text does not run into it. */
  breakLine?: () => void;
  /** Colour ANSI accents on interactive TTYs. Default false. */
  color?: boolean;
}

type Option = PermissionRequest["options"][number];

/** The gate's id for "allow this tool for the rest of the session" (its kind is `allow_always`, the ACP vocabulary). */
const SESSION_ID = "allow_session";

const isSession = (o: Option): boolean => o.id === SESSION_ID;

const MAX_DETAIL_LINES = 40;

const oneLine = (text: string): string => stripTerminalControls(text.replace(/[\r\n\t]+/g, " "));

/** Maps one typed answer to an option; `undefined` when it is not valid for this request. */
export function pickOption(answer: string, options: PermissionRequest["options"]): Option | undefined {
  const a = answer.trim().toLowerCase();
  if (/^\d+$/.test(a)) return options[Number(a) - 1];
  if (a === "y" || a === "yes") return options.find((o) => o.kind === "allow_once");
  if (a === "a" || a === "always") return options.find((o) => o.kind === "allow_always" && !isSession(o));
  if (a === "s" || a === "session") return options.find(isSession);
  if (a === "n" || a === "no") return options.find((o) => o.kind === "reject_once");
  return undefined;
}

/** The letters that are valid for this request, in the order of the numbered choices. */
export function offeredLetters(options: PermissionRequest["options"]): string[] {
  return [
    options.some((o) => o.kind === "allow_once") ? "y" : "",
    options.some((o) => o.kind === "allow_always" && !isSession(o)) ? "a" : "",
    options.some(isSession) ? "s" : "",
    options.some((o) => o.kind === "reject_once") ? "n" : "",
  ].filter(Boolean);
}

export function createTerminalAsk(opts: TerminalAskOptions): AskPermission {
  const c = (code: string, s: string) => (opts.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  return async (req, signal) => {
    opts.breakLine?.();
    const say = (s: string) => void opts.out.write(`${s}\n`);
    const tool = oneLine(req.tool);
    const summary = oneLine(req.summary);
    say(
      opts.color
        ? `${c("33", "⚠")} ${c("1", `Permission needed (${tool})`)}: ${c("2", summary)}`
        : `Permission needed (${tool}): ${summary}`,
    );
    const detail = req.detail === undefined ? [] : stripTerminalControlsMultiline(req.detail).split("\n");
    const hidden = Math.max(0, detail.length - MAX_DETAIL_LINES);
    const sayDetail = (lines: readonly string[]) => lines.forEach((l) => say(`  ${c("2", "│")} ${l}`));
    sayDetail(detail.slice(0, MAX_DETAIL_LINES));
    if (hidden > 0) say(`  … ${hidden} more line${hidden === 1 ? "" : "s"} not shown. Type v to see all of it.`);
    req.options.forEach((o, i) => {
      const number = `${i + 1})`;
      say(`  ${c("36", number)} ${oneLine(o.name)}`);
    });
    const letters = offeredLetters(req.options);
    const prompt = opts.color
      ? `${c("36", "?")} Choose 1-${req.options.length} or ${letters.join("/")}: `
      : `Choose 1-${req.options.length} or ${letters.join("/")}: `;
    const list = letters.length > 1 ? `${letters.slice(0, -1).join(", ")} or ${letters[letters.length - 1]}` : letters.join("");
    for (;;) {
      const answer = await opts.reader.readLine(prompt, signal);
      if (answer === undefined || signal.aborted) {
        if (answer === undefined && !signal.aborted) opts.out.write("\n");
        return { outcome: "cancelled" };
      }
      const trimmed = answer.trim();
      const noteMatch = /^(?:n|no|reject)\s+(.+)$/i.exec(trimmed);
      if (noteMatch) {
        const rejectOpt = req.options.find((o) => o.kind === "reject_once");
        if (rejectOpt) return { outcome: "selected", optionId: rejectOpt.id, feedback: noteMatch[1]!.trim() };
      }
      const chosen = pickOption(answer, req.options);
      if (chosen) return { outcome: "selected", optionId: chosen.id };
      const a = answer.trim().toLowerCase();
      if (hidden > 0 && a === "v") sayDetail(detail);
      else if (a === "a" || a === "always") say("Always is not offered for this call.");
      else if (a === "s" || a === "session") say("Allowing for the session is not offered for this call.");
      else say(`Please answer with a number 1-${req.options.length}, ${list}.`);
    }
  };
}
