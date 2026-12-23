// Read-only search over the working directory: grep (content), glob (paths), ls (one folder).
// Implemented in-process (no ripgrep/fd dependency): the walk skips .git/node_modules, secret files,
// and .gitignore rules (including ancestors up to the git/project root), binary and oversized files
// are skipped, glob matching is linear-time (no ReDoS), a regex search runs in a process that abort or
// a time budget kills, and output is byte-capped.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Type } from "@sinclair/typebox";
import { isSecretPath } from "../core/paths";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { byteLength, sliceBytesStart, splitLines } from "./truncate";
import { errnoCode, errorMessage } from "../shared/errors";
import { compileGlob, type Matcher } from "../shared/glob";
import { startRegexSearch, type RegexStop } from "./grep-regex";
import { errorResult, looksBinary, resolvePath, textResult, validate } from "./util";

const SKIP_DIRS = new Set([".git", "node_modules", ".karsa", ".hg", ".svn", "dist", "build", "target", ".next"]);
const MAX_FILE_BYTES = 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
// Output budgets are token budgets: a grep/glob answer is a pointer to refine, not a dump.
const MAX_WALK_FILES = 10_000;
const MAX_MATCHES = 100;
const MAX_MATCH_BYTES = 16 * 1024;
const MAX_HIT_LINE_BYTES = 512;
const MAX_REGEX_LINE_CHARS = 32 * 1024;
const MAX_REGEX_PATTERN_CHARS = 2000;
const REGEX_BUDGET_MS = 10_000;
const MAX_GLOB_RESULTS = 200;
const MAX_LS_LINES = 200;

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** A tiny .gitignore subset: comments, dir-only suffix, leading slash anchors, no negations. */
interface IgnoreRule {
  dirAbs: string;
  match: Matcher;
  hasSlash: boolean;
  dirOnly: boolean;
  anchored: boolean;
}

async function readIgnoreFile(dirAbs: string): Promise<IgnoreRule[]> {
  let text: string;
  try {
    text = await readFile(join(dirAbs, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  const rules: IgnoreRule[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith("!")) continue;
    const dirOnly = line.endsWith("/");
    const anchored = line.startsWith("/");
    const pattern = line.replace(/^\/+/, "").replace(/\/+$/, "");
    if (pattern === "") continue;
    rules.push({ dirAbs, match: compileGlob(pattern), hasSlash: pattern.includes("/"), dirOnly, anchored });
  }
  return rules;
}

function findWalkRoot(start: string, cwd: string): string {
  let cur = start;
  for (;;) {
    if (existsSync(join(cur, ".git"))) return cur;
    if (cur === cwd) return cwd;
    const parent = dirname(cur);
    if (parent === cur) return start;
    cur = parent;
  }
}

async function loadAncestorIgnore(base: string, cwd: string): Promise<IgnoreRule[]> {
  const root = findWalkRoot(base, cwd);
  const dirs: string[] = [];
  let cur = dirname(base);
  while (cur !== dirname(root)) {
    dirs.unshift(cur);
    if (cur === root) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const rules: IgnoreRule[] = [];
  for (const d of dirs) rules.push(...(await readIgnoreFile(d)));
  return rules;
}

function isIgnored(abs: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  for (const r of rules) {
    const relPosix = toPosix(relative(r.dirAbs, abs));
    if (relPosix === "" || relPosix.startsWith("..")) continue;
    const parts = relPosix.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      const prefixIsDir = i < parts.length || isDir;
      if (r.dirOnly && !prefixIsDir) continue;
      if (r.match(r.anchored || r.hasSlash ? prefix : parts[i - 1]!)) return true;
    }
  }
  return false;
}

interface WalkedFile {
  abs: string;
  rel: string;
}

interface WalkFilter {
  accept: (rel: string, abs: string) => boolean;
  /** Larger files are left out (each candidate is stat'ed once). */
  maxBytes?: number;
}

/** All files under `base` (recursively), honouring skip-dirs, secret files, and .gitignore rules. */
async function walkFiles(
  base: string,
  cwd: string,
  filter: WalkFilter,
  signal?: AbortSignal,
): Promise<{ files: WalkedFile[]; truncated: boolean }> {
  const baseRules = await loadAncestorIgnore(base, cwd);
  const out: WalkedFile[] = [];
  let truncated = false;
  const walk = async (dir: string, rules: readonly IgnoreRule[]): Promise<void> => {
    if (signal?.aborted) return;
    const here = await readIgnoreFile(dir);
    const active = here.length > 0 ? [...rules, ...here] : rules;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (signal?.aborted) return;
      if (out.length >= MAX_WALK_FILES) {
        truncated = true;
        return;
      }
      const abs = join(dir, e.name);
      const rel = toPosix(relative(base, abs));
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (isIgnored(abs, true, active)) continue;
        await walk(abs, active);
      } else if (e.isFile()) {
        if (isSecretPath(abs)) continue;
        if (!filter.accept(rel, abs) || isIgnored(abs, false, active)) continue;
        if (filter.maxBytes !== undefined) {
          const size = await stat(abs).then((s) => s.size, () => undefined);
          if (size === undefined || size > filter.maxBytes) continue;
        }
        out.push({ abs, rel });
      }
    }
  };
  await walk(base, baseRules);
  return { files: out, truncated };
}

