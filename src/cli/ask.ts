// Asks the user about a permission request in the terminal.

import type { AskPermission, PermissionRequest } from "../core";
import type { OutStream } from "./deps";
import type { LineReader } from "./io";

export interface TerminalAskOptions {
  reader: LineReader;
  out: OutStream;
  /** Called before the question, so streamed text does not run into it. */
  breakLine?: () => void;
}

type Option = PermissionRequest["options"][number];

/** Maps one typed answer to an option; `undefined` when it is not valid for this request. */
export function pickOption(answer: string, options: PermissionRequest["options"]): Option | undefined {
  const a = answer.trim().toLowerCase();
  if (/^\d+$/.test(a)) return options[Number(a) - 1];
  const kind = a === "y" || a === "yes" ? "allow_once" : a === "a" || a === "always" ? "allow_always" : a === "n" || a === "no" ? "reject_once" : undefined;
  return kind ? options.find((o) => o.kind === kind) : undefined;
}

export function createTerminalAsk(opts: TerminalAskOptions): AskPermission {
  return async (req, signal) => {
    opts.breakLine?.();
    const say = (s: string) => void opts.out.write(`${s}\n`);
    say(`Permission needed (${req.tool}): ${req.summary}`);
    req.options.forEach((o, i) => say(`  ${i + 1}) ${o.name}`));
    const letters = [
      req.options.some((o) => o.kind === "allow_once") ? "y" : "",
      req.options.some((o) => o.kind === "allow_always") ? "a" : "",
      req.options.some((o) => o.kind === "reject_once") ? "n" : "",
    ].filter(Boolean);
    const prompt = `Choose 1-${req.options.length} or ${letters.join("/")}: `;
    for (;;) {
      const answer = await opts.reader.readLine(prompt, signal);
      if (answer === undefined || signal.aborted) {
        if (answer === undefined && !signal.aborted) opts.out.write("\n");
        return { outcome: "cancelled" };
      }
      const chosen = pickOption(answer, req.options);
      if (chosen) return { outcome: "selected", optionId: chosen.id };
      const a = answer.trim().toLowerCase();
      say(a === "a" || a === "always" ? "Always is not offered for this call." : "Please answer with a number, y, a or n.");
    }
  };
}
