// Runs grep's regular expression: prefers Blood's linear-time `pkg/regex` in WASM (zero ReDoS,
// no child process needed), and falls back to an isolated child process (`grep-regex-child.ts`) for
// JS-only regex features (lookarounds, backreferences) or when WASM is unavailable so the event loop
// stays free and an abort or used-up time budget kills the search.

import { dirname, join } from "node:path";
import { GREP_REGEX_CHILD_ARG, isCompiled } from "../shared/runtime";
import { compileWasmRegex, type WasmCompiledRegex } from "../shared/search-wasm";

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
  /** Matches raw UTF-8 file bytes directly when Blood linear-time regex handles the pattern. */
  matchBytes?(buf: Uint8Array, multiline?: boolean): Promise<LineHit[] | RegexStop> | undefined;
  close(): void;
}

interface Reply {
  hits: number[];
  columns: number[];
  ms: number;
}

/** `budgetMs` covers the matching of all calls together, not the reading or passing of the files. */
export function startRegexSearch(source: string, flags: string, budgetMs: number, signal?: AbortSignal): RegexSearch {
  const caseSensitive = !flags.includes("i");
  let wasmSingle: WasmCompiledRegex | undefined | "unsupported";
  let wasmMulti: WasmCompiledRegex | undefined | "unsupported";

  let child: Bun.Subprocess<"ignore", "ignore", "ignore"> | undefined;
  let answer: ((reply: Reply | RegexStop) => void) | undefined;
  let stopped: RegexStop | undefined;
  let spent = 0;

  const stop = (why: RegexStop): void => {
    stopped ??= why;
    child?.kill("SIGKILL");
    answer?.(stopped);
  };
  const onAbort = (): void => stop("cancelled");
  signal?.addEventListener("abort", onAbort, { once: true });

  const ensureChild = (): Bun.Subprocess<"ignore", "ignore", "ignore"> => {
    if (child) return child;
    // The compiled executable holds no source file to run, and its own folder is not on disk.
    const compiled = isCompiled();
    const command = compiled
      ? [process.execPath, GREP_REGEX_CHILD_ARG]
      : [process.execPath, "--no-env-file", `--config=${NO_CONFIG}`, "run", CHILD];
    const spawned = Bun.spawn([...command, String(process.pid)], {
      cwd: compiled ? dirname(process.execPath) : import.meta.dir,
      env: {},
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      ipc: (reply) => answer?.(reply as Reply),
    });
    child = spawned;
    void spawned.exited.then(() => stop("failed"));
    return spawned;
  };

  const getWasm = (multiline: boolean): WasmCompiledRegex | undefined => {
    if (multiline) {
      if (wasmMulti === "unsupported") return undefined;
      if (wasmMulti === undefined) {
        wasmMulti = compileWasmRegex(source, caseSensitive, true) ?? "unsupported";
      }
      return wasmMulti === "unsupported" ? undefined : wasmMulti;
    }
    if (wasmSingle === "unsupported") return undefined;
    if (wasmSingle === undefined) {
      wasmSingle = compileWasmRegex(source, caseSensitive, false) ?? "unsupported";
    }
    return wasmSingle === "unsupported" ? undefined : wasmSingle;
  };

  const matchInChild = (lines: string[], multiline: boolean): Promise<LineHit[] | RegexStop> => {
    if (signal?.aborted) stop("cancelled");
    if (stopped !== undefined) return Promise.resolve(stopped);
    const proc = ensureChild();
    return new Promise((resolve) => {
      const timer = setTimeout(() => stop("budget"), Math.max(0, budgetMs - spent));
      answer = (reply) => {
        answer = undefined;
        clearTimeout(timer);
        if (typeof reply === "string") return resolve(reply);
        spent += reply.ms;
        resolve(reply.hits.map((line, i) => ({ line, column: () => reply.columns[i] ?? 0 })));
      };
      try {
        proc.send({ source, flags, text: lines.join("\n"), multiline });
      } catch {
        stop("failed");
      }
    });
  };

  const runWasmBytes = (bytes: Uint8Array, multiline: boolean): LineHit[] | RegexStop | undefined => {
    if (signal?.aborted) {
      stop("cancelled");
      return "cancelled";
    }
    if (stopped !== undefined) return stopped;
    if (spent >= budgetMs) {
      stopped = "budget";
      return "budget";
    }
    const compiled = getWasm(multiline);
    if (!compiled) return undefined;
    const t0 = performance.now();
    const hits = compiled.matchBytes(bytes);
    spent += performance.now() - t0;
    if (hits === undefined) return undefined;
    if (signal?.aborted) {
      stop("cancelled");
      return "cancelled";
    }
    if (spent > budgetMs) {
      stopped = "budget";
      return "budget";
    }
    return hits;
  };

  return {
    match(lines, multiline = false) {
      if (signal?.aborted) stop("cancelled");
      if (stopped !== undefined) return Promise.resolve(stopped);
      if (lines.length === 0) return Promise.resolve([]);
      const raw = Buffer.from(`${lines.join("\n")}\n`, "utf8");
      const fast = runWasmBytes(raw, multiline);
      if (fast !== undefined) return Promise.resolve(fast);
      return matchInChild(lines, multiline);
    },
    matchBytes(buf, multiline = false) {
      const fast = runWasmBytes(buf, multiline);
      if (fast !== undefined) return Promise.resolve(fast);
      return undefined;
    },
    close() {
      signal?.removeEventListener("abort", onAbort);
      if (wasmSingle !== undefined && wasmSingle !== "unsupported") wasmSingle.close();
      if (wasmMulti !== undefined && wasmMulti !== "unsupported") wasmMulti.close();
      child?.kill("SIGKILL");
    },
  };
}
