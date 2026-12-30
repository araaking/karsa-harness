// Read-only search over the working directory: grep (content), glob (paths), ls (one folder).
// Implemented in-process (no ripgrep/fd dependency): the walk skips .git/node_modules, secret files,
// and .gitignore rules (including ancestors up to the git/project root), binary and oversized files
// are skipped, glob matching is linear-time via Blood WASM (no ReDoS), regex matching uses Blood's
// linear-time `pkg/regex` in WASM (with an isolated child-process fallback for JS-only features or
// when WASM is unavailable), and output is byte-capped. With `[search] backend = "auto"` ripgrep
// does the matching over the same files.

import { existsSync } from "node:fs";
import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { Type } from "@sinclair/typebox";
import { isSecretPath } from "../core/paths";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { byteLength, sliceBytesStart, splitLines } from "./truncate";
import { errnoCode, errorMessage } from "../shared/errors";
import { gitignorePatterns } from "../shared/gitignore";
import { compileGlob, disposeMatcher, type Matcher } from "../shared/glob";
import { grepWasmLiteral } from "../shared/search-wasm";
import { startRegexSearch, type LineHit, type RegexSearch, type RegexStop } from "./grep-regex";
import { createRgMatcher, type RgMatcher } from "./grep-rg";
import { errorResult, looksBinary, resolvePath, textResult, validate } from "./util";

const SKIP_DIRS = new Set([".git", "node_modules", ".karsa", ".hg", ".svn", "dist", "build", "target", ".next"]);
const MAX_FILE_BYTES = 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
// Output budgets are token budgets: a grep/glob answer is a pointer to refine, not a dump.
const MAX_WALK_FILES = 10_000;
/** Files read at the same time, ahead of the one being searched. */
const READ_AHEAD = 24;
/** Up to this size a file is read in one go; of a larger one the start says first whether it is text. */
const WHOLE_READ_BYTES = 64 * 1024;
const MAX_MATCHES = 100;
const MAX_MATCH_BYTES = 16 * 1024;
const MAX_HIT_LINE_BYTES = 512;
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
  dirOnly: boolean;
  /** Tested against the path below `dirAbs`; otherwise against the entry's name. */
  onPath: boolean;
}

async function readIgnoreFile(dirAbs: string): Promise<IgnoreRule[]> {
  let text: string;
  try {
    text = await readFile(join(dirAbs, ".gitignore"), "utf8");
  } catch {
    return [];
  }
  return gitignorePatterns(text).map(({ pattern, dirOnly, anchored }) => ({
    dirAbs,
    match: compileGlob(pattern),
    dirOnly,
    onPath: anchored || pattern.includes("/"),
  }));
}

function disposeIgnoreRules(rules: readonly IgnoreRule[]): void {
  for (const r of rules) disposeMatcher(r.match);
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

/** Is this entry itself ignored? Its parent folders are not looked at: the walk never enters an ignored one. */
function isIgnored(abs: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
  const name = basename(abs);
  let below = ""; // the path below `at`, for the rules of one file in a row
  let at: string | undefined;
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.onPath && at !== r.dirAbs) {
      at = r.dirAbs;
      below = toPosix(abs.slice(at.endsWith(sep) ? at.length : at.length + 1));
    }
    if (r.match(r.onPath ? below : name)) return true;
  }
  return false;
}

/** Is the folder a search starts in ignored, by itself or through one of its parents up to the rules? */
function startsIgnored(base: string, rules: readonly IgnoreRule[]): boolean {
  for (let dir = base; ; dir = dirname(dir)) {
    const above = rules.filter((r) => r.dirAbs !== dir && isInside(dir, r.dirAbs));
    if (above.length === 0) return false;
    if (isIgnored(dir, true, above)) return true;
  }
}

const isInside = (path: string, dir: string): boolean => path.startsWith(dir.endsWith(sep) ? dir : dir + sep);

interface WalkedFile {
  abs: string;
  rel: string;
}

/** All files under `base` (recursively), honouring skip-dirs, secret files, and .gitignore rules. */
async function walkFiles(
  base: string,
  cwd: string,
  accept: (rel: string, abs: string) => boolean,
  signal?: AbortSignal,
): Promise<{ files: WalkedFile[]; truncated: boolean }> {
  const baseRules = await loadAncestorIgnore(base, cwd);
  const out: WalkedFile[] = [];
  let truncated = false;
  const walk = async (dir: string, rules: readonly IgnoreRule[]): Promise<void> => {
    if (signal?.aborted) return;
    const here = await readIgnoreFile(dir);
    const active = here.length > 0 ? [...rules, ...here] : rules;
    try {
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
          if (!accept(rel, abs) || isIgnored(abs, false, active)) continue;
          out.push({ abs, rel });
        }
      }
    } finally {
      disposeIgnoreRules(here);
    }
  };
  try {
    if (!startsIgnored(base, baseRules)) await walk(base, baseRules);
  } finally {
    disposeIgnoreRules(baseRules);
  }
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

