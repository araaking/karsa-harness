// Read-only search over the working directory: grep (content), glob (paths), ls (one folder).
// Implemented in-process (no ripgrep/fd dependency): the walk skips .git/node_modules, secret files,
// and .gitignore rules (including ancestors up to the git/project root), binary and oversized files
// are skipped, glob matching is linear-time (no ReDoS), and output is byte-capped.

import { existsSync } from "node:fs";
import { readFile, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Type } from "@sinclair/typebox";
import { isSecretPath } from "../core";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { byteLength, sliceBytesStart, splitLines } from "./truncate";
import { errnoCode, errorMessage, errorResult, looksBinary, resolvePath, textResult, validate } from "./util";

const SKIP_DIRS = new Set([".git", "node_modules", ".karsa", ".hg", ".svn", "dist", "build", "target", ".next"]);
const MAX_FILE_BYTES = 1024 * 1024;
// Output budgets are token budgets: a grep/glob answer is a pointer to refine, not a dump.
const MAX_WALK_FILES = 10_000;
const MAX_MATCHES = 100;
const MAX_MATCH_BYTES = 16 * 1024;
const MAX_HIT_LINE_BYTES = 512;
const MAX_REGEX_LINE_CHARS = 32 * 1024;
const MAX_REGEX_PATTERN_CHARS = 2000;
const MAX_GLOB_RESULTS = 200;
const MAX_LS_LINES = 200;

/** Expand simple non-nested `{a,b}` alternatives into a list of patterns. */
function expandBraces(pattern: string): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];
  const close = pattern.indexOf("}", open + 1);
  if (close === -1 || pattern.slice(open + 1, close).includes("{")) return [pattern];
  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const alts = pattern.slice(open + 1, close).split(",");
  const out: string[] = [];
  for (const alt of alts) {
    for (const rest of expandBraces(suffix)) out.push(prefix + alt + rest);
  }
  return out.length > 0 ? out : [pattern];
}

/** Match a single character class `[abc]`, `[a-z]`, `[!a-z]`, `[^a-z]` against `ch` (`ch !== "/"`). */
function matchCharClass(pattern: string, start: number, ch: string): { matched: boolean; end: number } | undefined {
  let i = start + 1;
  if (i >= pattern.length) return undefined;
  let negate = false;
  if (pattern[i] === "!" || pattern[i] === "^") {
    negate = true;
    i++;
  }
  let matched = false;
  let first = true;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === "]" && !first) {
      return { matched: negate ? !matched : matched, end: i };
    }
    first = false;
    if (c === "\\" && i + 1 < pattern.length) {
      i++;
      if (pattern[i] === ch) matched = true;
      i++;
      continue;
    }
    if (i + 2 < pattern.length && pattern[i + 1] === "-" && pattern[i + 2] !== "]") {
      const lo = c.charCodeAt(0);
      const hi = pattern[i + 2]!.charCodeAt(0);
      const code = ch.charCodeAt(0);
      if (lo <= hi && code >= lo && code <= hi) matched = true;
      i += 3;
      continue;
    }
    if (c === ch) matched = true;
    i++;
  }
  return undefined;
}

type GlobOp =
  | { kind: "lit"; ch: string }
  | { kind: "q" }
  | { kind: "star" }
  | { kind: "globstar" }
  | { kind: "globstarSlash" }
  | { kind: "cls"; pattern: string; start: number };

function compileGlobOps(pattern: string): GlobOp[] {
  const ops: GlobOp[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        while (i + 1 < pattern.length && pattern[i + 1] === "*") i++;
        if (pattern[i + 1] === "/") {
          ops.push({ kind: "globstarSlash" });
          i++;
        } else {
          ops.push({ kind: "globstar" });
        }
      } else {
        ops.push({ kind: "star" });
      }
    } else if (c === "?") {
      ops.push({ kind: "q" });
    } else if (c === "[") {
      const probe = matchCharClass(pattern, i, "a");
      if (probe) {
        ops.push({ kind: "cls", pattern, start: i });
        i = probe.end;
      } else {
        ops.push({ kind: "lit", ch: "[" });
      }
    } else {
      ops.push({ kind: "lit", ch: c });
    }
  }
  return ops;
}

/**
 * Linear-time NFA glob matcher over posix paths (zero RegExp backtracking or SyntaxError).
 * Each `GlobOp` `i` occupies at most 2 NFA states (`2*i` = op entry, `2*i+1` = mid-directory
 * body inside a double-star directory segment before its trailing slash).
 */