async function statOrError(abs: string): Promise<{ ok: true; isDir: boolean; size: number } | { ok: false; result: ToolResult }> {
  try {
    const s = await stat(abs);
    return { ok: true, isDir: s.isDirectory(), size: s.size };
  } catch (e) {
    if (errnoCode(e) === "ENOENT") return { ok: false, result: errorResult(`Path not found: ${abs}`) };
    return { ok: false, result: errorResult(`Cannot access ${abs}: ${errorMessage(e)}`) };
  }
}

/** The content of a text file, or undefined for a binary one (only its first 8 KB are read then). */
async function readText(abs: string): Promise<Buffer | undefined> {
  const file = await open(abs, "r");
  try {
    const head = Buffer.alloc(BINARY_PROBE_BYTES);
    const { bytesRead } = await file.read(head, 0, head.length, null);
    const start = head.subarray(0, bytesRead);
    if (looksBinary(start)) return undefined;
    // A short read is not the end of the file, so always ask for the rest.
    return Buffer.concat([start, await file.readFile()]);
  } finally {
    await file.close();
  }
}

// --- grep -------------------------------------------------------------------

const STOPPED: Record<RegexStop, string> = {
  cancelled: "cancelled",
  budget: "the regular expression is too slow on this input; simplify it (no nested repeats like (a+)+) or narrow path/include",
  failed: "the regular expression process failed",
};

const grepSchema = Type.Object({
  pattern: Type.String({ minLength: 1, description: "Text (or regex, with regex:true) to search for." }),
  regex: Type.Optional(Type.Boolean({ description: "Treat pattern as a regular expression. Default false (literal)." })),
  caseSensitive: Type.Optional(Type.Boolean({ description: "Default true." })),
  path: Type.Optional(Type.String({ description: "File or folder to search. Default: working directory." })),
  include: Type.Optional(Type.String({ description: "Glob filter for file paths, e.g. \"*.ts\" or \"src/**\"." })),
  context: Type.Optional(Type.Integer({ minimum: 0, maximum: 5, description: "Context lines before and after each match (0..5)." })),
  output: Type.Optional(Type.Union([Type.Literal("content"), Type.Literal("files"), Type.Literal("count")], { description: "Output mode: content (default), files, or count." })),
  multiline: Type.Optional(Type.Boolean({ description: "Match regex across newlines. Default false." })),
});

function windowAroundMatch(line: string, pattern: string, regex: RegExp | undefined, caseSensitive: boolean): string {
  if (byteLength(line) <= MAX_HIT_LINE_BYTES) return line;
  let idx = -1;
  if (regex) {
    const m = regex.exec(line);
    if (m) idx = m.index;
  } else {
    idx = caseSensitive ? line.indexOf(pattern) : line.toLowerCase().indexOf(pattern.toLowerCase());
  }
  if (idx <= MAX_HIT_LINE_BYTES / 2) return `${sliceBytesStart(line, MAX_HIT_LINE_BYTES)}…`;
  const start = Math.max(0, idx - 120);
  const slice = line.slice(start, start + MAX_HIT_LINE_BYTES);
  return `…${slice}${start + MAX_HIT_LINE_BYTES < line.length ? "…" : ""}`;
}