/** The content of a text file; `binary` and `large` ones (over `MAX_FILE_BYTES`) are not searched. */
async function readText(abs: string): Promise<Buffer | "binary" | "large"> {
  const { size } = await stat(abs);
  if (size > MAX_FILE_BYTES) return "large";
  if (size <= WHOLE_READ_BYTES) {
    const whole = await readFile(abs);
    return looksBinary(whole.subarray(0, BINARY_PROBE_BYTES)) ? "binary" : whole;
  }
  const file = await open(abs, "r");
  try {
    const head = Buffer.alloc(BINARY_PROBE_BYTES);
    const { bytesRead } = await file.read(head, 0, head.length, null);
    const start = head.subarray(0, bytesRead);
    if (looksBinary(start)) return "binary";
    // A short read is not the end of the file, so always ask for the rest.
    return Buffer.concat([start, await file.readFile()]);
  } finally {
    await file.close();
  }
}

/** Reads files in the order they are asked for, starting on the next few meanwhile. */
function createReadAhead(files: readonly WalkedFile[]): (index: number) => ReturnType<typeof readText> {
  const started = new Map<number, ReturnType<typeof readText>>();
  return (index) => {
    for (let i = index; i < Math.min(files.length, index + READ_AHEAD); i++) {
      if (started.has(i)) continue;
      const reading = readText(files[i]!.abs);
      reading.catch(() => {}); // it may never be asked for
      started.set(i, reading);
    }
    const wanted = started.get(index)!;
    started.delete(index);
    return wanted;
  };
}

/** `files` without the ones too large to search. */
async function withoutLarge(files: readonly WalkedFile[]): Promise<WalkedFile[]> {
  const out: WalkedFile[] = [];
  for (let i = 0; i < files.length; i += 64) {
    const some = files.slice(i, i + 64);
    const sizes = await Promise.all(some.map((f) => stat(f.abs).then((s) => s.size, () => Number.POSITIVE_INFINITY)));
    out.push(...some.filter((_, j) => sizes[j]! <= MAX_FILE_BYTES));
  }
  return out;
}

// --- grep -------------------------------------------------------------------

