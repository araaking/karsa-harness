// Runs grep's regular expression where it can be stopped (see grep-regex-child.ts): the event loop
// stays free, and an abort or a used-up time budget kills the search.

import { join } from "node:path";

const CHILD = join(import.meta.dir, "grep-regex-child.ts");
// As the launcher does: Bun must not read the `.env` or `bunfig.toml` of any folder.
const NO_CONFIG = join(import.meta.dir, "..", "..", "scripts", "empty-bunfig.toml");

export type RegexStop = "cancelled" | "budget" | "failed";

export interface RegexSearch {
  /** Indexes of the matching lines (none may hold a newline), or why there is no answer. Once stopped it stays stopped. */
  match(lines: string[]): Promise<number[] | RegexStop>;
  close(): void;
}

/** `budgetMs` covers the matching of all calls together, not the reading or passing of the files. */
export function startRegexSearch(source: string, flags: string, budgetMs: number, signal?: AbortSignal): RegexSearch {
  let answer: ((reply: { hits: number[]; ms: number } | RegexStop) => void) | undefined;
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
      ipc: (reply) => answer?.(reply as { hits: number[]; ms: number }),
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
    match(lines) {
      if (signal?.aborted) stop("cancelled");
      if (stopped !== undefined) return Promise.resolve(stopped);
      return new Promise((resolve) => {
        const timer = setTimeout(() => stop("budget"), budgetMs - spent);
        answer = (reply) => {
          answer = undefined;
          clearTimeout(timer);
          if (typeof reply === "string") return resolve(reply);
          spent += reply.ms;
          resolve(reply.hits);
        };
        try {
          child.send({ source, flags, text: lines.join("\n") });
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
