// Runs grep's regular expression where it can be stopped (see grep-regex-child.ts): the event loop
// stays free, and an abort or a used-up time budget kills the search.

import { join } from "node:path";

const CHILD = join(import.meta.dir, "grep-regex-child.ts");
// As the launcher does: Bun must not read the `.env` or `bunfig.toml` of any folder.
const NO_CONFIG = join(import.meta.dir, "..", "..", "scripts", "empty-bunfig.toml");

export type RegexStop = "cancelled" | "budget" | "failed";

/** A matching line (0-based index) and where on it the match starts (in UTF-16 units). */
export interface LineHit {
  line: number;
  column: () => number;
}

export interface RegexSearch {
  /**
   * The matching lines (none may hold a newline), or why there is no answer. With `multiline` the lines
   * are searched as one text and a hit is the line where a match starts. Once stopped it stays stopped.
   */
  match(lines: string[], multiline?: boolean): Promise<LineHit[] | RegexStop>;
  close(): void;
}

interface Reply {
  hits: number[];
  columns: number[];
  ms: number;
}

/** `budgetMs` covers the matching of all calls together, not the reading or passing of the files. */
export function startRegexSearch(source: string, flags: string, budgetMs: number, signal?: AbortSignal): RegexSearch {
  let answer: ((reply: Reply | RegexStop) => void) | undefined;
  let stopped: RegexStop | undefined;
  let spent = 0;
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", `--config=${NO_CONFIG}`, "run", CHILD, String(process.pid)],
    {
      cwd: import.meta.dir,
      env: {},
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc: (reply) => answer?.(reply as Reply),
    },
  );
  const stop = (why: RegexStop): void => {
    stopped ??= why;
    child.kill("SIGKILL");
    answer?.(stopped);
  };
  const onAbort = (): void => stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });
  void child.exited.then(() => stop("failed"));
  return {
    match(lines, multiline = false) {
      if (signal?.aborted) stop("cancelled");
      if (stopped !== undefined) return Promise.resolve(stopped);
      return new Promise((resolve) => {
        const timer = setTimeout(() => stop("budget"), budgetMs - spent);
        answer = (reply) => {
          answer = undefined;
          clearTimeout(timer);
          if (typeof reply === "string") return resolve(reply);
          spent += reply.ms;
          resolve(reply.hits.map((line, i) => ({ line, column: () => reply.columns[i] ?? 0 })));
        };
        try {
          child.send({ source, flags, text: lines.join("\n"), multiline });
        } catch {
          stop("failed");
        }
      });
    },
    close() {
      signal?.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
    },
  };
}