async function tryRipgrep(opts: {
  base: string;
  cwd: string;
  pattern: string;
  isRegex: boolean;
  caseSensitive: boolean;
  include?: string;
  context: number;
  outputMode: "content" | "files" | "count";
  multiline: boolean;
  signal?: AbortSignal;
}): Promise<string | undefined> {
  const args = ["--no-config", "--no-follow", "--hidden", "--glob", "!.git", "--glob", "!node_modules"];
  if (!opts.caseSensitive) args.push("-i");
  if (!opts.isRegex) args.push("-F");
  if (opts.multiline) args.push("-U");
  if (opts.include) args.push("--glob", opts.include);
  if (opts.outputMode === "files") args.push("-l");
  else if (opts.outputMode === "count") args.push("-c");
  else if (opts.context > 0) args.push("-C", String(opts.context));
  else args.push("-n");
  args.push("--", opts.pattern, opts.base);
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn("rg", args, { cwd: opts.cwd, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      resolve(undefined);
      return;
    }
    let out = "";
    const onAbort = () => { try { child.kill("SIGKILL"); } catch {} };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < MAX_MATCH_BYTES * 2) out += chunk.toString("utf8");
    });
    child.on("error", () => {
      opts.signal?.removeEventListener("abort", onAbort);
      resolve(undefined);
    });
    child.on("close", (code) => {
      opts.signal?.removeEventListener("abort", onAbort);
      if (code !== 0 && code !== 1) return resolve(undefined);
      const filtered = out
        .split(/\r?\n/)
        .filter((l) => {
          if (!l) return false;
          const filePart = l.split(":")[0] ?? "";
          return !isSecretPath(resolvePath(opts.base, filePart));
        })
        .slice(0, MAX_MATCHES);
      resolve(filtered.join("\n"));
    });
  });
}

