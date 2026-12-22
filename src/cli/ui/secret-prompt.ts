// The masked prompt for API keys and other secrets.

import type { InStream, OutStream } from "../deps";
import { createKeyReader } from "./keys";
import { PromptCancelledError, renderDone, style, type CancelReason, type RawInStream } from "./prompt-base";

/**
 * Masked secret prompt for raw-mode TTYs: echoes bullets (`•`) while typing or pasting, never prints
 * the secret itself, and collapses to a single checkmark line when confirmed. Aborting `signal` cancels it.
 */
export function interactiveSecret(
  stdin: InStream,
  stdout: OutStream,
  question: string,
  color: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const rawIn = stdin as RawInStream;
  const s = style(color);
  let value = "";

  const render = (): void => {
    const dots = "•".repeat(Math.min(value.length, 48)) + (value.length > 48 ? ` (${value.length})` : "");
    stdout.write(`\r\x1b[K${s.cyan("?")} ${s.bold(question)} ${s.dim(dots)}`);
  };

  if (signal?.aborted) return Promise.reject(new PromptCancelledError("aborted"));

  return new Promise<string>((resolve, reject) => {
    const prevRaw = rawIn.isRaw === true;
    let done = false;

    const cleanup = (finalLine: string) => {
      if (done) return;
      done = true;
      reader.dispose();
      signal?.removeEventListener("abort", onAbort);
      rawIn.removeListener("data", onData);
      rawIn.removeListener("end", onEnd);
      rawIn.removeListener("close", onEnd);
      try {
        rawIn.setRawMode?.(prevRaw);
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
      rawIn.pause();
      stdout.write(`\r\x1b[K${finalLine}\n`);
      stdout.write("\x1b[?25h");
    };

    const finish = () => {
      const trimmed = value.trim();
      cleanup(renderDone(question, trimmed === "" ? "(skipped)" : "(entered)", color));
      resolve(trimmed);
    };

    const cancel = (reason: CancelReason) => {
      cleanup(`${s.yellow("!")} ${s.dim("Cancelled.")}`);
      reject(new PromptCancelledError(reason));
    };

    const onEnd = () => cancel("closed");
    const onAbort = () => cancel("aborted");

    const reader = createKeyReader((keys) => {
      let dirty = false;
      for (const key of keys) {
        if (done) return;
        if (key.type === "ctrl_c" || key.type === "esc") {
          cancel(key.type === "esc" ? "escape" : "ctrl_c");
          return;
        }
        if (key.type === "enter" || key.type === "newline") {
          finish();
          return;
        }
        if (key.type === "backspace") {
          value = value.slice(0, -1);
          dirty = true;
        } else if (key.type === "text") {
          value += key.text;
          dirty = true;
        } else if (key.type === "paste") {
          value += key.text.replaceAll("\n", "");
          dirty = true;
        }
      }
      if (dirty && !done) render();
    });

    const onData = (buf: Buffer | string) => {
      if (!done) reader.push(buf);
    };

    try {
      rawIn.setRawMode?.(true);
    } catch {
      reject(new Error("Could not switch terminal to raw mode."));
      return;
    }
    rawIn.resume();
    rawIn.on("data", onData);
    rawIn.on("end", onEnd);
    rawIn.on("close", onEnd);
    signal?.addEventListener("abort", onAbort, { once: true });
    render();
  });
}
