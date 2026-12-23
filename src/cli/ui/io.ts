// Line input over a stream (node:readline) and the prompt IO built on it.

import { createInterface } from "node:readline";
import { stripTerminalControls } from "../../shared/terminal-text";
import type { InStream, OutStream } from "../deps";
import { interactiveSecret, interactiveSelect, isRawTty, PromptCancelledError, renderDone, style, type SelectItem } from "./prompt-ui";
import { nameReader } from "./tty-input";

export interface LineReader {
  /**
   * Next line typed by the user, or `undefined` at end of input, after `close()`, or when `signal`
   * aborts (an aborted read leaves nothing behind that could swallow a later line).
   */
  readLine(prompt?: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Called when readline itself sees Ctrl+C (a TTY in raw mode). */
  onInterrupt(handler: () => void): () => void;
  /**
   * Prints one line while a prompt may be waiting for input. On a terminal with a pending prompt it
   * clears the line, prints, and draws the prompt (and what was typed) again; otherwise it writes
   * to `fallback`.
   */
  print(line: string, fallback: OutStream): void;
  close(): void;
}

interface Waiter {
  resolve: (line: string | undefined) => void;
}

export interface LineReaderOptions {
  completer?: (line: string) => [string[], string];
}

export function createLineReader(stdin: InStream, stdout: OutStream, opts: LineReaderOptions = {}): LineReader {
  const terminal = stdin.isTTY === true;
  nameReader(stdin, "line");
  const rl = createInterface({
    input: stdin,
    ...(terminal ? { output: stdout as NodeJS.WritableStream } : {}),
    terminal,
    ...(terminal && opts.completer ? { completer: opts.completer } : {}),
  });
  const queue: string[] = [];
  const waiters: Waiter[] = [];
  const interrupts = new Set<() => void>();
  let closed = false;

  rl.on("line", (line) => {
    const waiter = waiters.shift();
    if (waiter) waiter.resolve(line);
    else queue.push(line);
  });
  rl.on("close", () => {
    closed = true;
    for (const w of waiters.splice(0)) w.resolve(undefined);
  });
  rl.on("SIGINT", () => {
    for (const h of [...interrupts]) h();
  });

  return {
    readLine(prompt = "", signal) {
      // Without a terminal nothing echoes what was "typed", so the transcript would read "> > tool line".
      const echo = (line: string | undefined): string | undefined => {
        if (!terminal && line !== undefined && prompt !== "") stdout.write(`${line}\n`);
        return line;
      };
      if (queue.length > 0) {
        if (prompt !== "" && !terminal) stdout.write(prompt);
        return Promise.resolve(echo(queue.shift()));
      }
      if (closed || signal?.aborted) return Promise.resolve(undefined);
      if (terminal) {
        rl.setPrompt(prompt);
        rl.prompt();
      } else if (prompt !== "") {
        stdout.write(prompt);
      }
      return new Promise((resolve) => {
        const waiter: Waiter = {
          resolve: (line) => {
            signal?.removeEventListener("abort", onAbort);
            resolve(echo(line));
          },
        };
        const onAbort = () => {
          const i = waiters.indexOf(waiter);
          if (i >= 0) waiters.splice(i, 1);
          waiter.resolve(undefined);
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.push(waiter);
      });
    },
    print(line, fallback) {
      if (terminal && waiters.length > 0 && !closed) {
        stdout.write(`\r\x1b[K${line}\n`);
        rl.prompt(true);
      } else {
        fallback.write(`${line}\n`);
      }
    },
    onInterrupt(handler) {
      interrupts.add(handler);
      return () => {
        interrupts.delete(handler);
      };
    },
    close() {
      rl.close();
    },
  };
}

/** Minimal structural prompt IO (keeps `cli/ui` decoupled from the `memory` module). */
export interface PromptIO {
  info(msg: string): void;
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  input(question: string, def?: string): Promise<string>;
}

/**
 * Prompts for setup. The reader is created on first use, so `--yes` runs never touch stdin.
 * A cancel (Ctrl+C, the abort of `PrompterOptions.cancel`, or end of input on a terminal) rejects the
 * prompt with `PromptCancelledError`.
 */
export interface Prompter extends PromptIO {
  /** Free text; an empty answer gives `def`; end of piped input gives `def` too. */
  input(question: string, def?: string): Promise<string>;
  /** True when interactive raw-mode prompts (arrows, masked secret input) are active. */
  readonly interactive: boolean;
  /** Masked secret input (shows bullets on a TTY; never echoes the value). Empty string skips. */
  secret(question: string): Promise<string>;
  /** Asks until the answer is one of `choices` (case-insensitive); end of input gives the default. */
  choose(question: string, choices: readonly string[], def: string, descriptions?: Readonly<Record<string, string>>): Promise<string>;
  /**
   * Picker: on a TTY uses arrow keys (plus live search for long lists); otherwise prints a numbered
   * list and accepts a number, an exact choice (case-insensitive), or empty/end of input for `def`.
   */
  pick(question: string, choices: readonly string[], def: string): Promise<string>;
  close(): void;
}

export interface PrompterOptions {
  /** ANSI colour output. Default: `stdout.isTTY === true`. */
  color?: boolean;
  /** Enable raw-mode arrow-key pickers. Default: both streams are TTYs and `stdin.setRawMode` exists. */
  interactive?: boolean;
  /** Aborted by Ctrl+C at a line prompt; abort it from outside (a signal) to cancel the waiting prompt. */
  cancel?: AbortController;
}

export function createPrompter(stdin: InStream, stdout: OutStream, opts: PrompterOptions = {}): Prompter {
  const color = opts.color ?? stdout.isTTY === true;
  const interactive = opts.interactive ?? isRawTty(stdin, stdout);
  const s = style(color);
  const cancel = opts.cancel ?? new AbortController();
  let reader: LineReader | undefined;
  const releaseReader = (): void => {
    if (reader) {
      reader.close();
      reader = undefined;
    }
  };
  const read = async (prompt: string): Promise<string | undefined> => {
    if (!reader) {
      reader = createLineReader(stdin, stdout);
      // With this listener readline no longer ends on Ctrl+C by itself, and in raw mode no signal is sent.
      reader.onInterrupt(() => cancel.abort());
    }
    const answer = await reader.readLine(prompt, cancel.signal);
    if (cancel.signal.aborted) throw new PromptCancelledError();
    // On a terminal, end of input is Ctrl+D or a hangup: it must not count as "take the default".
    if (answer === undefined && stdin.isTTY === true) throw new PromptCancelledError("closed");
    return answer;
  };
  const say = (msg: string) => void stdout.write(`${msg}\n`);

  const askSelect = async (question: string, items: readonly SelectItem[], defValue: string): Promise<string> => {
    releaseReader();
    const defIdx = Math.max(0, items.findIndex((item) => item.value === defValue));
    return interactiveSelect(stdin, stdout, question, items, defIdx, color, { signal: cancel.signal });
  };

  const askNumbered = async (
    question: string,
    items: readonly SelectItem[],
    defValue: string,
    promptLabel: string,
    acceptValue: boolean,
  ): Promise<string> => {
    // Choices can come from a provider (model names), so they are cleaned before they are shown.
    say(stripTerminalControls(question));
    const width = String(items.length).length;
    items.forEach((item, i) => {
      const hint = item.hint ? ` — ${stripTerminalControls(item.hint)}` : "";
      const defTag = item.value === defValue ? " (default)" : "";
      say(`  ${`${i + 1}`.padStart(width)}. ${stripTerminalControls(item.label)}${hint}${defTag}`);
    });
    for (;;) {
      const answer = await read(promptLabel);
      if (answer === undefined) {
        stdout.write("\n");
        return defValue;
      }
      const t = answer.trim();
      if (t === "") return defValue;
      if (/^\d+$/.test(t)) {
        const n = Number(t);
        if (n >= 1 && n <= items.length) return items[n - 1]!.value;
      }
      const hit = items.find(
        (item) =>
          item.label.toLowerCase() === t.toLowerCase() || (acceptValue && item.value.toLowerCase() === t.toLowerCase()),
      );
      if (hit !== undefined) return hit.value;
      say(`Please enter a number between 1 and ${items.length}.`);
    }
  };

  const prompter: Prompter = {
    interactive,
    info: say,
    async secret(question) {
      if (interactive) {
        releaseReader();
        return interactiveSecret(stdin, stdout, question, color, cancel.signal);
      }
      const answer = await read(`${question} `);
      if (answer === undefined) {
        stdout.write("\n");
        return "";
      }
      return answer.trim();
    },
    async confirm(question, defaultYes) {
      if (interactive) {
        const picked = await askSelect(
          question,
          [
            { value: "yes", label: "Yes" },
            { value: "no", label: "No" },
          ],
          defaultYes ? "yes" : "no",
        );
        return picked === "yes";
      }
      for (;;) {
        const answer = await read(`${question} ${defaultYes ? "[Y/n]" : "[y/N]"} `);
        if (answer === undefined) {
          stdout.write("\n");
          return defaultYes;
        }
        const a = answer.trim().toLowerCase();
        if (a === "") return defaultYes;
        if (a === "y" || a === "yes") return true;
        if (a === "n" || a === "no") return false;
        say("Please answer y or n.");
      }
    },
    async input(question, def) {
      const q = def !== undefined && def !== "" ? `${question} [${def}] ` : `${question} `;
      const answer = await read(interactive ? `${s.cyan("?")} ${s.bold(q)}` : q);
      if (answer === undefined) {
        stdout.write("\n");
        return def ?? "";
      }
      const t = answer.trim();
      const value = t === "" ? (def ?? "") : t;
      if (interactive) say(renderDone(question, value === "" ? "(empty)" : value, color));
      return value;
    },
    async choose(question, choices, def, descriptions) {
      const items: SelectItem[] = choices.map((c) => {
        const hint = descriptions?.[c];
        return { value: c, label: c, ...(hint !== undefined ? { hint } : {}) };
      });
      if (interactive) {
        return askSelect(question, items, def);
      }
      return askNumbered(question, items, def, `Choice [1-${choices.length}] or name [${def}]: `, true);
    },
    async pick(question, choices, def) {
      const items: SelectItem[] = choices.map((choice) => ({ value: choice, label: choice }));
      if (interactive) {
        return askSelect(question, items, def);
      }
      return askNumbered(question, items, def, `Choice [1-${choices.length}] (default: ${def}): `, false);
    },
    close() {
      releaseReader();
    },
  };
  return prompter;
}
