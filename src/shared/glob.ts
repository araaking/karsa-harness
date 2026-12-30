// The one glob compiler, in linear time. `compileGlob` matches posix paths (`*`, `?`, `**`, character
// classes, `{a,b}`); `compileWildcard` matches any text where `*` is the only special character.
// Uses Blood's `karsa_search.wasm` linear-time NFA when available, with a pure-TS fallback.

import { compileWasmGlob, compileWasmWildcard, type WasmMatcher } from "./search-wasm";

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
function matchGlobOps(ops: readonly GlobOp[], text: string): boolean {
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

export type Matcher = (text: string) => boolean;

/** Case folding of one UTF-16 code unit, as a case-insensitive `RegExp` without the `u` flag does it. */
function foldCase(ch: string): string {
  const upper = ch.toUpperCase();
  if (upper.length !== 1 || (ch.charCodeAt(0) >= 128 && upper.charCodeAt(0) < 128)) return ch;
  return upper;
}

const foldAll = (text: string): string => text.split("").map(foldCase).join("");

function compileWildcardTs(pattern: string, ignoreCase = false): Matcher {
  const fold = ignoreCase ? foldAll : (text: string) => text;
  const ops: GlobOp[] = fold(pattern)
    .split("")
    .map((ch) => (ch === "*" ? { kind: "globstar" } : { kind: "lit", ch }));
  return (text) => matchGlobOps(ops, fold(text));
}

function compileGlobTs(pattern: string): Matcher {
  const alternatives = expandBraces(pattern.replace(/\\/g, "/")).map(compileGlobOps);
  return (text) => alternatives.some((ops) => matchGlobOps(ops, text));
}

/** `*` matches any run of characters, `/` and newlines included; everything else is literal (permission rules). */
export function compileWildcard(pattern: string, ignoreCase = false): Matcher {
  let fallback: Matcher | undefined;
  const getFallback = (text: string) => (fallback ??= compileWildcardTs(pattern, ignoreCase))(text);
  return compileWasmWildcard(pattern, ignoreCase, getFallback) ?? compileWildcardTs(pattern, ignoreCase);
}

/**
 * Plain text, and `*` followed by plain text (`*.log`): most of a `.gitignore`, and far cheaper to
 * compare here than through a call into WASM.
 */
function compileSimple(pattern: string): Matcher | undefined {
  if (!/[*?[{\\]/.test(pattern)) return (text) => text === pattern;
  const tail = /^\*([^*?[{\\/]*)$/.exec(pattern)?.[1];
  return tail === undefined ? undefined : (text) => text.endsWith(tail) && !text.includes("/");
}

/** Compiles a glob (with `{a,b}`) once, for matching against many paths. */
export function compileGlob(pattern: string): Matcher {
  const simple = compileSimple(pattern);
  if (simple) return simple;
  let fallback: Matcher | undefined;
  const getFallback = (text: string) => (fallback ??= compileGlobTs(pattern))(text);
  return compileWasmGlob(pattern, getFallback) ?? compileGlobTs(pattern);
}

/** Releases an underlying WASM handle early when a matcher is no longer needed. */
export function disposeMatcher(matcher: Matcher): void {
  (matcher as WasmMatcher).dispose?.();
}