function matchGlobSingle(pattern: string, text: string): boolean {
  const ops = compileGlobOps(pattern);
  const accept = ops.length * 2;
  const addEps = (state: number, set: Set<number>): void => {
    if (set.has(state)) return;
    set.add(state);
    if (state === accept || (state & 1) === 1) return;
    const op = ops[state >> 1]!;
    if (op.kind === "star" || op.kind === "globstar" || op.kind === "globstarSlash") {
      addEps(state + 2, set);
    }
  };

  let cur = new Set<number>();
  addEps(0, cur);
  for (let ti = 0; ti < text.length; ti++) {
    const ch = text[ti]!;
    const next = new Set<number>();
    for (const s of cur) {
      if (s === accept) continue;
      const op = ops[s >> 1]!;
      if ((s & 1) === 1) {
        // Inside double-star directory segment: stay on non-slash, or consume slash and re-enter entry.
        if (ch === "/") addEps(s - 1, next);
        else next.add(s);
        continue;
      }
      if (op.kind === "globstar") {
        addEps(s, next);
      } else if (op.kind === "globstarSlash") {
        if (ch === "/") addEps(s, next);
        else next.add(s + 1);
      } else if (op.kind === "star") {
        if (ch !== "/") addEps(s, next);
      } else if (op.kind === "q") {
        if (ch !== "/") addEps(s + 2, next);
      } else if (op.kind === "cls") {
        if (ch !== "/" && matchCharClass(op.pattern, op.start, ch)?.matched) addEps(s + 2, next);
      } else if (op.ch === ch) {
        addEps(s + 2, next);
      }
    }
    if (next.size === 0) return false;
    cur = next;
  }
  return cur.has(accept);
}

export function matchGlob(pattern: string, text: string): boolean {
  const normalized = pattern.replace(/\\/g, "/");
  for (const alt of expandBraces(normalized)) {
    if (matchGlobSingle(alt, text)) return true;
  }
  return false;
}

