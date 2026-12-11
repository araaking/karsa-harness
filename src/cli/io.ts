// Line input over a stream (node:readline) and the SetupIO built on it.

import { createInterface } from "node:readline";
import type { SetupIO } from "../memory";
import type { InStream, OutStream } from "./deps";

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

export function createLineReader(stdin: InStream, stdout: OutStream): LineReader {
  const terminal = stdin.isTTY === true;
  const rl = createInterface({
    input: stdin,
    ...(terminal ? { output: stdout as NodeJS.WritableStream } : {}),
    terminal,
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
        if (!terminal && line !== undefined && prompt !== "") stdout.write(`${line}
`);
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
        stdout.write(`[K${line}
`);
        rl.prompt(true);
      } else {
        fallback.write(`${line}
`);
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

/** Prompts for setup. The reader is created on first use, so `--yes` runs never touch stdin. */
export interface Prompter extends SetupIO {
  /** Free text; an empty answer gives `def`; end of input gives `def` too. */
  input(question: string, def?: string): Promise<string>;
  /** Asks until the answer is one of `choices` (case-insensitive); end of input gives the default. */
  choose(question: string, choices: readonly string[], def: string): Promise<string>;
  /**
   * Numbered picker: prints `choices` as a numbered list and accepts a number, an exact
   * choice (case-insensitive), or empty/end of input for `def` (which must be one of them).
   */
  pick(question: string, choices: readonly string[], def: string): Promise<string>;
  close(): void;
}

export function createPrompter(stdin: InStream, stdout: OutStream): Prompter {
  let reader: LineReader | undefined;
  const read = (prompt: string): Promise<string | undefined> => {
    reader ??= createLineReader(stdin, stdout);
    return reader.readLine(prompt);
  };
  const say = (msg: string) => void stdout.write(`${msg}\n`);

  const prompter: Prompter = {
    info: say,
    async confirm(question, defaultYes) {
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
      const answer = await read(def !== undefined && def !== "" ? `${question} [${def}] ` : `${question} `);
      if (answer === undefined) {
        stdout.write("\n");
        return def ?? "";
      }
      const t = answer.trim();
      return t === "" ? (def ?? "") : t;
    },
    async choose(question, choices, def) {
      for (;;) {
        const answer = await read(`${question} (${choices.join(", ")}) [${def}] `);
        if (answer === undefined) {
          stdout.write("\n");
          return def;
        }
        const t = answer.trim().toLowerCase();
        if (t === "") return def;
        const hit = choices.find((c) => c.toLowerCase() === t);
        if (hit !== undefined) return hit;
        say(`Please choose one of: ${choices.join(", ")}.`);
      }
    },
    async pick(question, choices, def) {
      say(question);
      const width = String(choices.length).length;
      choices.forEach((choice, i) => say(`  ${`${i + 1}`.padStart(width)}. ${choice}`));
      const prompt = `Choice [1-${choices.length}] (default: ${def}): `;
      for (;;) {
        const answer = await read(prompt);
        if (answer === undefined) {
          stdout.write("\n");
          return def;
        }
        const t = answer.trim();
        if (t === "") return def;
        if (/^\d+$/.test(t)) {
          const n = Number(t);
          if (n >= 1 && n <= choices.length) return choices[n - 1]!;
        }
        const hit = choices.find((c) => c.toLowerCase() === t.toLowerCase());
        if (hit !== undefined) return hit;
        say(`Please enter a number between 1 and ${choices.length}.`);
      }
    },
    close() {
      reader?.close();
    },
  };
  return prompter;
}