const STOPPED: Record<RegexStop, string> = {
  cancelled: "cancelled",
  budget: "the search ran out of time; simplify the regular expression (no nested repeats like (a+)+) or narrow path/include",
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

/** A long line is shown around its match, not only from its start. */
function windowAroundMatch(line: string, column: number): string {
  if (byteLength(line) <= MAX_HIT_LINE_BYTES) return line;
  if (byteLength(line.slice(0, column)) <= MAX_HIT_LINE_BYTES / 2) return `${sliceBytesStart(line, MAX_HIT_LINE_BYTES)}…`;
  const start = column - 120;
  const shown = sliceBytesStart(line.slice(start), MAX_HIT_LINE_BYTES);
  return `…${shown}${start + shown.length < line.length ? "…" : ""}`;
}

/** Plain-text search: linear, so it runs right here. */
function literalHits(lines: readonly string[], needle: string, caseSensitive: boolean): LineHit[] {
  const wanted = caseSensitive ? needle : needle.toLowerCase();
  const hits: LineHit[] = [];
  lines.forEach((line, i) => {
    const at = (caseSensitive ? line : line.toLowerCase()).indexOf(wanted);
    if (at >= 0) hits.push({ line: i, column: () => at });
  });
  return hits;
}

export function createGrepTool(options: {
  cwd: string;
  /** Time a search may spend matching (a regex, or ripgrep). */
  regexBudgetMs?: number;
  backend?: "builtin" | "auto";
  /** The ripgrep program of the `auto` backend. Default: `rg` on PATH. */
  rgPath?: string;
}): Tool {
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

      let regex: RegExp | undefined;
      const caseSensitive = v.value.caseSensitive ?? true;
      if (v.value.regex === true) {
        if (v.value.pattern.length > MAX_REGEX_PATTERN_CHARS) {
          return errorResult(`Regular expression is too long (max ${MAX_REGEX_PATTERN_CHARS} characters).`);
        }
        try {
          regex = new RegExp(v.value.pattern, caseSensitive ? "" : "i"); // only checked here, never run here
        } catch (e) {
          return errorResult(`Invalid regular expression "${v.value.pattern}": ${errorMessage(e)}`);
        }
      }
      const includeGlob = v.value.include !== undefined ? compileGlob(v.value.include) : undefined;
      const included = (rel: string, abs: string): boolean =>
        includeGlob === undefined ||
        includeGlob(rel) ||
        includeGlob(rel.split("/").pop() ?? rel) ||
        includeGlob(toPosix(relative(options.cwd, abs)));

      let files: WalkedFile[];
      let walkTruncated = false;
      try {
        if (st.isDir) {
          const walked = await walkFiles(base, options.cwd, included, signal);
          files = walked.files;
          walkTruncated = walked.truncated;
        } else {
          if (st.size > MAX_FILE_BYTES) {
            return errorResult(`${base} is too large to search (${st.size} bytes; limit ${MAX_FILE_BYTES}).`);
          }
          const rel = toPosix(v.value.path ?? base.split(sep).pop() ?? base);
          files = included(rel, base) ? [{ abs: base, rel }] : [];
        }
      } finally {
        if (includeGlob) disposeMatcher(includeGlob);
      }

      const context = Math.min(5, Math.max(0, v.value.context ?? 0));
      const outputMode = v.value.output ?? "content";
      const multiline = v.value.multiline === true;

      const budgetMs = options.regexBudgetMs ?? REGEX_BUDGET_MS;
      let rg: RgMatcher | undefined =
        options.backend === "auto" && !multiline
          ? createRgMatcher({
              command: options.rgPath ?? "rg",
              cwd: options.cwd,
              pattern: v.value.pattern,
              isRegex: regex !== undefined,
              caseSensitive,
              budgetMs,
              ...(signal ? { signal } : {}),
            })
          : undefined;
      // ripgrep is handed the files, and has no such limit of its own.
      if (rg && st.isDir) files = await withoutLarge(files);
      const read = createReadAhead(files);
      let rgUsed = false;
      let rgHits = new Map<string, LineHit[]>();
      let rgDone = 0; // files[0..rgDone) have been matched by ripgrep

      const lines: string[] = [];
      let bytes = 0;
      let truncated = false;
      let stopped: RegexStop | undefined;
      let search: RegexSearch | undefined;
      try {
        outer: for (let index = 0; index < files.length; index++) {
          const f = files[index]!;
          if (signal?.aborted) {
            stopped = "cancelled";
            break;
          }
          if (rg && index >= rgDone) {
            const count = rg.chunk(files, index);
            const result = await rg.search(files.slice(index, index + count).map((file) => file.abs));
            if (result === "unavailable") rg = undefined;
            else if (typeof result === "string") {
              stopped = result;
              break;
            } else {
              rgHits = result;
              rgDone = index + count;
              rgUsed = true;
            }
          }
          // A single named file is opened even without a hit: a binary one is reported as such.
          if (rg && st.isDir && !rgHits.has(f.abs)) continue;
          let buf: Awaited<ReturnType<typeof readText>>;
          try {
            buf = await (rg ? readText(f.abs) : read(index));
          } catch (e) {
            if (!st.isDir) return errorResult(`Cannot read ${base}: ${errorMessage(e)}`);
            continue;
          }
          if (typeof buf === "string") {
            if (!st.isDir) return errorResult(`${base} looks like a binary file; grep only searches text.`);
            continue;
          }
          const showPath = st.isDir ? f.rel : f.abs;
          let textLines: string[] | undefined;
          const getLines = (): string[] =>
            (textLines ??= splitLines(buf.toString("utf8")).map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l)));

          let found: LineHit[] | RegexStop;
          if (rg) {
            found = rgHits.get(f.abs) ?? [];
          } else if (regex) {
            search ??= startRegexSearch(regex.source, multiline ? `${regex.flags}m` : regex.flags, budgetMs, signal);
            const direct = search.matchBytes?.(buf, multiline);
            found = direct !== undefined ? await direct : await search.match(getLines(), multiline);
          } else {
            found = grepWasmLiteral(buf, v.value.pattern, caseSensitive) ?? literalHits(getLines(), v.value.pattern, caseSensitive);
          }
          if (typeof found === "string") {
            stopped = found;
            break;
          }
          if (found.length === 0) continue;
          if (textLines !== undefined) {
            found = found.filter((hit) => hit.line < textLines!.length);
            if (found.length === 0) continue;
          }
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
          const fileLines = getLines();
          found = found.filter((hit) => hit.line < fileLines.length);
          if (found.length === 0) continue;
          const matched = new Map(found.map((hit) => [hit.line, hit]));
          let next = 0; // the first line not shown yet
          for (const { line: i } of found) {
            const lo = Math.max(next, i - context);
            const hi = Math.min(fileLines.length - 1, i + context);
            for (let ln = lo; ln <= hi; ln++) {
              next = ln + 1;
              const line = fileLines[ln]!;
              // A line of this window that matches too is shown as a match.
              const hitHere = matched.get(ln);
              const displayLine = hitHere
                ? windowAroundMatch(line, hitHere.column())
                : byteLength(line) > MAX_HIT_LINE_BYTES
                  ? `${sliceBytesStart(line, MAX_HIT_LINE_BYTES)}…`
                  : line;
              const sepChar = hitHere ? ":" : "-";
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
        search?.close();
      }
      const backend = rgUsed && rg ? { backend: "rg" } : {};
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
          ...backend,
        });
      }
      let text = lines.join("\n");
      if (truncated) {
        text += `\n[matches truncated at ${MAX_MATCHES} / ${MAX_MATCH_BYTES} bytes; narrow path/include/pattern]`;
      } else if (walkTruncated) {
        text += `\n[search stopped after ${MAX_WALK_FILES} files; narrow path]`;
      }
      return textResult(text, { path: base, matches: lines.length, truncated: truncated || walkTruncated, ...backend });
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
      let files: WalkedFile[];
      let walkTruncated: boolean;
      try {
        const walked = await walkFiles(base, options.cwd, matches, signal);
        files = walked.files;
        walkTruncated = walked.truncated;
      } finally {
        disposeMatcher(matches);
      }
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