/** Glob → RegExp over posix-style relative paths. Supports `**`, `*`, `?`, `[...]` and `{a,b}` safely. */
export function globToRegExp(glob: string): RegExp {
  const build = (pat: string): string => {
    let out = "";
    for (let i = 0; i < pat.length; i++) {
      const c = pat[i]!;
      if (c === "*") {
        while (pat[i + 1] === "*" && pat[i + 2] === "*") i++;
        if (pat[i + 1] === "*") {
          while (pat[i + 1] === "*") i++;
          if (pat[i + 1] === "/") {
            out += "(?:.*/)?";
            i++;
          } else {
            out += ".*";
          }
        } else {
          out += "[^/]*";
        }
      } else if (c === "?") {
        out += "[^/]";
      } else if (c === "[") {
        const end = pat.indexOf("]", i + 1);
        if (end === -1) {
          out += "\\[";
        } else {
          let inner = pat.slice(i + 1, end);
          if (inner.startsWith("!")) inner = "^" + inner.slice(1);
          const candidate = `[${inner}]`;
          try {
            new RegExp(candidate);
            out += candidate;
            i = end;
          } catch {
            out += "\\[";
          }
        }
      } else if ("\\^$.|+(){}".includes(c)) {
        out += "\\" + c;
      } else {
        out += c;
      }
    }
    return out;
  };
  const alts = expandBraces(glob.replace(/\\/g, "/")).map(build);
  const src = alts.length === 1 ? `^${alts[0]}$` : `^(?:${alts.join("|")})$`;
  try {
    return new RegExp(src);
  } catch {
    return new RegExp(`^${glob.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);
  }
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

/** A tiny .gitignore subset: comments, dir-only suffix, leading slash anchors, no negations. */
interface IgnoreRule {
  dirAbs: string;
  pattern: string;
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
    rules.push({ dirAbs, pattern, dirOnly, anchored });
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
      if (r.anchored) {
        if (matchGlob(r.pattern, prefix)) return true;
      } else if (!r.pattern.includes("/")) {
        if (matchGlob(r.pattern, parts[i - 1]!)) return true;
      } else if (matchGlob(r.pattern, prefix)) {
        return true;
      }
    }
  }
  return false;
}

interface WalkedFile {
  abs: string;
  rel: string;
}

/** All files under `base` (recursively), honouring skip-dirs, secret files, and .gitignore rules. */
async function walkFiles(
  base: string,
  cwd: string,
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
        if (isSecretPath(e.name)) continue;
        if (isIgnored(abs, false, active)) continue;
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

// --- grep -------------------------------------------------------------------

const grepSchema = Type.Object({
  pattern: Type.String({ minLength: 1, description: "Text (or regex, with regex:true) to search for." }),
  regex: Type.Optional(Type.Boolean({ description: "Treat pattern as a regular expression. Default false (literal)." })),
  caseSensitive: Type.Optional(Type.Boolean({ description: "Default true." })),
  path: Type.Optional(Type.String({ description: "File or folder to search. Default: working directory." })),
  include: Type.Optional(Type.String({ description: "Glob filter for file paths, e.g. \"*.ts\" or \"src/**\"." })),
});

export function createGrepTool(options: { cwd: string }): Tool {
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

      let match: (line: string) => boolean;
      const caseSensitive = v.value.caseSensitive ?? true;
      if (v.value.regex === true) {
        if (v.value.pattern.length > MAX_REGEX_PATTERN_CHARS) {
          return errorResult(`Regular expression is too long (max ${MAX_REGEX_PATTERN_CHARS} characters).`);
        }
        let re: RegExp;
        try {
          re = new RegExp(v.value.pattern, caseSensitive ? "" : "i");
        } catch (e) {
          return errorResult(`Invalid regular expression "${v.value.pattern}": ${errorMessage(e)}`);
        }
        match = (line) => re.test(line.length > MAX_REGEX_LINE_CHARS ? line.slice(0, MAX_REGEX_LINE_CHARS) : line);
      } else if (caseSensitive) {
        match = (line) => line.includes(v.value.pattern);
      } else {
        const needle = v.value.pattern.toLowerCase();
        match = (line) => line.toLowerCase().includes(needle);
      }
      const includeGlob = v.value.include !== undefined ? v.value.include.replace(/\\/g, "/") : undefined;

      let files: WalkedFile[];
      let walkTruncated = false;
      if (st.isDir) {
        const walked = await walkFiles(base, options.cwd, signal);
        files = walked.files;
        walkTruncated = walked.truncated;
      } else {
        if (st.size > MAX_FILE_BYTES) {
          return errorResult(`${base} is too large to search (${st.size} bytes; limit ${MAX_FILE_BYTES}).`);
        }
        let singleBuf: Buffer;
        try {
          singleBuf = await readFile(base);
        } catch (e) {
          return errorResult(`Cannot read ${base}: ${errorMessage(e)}`);
        }
        if (looksBinary(singleBuf)) {
          return errorResult(`${base} looks like a binary file; grep only searches text.`);
        }
        files = [{ abs: base, rel: toPosix(v.value.path ?? base.split(sep).pop() ?? base) }];
      }

      const lines: string[] = [];
      let bytes = 0;
      let truncated = false;
      outer: for (const f of files) {
        if (signal?.aborted) break;
        if (
          includeGlob !== undefined &&
          !matchGlob(includeGlob, f.rel) &&
          !matchGlob(includeGlob, f.rel.split("/").pop() ?? f.rel) &&
          !matchGlob(includeGlob, toPosix(relative(options.cwd, f.abs)))
        ) {
          continue;
        }
        let buf: Buffer;
        try {
          const s = await stat(f.abs);
          if (!s.isFile() || s.size > MAX_FILE_BYTES) continue;
          buf = await readFile(f.abs);
        } catch {
          continue;
        }
        if (looksBinary(buf)) continue;
        const showPath = st.isDir ? f.rel : f.abs;
        const textLines = splitLines(buf.toString("utf8"));
        for (let i = 0; i < textLines.length; i++) {
          const rawLine = textLines[i]!;
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (!match(line)) continue;
          const displayLine =
            byteLength(line) > MAX_HIT_LINE_BYTES ? `${sliceBytesStart(line, MAX_HIT_LINE_BYTES)}…` : line;
          const hit = `${showPath}:${i + 1}: ${displayLine}`;
          const cost = byteLength(hit) + 1;
          if (bytes + cost > MAX_MATCH_BYTES || lines.length >= MAX_MATCHES) {
            truncated = true;
            break outer;
          }
          lines.push(hit);
          bytes += cost;
        }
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
      const { files, truncated: walkTruncated } = await walkFiles(base, options.cwd, signal);
      const hits = files.filter((f) => matchGlob(pattern, f.rel)).map((f) => f.rel);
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
