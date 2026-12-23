// The `[search] backend = "auto"` half of grep: ripgrep only MATCHES, over exactly the files the
// built-in walk chose. Which files are read (secrets, the Karsa home, skipped folders, ignore rules,
// size cap, include glob) and how the result looks are therefore the same with and without it.

import { spawn, type ChildProcess } from "node:child_process";
import type { LineHit, RegexStop } from "./grep-regex";

/** Kept under the command line limit of every platform (Windows: 32k). */
const MAX_ARG_CHARS = 24_000;
const MAX_ARG_FILES = 500;

export interface RgOptions {
  command: string;
  cwd: string;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  /** Covers all calls together. */
  budgetMs: number;
  signal?: AbortSignal;
}

export interface RgMatcher {
  /** How many of `files`, from `from` on, one call takes. */
  chunk(files: readonly { abs: string }[], from: number): number;
  /**
   * The matching lines per file (files without a match are absent). `"unavailable"`: no usable ripgrep,
   * or it refused the pattern (its regex dialect is not JavaScript's): search these files yourself.
   */
  search(paths: readonly string[]): Promise<Map<string, LineHit[]> | "unavailable" | RegexStop>;
}

interface RgRecord {
  type?: string;
  data?: {
    path?: { text?: string };
    lines?: { text?: string };
    line_number?: number;
    submatches?: { start?: number }[];
  };
}

/** ripgrep counts columns in bytes of the line. */
const charColumn = (line: string, bytes: number): number => Buffer.from(line, "utf8").subarray(0, bytes).toString("utf8").length;

export function createRgMatcher(options: RgOptions): RgMatcher {
  let spent = 0;
  const flags = ["--json", "--no-config", "--no-messages", "--no-follow", "--crlf"];
  if (!options.caseSensitive) flags.push("-i");
  if (!options.isRegex) flags.push("-F");

  return {
    chunk(files, from) {
      let chars = 0;
      let n = 0;
      while (from + n < files.length && n < MAX_ARG_FILES && chars + files[from + n]!.abs.length <= MAX_ARG_CHARS) {
        chars += files[from + n]!.abs.length + 1;
        n++;
      }
      return Math.max(1, n);
    },
    search(paths) {
      if (options.signal?.aborted) return Promise.resolve("cancelled");
      const found = new Map<string, LineHit[]>();
      return new Promise((resolve) => {
        let child: ChildProcess;
        try {
          child = spawn(options.command, [...flags, "-e", options.pattern, "--", ...paths], {
            cwd: options.cwd,
            stdio: ["ignore", "pipe", "ignore"],
          });
        } catch {
          resolve("unavailable");
          return;
        }
        const started = Date.now();
        let stopped: RegexStop | undefined;
        let settled = false;
        const stop = (why: RegexStop): void => {
          stopped ??= why;
          child.kill("SIGKILL");
          // Do not wait for the pipes: a grandchild could keep them open.
          finish(stopped);
        };
        const onAbort = (): void => stop("cancelled");
        const timer = setTimeout(() => stop("budget"), Math.max(0, options.budgetMs - spent));
        options.signal?.addEventListener("abort", onAbort, { once: true });
        const finish = (result: Map<string, LineHit[]> | "unavailable" | RegexStop): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          child.stdout?.destroy();
          spent += Date.now() - started;
          resolve(result);
        };

        const take = (record: string): void => {
          let parsed: RgRecord;
          try {
            parsed = JSON.parse(record) as RgRecord;
          } catch {
            return;
          }
          const data = parsed.data;
          const path = data?.path?.text;
          if (parsed.type !== "match" || path === undefined || typeof data?.line_number !== "number") return;
          const text = data.lines?.text ?? "";
          const bytes = data.submatches?.[0]?.start ?? 0;
          const hits = found.get(path) ?? [];
          hits.push({ line: data.line_number - 1, column: () => charColumn(text, bytes) });
          found.set(path, hits);
        };
        let pending = "";
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
          const parts = (pending + chunk).split("\n");
          pending = parts.pop() ?? "";
          parts.forEach(take);
        });
        child.on("error", () => finish("unavailable"));
        // 0: matches, 1: none, anything else: an error.
        child.on("close", (code) => {
          if (pending !== "") take(pending);
          finish(stopped ?? (code === 0 || code === 1 ? found : "unavailable"));
        });
      });
    },
  };
}