export function createGrepTool(options: { cwd: string; regexBudgetMs?: number; backend?: "builtin" | "auto" }): Tool {
  return {
    name: "grep",
    readOnly: true,
    description:
      "Search contents (literal, or regex:true). Skips .git/node_modules/ignored/binary files. Output is capped; narrow it with path/include.",
    parameters: grepSchema,
    describe(params): ToolDescription {
      const v = validate("grep", grepSchema, params);
      const raw = v.ok ? (v.value.path ?? ".") : ".";
      const resource = resolvePath(options.cwd, raw);
      return { action: "read", resource, summary: `Search ${resource} for "${v.ok ? v.value.pattern : "?"}"` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("grep", grepSchema, params);
      if (!v.ok) return errorResult(v.error);
      const base = resolvePath(options.cwd, v.value.path ?? ".");
      const st = await statOrError(base);
      if (!st.ok) return st.result;

      let match: (line: string) => boolean = () => false;
      let regex: RegExp | undefined;
      const caseSensitive = v.value.caseSensitive ?? true;
      if (v.value.regex === true) {
        if (v.value.pattern.length > MAX_REGEX_PATTERN_CHARS) {
          return errorResult(`Regular expression is too long (max ${MAX_REGEX_PATTERN_CHARS} characters).`);
        }
        try {
          regex = new RegExp(v.value.pattern, caseSensitive ? "" : "i");
        } catch (e) {
          return errorResult(`Invalid regular expression "${v.value.pattern}": ${errorMessage(e)}`);
        }
      } else if (caseSensitive) {
        match = (line) => line.includes(v.value.pattern);
      } else {
        const needle = v.value.pattern.toLowerCase();
        match = (line) => line.toLowerCase().includes(needle);
      }
      const includeGlob = v.value.include !== undefined ? compileGlob(v.value.include) : undefined;
      const included = (rel: string, abs: string): boolean =>
        includeGlob === undefined ||
        includeGlob(rel) ||
        includeGlob(rel.split("/").pop() ?? rel) ||
        includeGlob(toPosix(relative(options.cwd, abs)));

      let files: WalkedFile[];
      let walkTruncated = false;
      if (st.isDir) {
        const walked = await walkFiles(base, options.cwd, { accept: included, maxBytes: MAX_FILE_BYTES }, signal);
        files = walked.files;
        walkTruncated = walked.truncated;
      } else {
        if (st.size > MAX_FILE_BYTES) {
          return errorResult(`${base} is too large to search (${st.size} bytes; limit ${MAX_FILE_BYTES}).`);
        }
        const rel = toPosix(v.value.path ?? base.split(sep).pop() ?? base);
        files = included(rel, base) ? [{ abs: base, rel }] : [];
      }

      const context = Math.min(5, Math.max(0, v.value.context ?? 0));
      const outputMode = v.value.output ?? "content";
      const multiline = v.value.multiline === true;

      if (options.backend === "auto" && !multiline) {
        const rgOut = await tryRipgrep({
          base,
          cwd: options.cwd,
          pattern: v.value.pattern,
          isRegex: v.value.regex === true,
          caseSensitive,
          ...(v.value.include !== undefined ? { include: v.value.include } : {}),
          context,
          outputMode,
          multiline,
          ...(signal ? { signal } : {}),
        });
        if (rgOut !== undefined) {
          if (rgOut === "") return textResult(`No matches for "${v.value.pattern}" in ${base}.`, { path: base, matches: 0, backend: "rg" });
          const clipped = byteLength(rgOut) > MAX_MATCH_BYTES ? `${sliceBytesStart(rgOut, MAX_MATCH_BYTES)}\n[truncated]` : rgOut;
          return textResult(clipped, { path: base, backend: "rg" });
        }
      }

      const lines: string[] = [];
      let bytes = 0;
      let truncated = false;
      let stopped: RegexStop | undefined;
      const search =
        regex && !multiline && startRegexSearch(regex.source, regex.flags, options.regexBudgetMs ?? REGEX_BUDGET_MS, signal);
      try {
        outer: for (const f of files) {
          if (signal?.aborted) {
            stopped = "cancelled";
            break;
          }
          let buf: Buffer | undefined;
          try {
            buf = await readText(f.abs);
          } catch (e) {
            if (!st.isDir) return errorResult(`Cannot read ${base}: ${errorMessage(e)}`);
            continue;
          }
          if (buf === undefined) {
            if (!st.isDir) return errorResult(`${base} looks like a binary file; grep only searches text.`);
            continue;
          }
          const showPath = st.isDir ? f.rel : f.abs;
          const rawText = buf.toString("utf8");
          if (multiline && regex) {
            const mFlags = regex.flags.includes("m") ? regex.flags : `${regex.flags}m`;
            const mlRe = new RegExp(regex.source, mFlags);
            if (mlRe.test(rawText)) {
              const hit = outputMode === "files" ? showPath : outputMode === "count" ? `${showPath}:1` : `${showPath}:1: [multiline match]`;
              lines.push(hit);
              bytes += byteLength(hit) + 1;
              if (lines.length >= MAX_MATCHES || bytes >= MAX_MATCH_BYTES) {
                truncated = true;
                break outer;
              }
            }
            continue;
          }
          const textLines = splitLines(rawText).map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
          const found = search
            ? await search.match(textLines.map((l) => (l.length > MAX_REGEX_LINE_CHARS ? l.slice(0, MAX_REGEX_LINE_CHARS) : l)))
            : textLines.flatMap((l, i) => (match(l) ? [i] : []));
          if (typeof found === "string") {
            stopped = found;
            break;
          }
          if (found.length === 0) continue;
          if (outputMode === "files") {
            const cost = byteLength(showPath) + 1;
            if (bytes + cost > MAX_MATCH_BYTES || lines.length >= MAX_MATCHES) {
              truncated = true;
              break outer;
            }
            lines.push(showPath);
            bytes += cost;
            continue;
          }
          if (outputMode === "count") {
            const hit = `${showPath}:${found.length}`;
            const cost = byteLength(hit) + 1;
            if (bytes + cost > MAX_MATCH_BYTES || lines.length >= MAX_MATCHES) {
              truncated = true;
              break outer;
            }
            lines.push(hit);
            bytes += cost;
            continue;
          }
          const emitted = new Set<number>();
          for (const i of found) {
            const lo = Math.max(0, i - context);
            const hi = Math.min(textLines.length - 1, i + context);
            for (let ln = lo; ln <= hi; ln++) {
              if (emitted.has(ln)) continue;
              emitted.add(ln);
              const line = textLines[ln]!;
              const displayLine =
                ln === i
                  ? windowAroundMatch(line, v.value.pattern, regex, caseSensitive)
                  : byteLength(line) > MAX_HIT_LINE_BYTES
                    ? `${sliceBytesStart(line, MAX_HIT_LINE_BYTES)}…`
                    : line;
              const sepChar = ln === i ? ":" : "-";
              const hit = `${showPath}${sepChar}${ln + 1}${sepChar} ${displayLine}`;
              const cost = byteLength(hit) + 1;
              if (bytes + cost > MAX_MATCH_BYTES || lines.length >= MAX_MATCHES) {
                truncated = true;
                break outer;
              }
              lines.push(hit);
              bytes += cost;
            }
          }
        }
      } finally {
        if (search) search.close();
      }
      if (stopped !== undefined) {
        const found = lines.length === 0 ? `Nothing found yet in ${base}.` : lines.join("\n");
        const text = `${found}\n[search stopped, results are partial: ${STOPPED[stopped]}]`;
        if (stopped === "failed" && lines.length === 0) return errorResult(text);
        return textResult(text, { path: base, matches: lines.length, truncated: true });
      }
      if (lines.length === 0 && !truncated) {
        const note = walkTruncated ? ` (search stopped after ${MAX_WALK_FILES} files; narrow path)` : "";
        return textResult(`No matches for "${v.value.pattern}" in ${base}.${note}`, {
          path: base,
          matches: 0,
          ...(walkTruncated ? { truncated: true } : {}),
        });
      }
      let text = lines.join("\n");
      if (truncated) {
        text += `\n[matches truncated at ${MAX_MATCHES} / ${MAX_MATCH_BYTES} bytes; narrow path/include/pattern]`;
      } else if (walkTruncated) {
        text += `\n[search stopped after ${MAX_WALK_FILES} files; narrow path]`;
      }
      return textResult(text, { path: base, matches: lines.length, truncated: truncated || walkTruncated });
    },
  };
}

// --- glob -------------------------------------------------------------------

const globSchema = Type.Object({
  pattern: Type.String({ minLength: 1, description: "Glob pattern, e.g. \"src/**/*.ts\" or \"**/*.md\"." }),
  path: Type.Optional(Type.String({ description: "Folder to search in. Default: working directory." })),
});

export function createGlobTool(options: { cwd: string }): Tool {
  return {
    name: "glob",
    readOnly: true,
    description: "Find files by glob (**, *, ?) under the working directory or `path`. Skips .git/node_modules/ignored.",
    parameters: globSchema,
    describe(params): ToolDescription {
      const v = validate("glob", globSchema, params);
      const raw = v.ok ? (v.value.path ?? ".") : ".";
      return {
        action: "read",
        resource: resolvePath(options.cwd, raw),
        summary: `Glob "${v.ok ? v.value.pattern : "?"}" in ${resolvePath(options.cwd, raw)}`,
      };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("glob", globSchema, params);
      if (!v.ok) return errorResult(v.error);
      const base = resolvePath(options.cwd, v.value.path ?? ".");
      const st = await statOrError(base);
      if (!st.ok) return st.result;
      if (!st.isDir) return errorResult(`${base} is not a folder.`);
      const pattern = v.value.pattern.replace(/\\/g, "/");
      const matches = compileGlob(pattern);
      const { files, truncated: walkTruncated } = await walkFiles(base, options.cwd, { accept: matches }, signal);
      const hits = files.map((f) => f.rel);
      hits.sort();
      const shown = hits.slice(0, MAX_GLOB_RESULTS);
      if (shown.length === 0) {
        const note = walkTruncated ? ` (search stopped after ${MAX_WALK_FILES} files; narrow path)` : "";
        return textResult(`No files match "${pattern}" in ${base}.${note}`, {
          path: base,
          matches: 0,
          ...(walkTruncated ? { truncated: true } : {}),
        });
      }
      let text = shown.join("\n");
      if (hits.length > shown.length) text += `\n[${hits.length - shown.length} more matches truncated]`;
      else if (walkTruncated) text += `\n[search stopped after ${MAX_WALK_FILES} files; narrow path]`;
      return textResult(text, {
        path: base,
        matches: hits.length,
        truncated: hits.length > shown.length || walkTruncated,
      });
    },
  };
}

// --- ls ---------------------------------------------------------------------

const lsSchema = Type.Object({
  path: Type.Optional(Type.String({ description: "Folder to list. Default: working directory." })),
});

export function createLsTool(options: { cwd: string }): Tool {
  return {
    name: "ls",
    readOnly: true,
    description: "List one folder's entries (directories first). Does not recurse; use glob for that.",
    parameters: lsSchema,
    describe(params): ToolDescription {
      const v = validate("ls", lsSchema, params);
      const resource = resolvePath(options.cwd, v.ok ? (v.value.path ?? ".") : ".");
      return { action: "read", resource, summary: `List ${resource}` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate("ls", lsSchema, params);
      if (!v.ok) return errorResult(v.error);
      const abs = resolvePath(options.cwd, v.value.path ?? ".");
      const st = await statOrError(abs);
      if (!st.ok) return st.result;
      if (!st.isDir) return errorResult(`${abs} is not a folder.`);
      let entries;
      try {
        entries = await readdir(abs, { withFileTypes: true });
      } catch (e) {
        return errorResult(`Cannot list ${abs}: ${errorMessage(e)}`);
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
      });
      const capped = entries.slice(0, MAX_LS_LINES);
      const lines = capped.map((e) => (e.isDirectory() ? `${e.name}/` : e.isSymbolicLink() ? `${e.name}@` : e.name));
      const truncated = entries.length > capped.length;
      if (truncated) lines.push(`[${entries.length - capped.length} more entries]`);
      return textResult(lines.length === 0 ? "[empty folder]" : lines.join("\n"), {
        path: abs,
        entries: capped.map((e) => ({ name: e.name, type: e.isDirectory() ? "dir" : e.isSymbolicLink() ? "link" : "file" })),
        ...(truncated ? { truncated: true } : {}),
      });
    },
  };
}
