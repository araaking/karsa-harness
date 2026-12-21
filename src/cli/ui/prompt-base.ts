// What the raw-mode prompts share: colours, cancellation and the raw input stream.

import type { InStream, OutStream } from "../deps";

/** True when the input already ended: no `end` event will come again. */
export const hasEnded = (stdin: InStream): boolean => (stdin as { readableEnded?: boolean }).readableEnded === true;

export type CancelReason = "ctrl_c" | "escape" | "closed" | "aborted";

export class PromptCancelledError extends Error {
  readonly reason: CancelReason;

  constructor(reason: CancelReason = "ctrl_c") {
    super(reason === "ctrl_c" ? "Setup cancelled." : "Cancelled.");
    this.name = "PromptCancelledError";
    this.reason = reason;
  }
}

export interface RawInStream extends InStream {
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
}

const paint = (color: boolean, code: string, text: string): string =>
  color ? `\x1b[${code}m${text}\x1b[0m` : text;

export const style = (color: boolean) => ({
  bold: (s: string) => paint(color, "1", s),
  dim: (s: string) => paint(color, "2", s),
  cyan: (s: string) => paint(color, "36", s),
  green: (s: string) => paint(color, "32", s),
  yellow: (s: string) => paint(color, "33", s),
  red: (s: string) => paint(color, "31", s),
});

export function isRawTty(stdin: InStream, stdout: OutStream): boolean {
  return stdin.isTTY === true && stdout.isTTY === true && typeof (stdin as RawInStream).setRawMode === "function";
}

export function renderDone(question: string, value: string, color: boolean): string {
  const s = style(color);
  const q = question.replace(/[?:]\s*$/, "");
  return `${s.green("✓")} ${s.bold(q)}: ${s.cyan(value)}`;
}
