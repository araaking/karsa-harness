/**
 * Static analysis of bash command strings. This is a convenience guard, not a sandbox: it reads the
 * command text the way a careful human would, and when in doubt it answers "ask".
 */

import { isSecretPath } from "../core";
import {
  wasmChangesNoFile,
  wasmClearsEstop,
  wasmCommandHasPrefix,
  wasmCommandVariants,
  wasmCommandWords,
  wasmExtractPrefix,
  wasmFileWords,
  wasmFolderMoves,
  wasmGitPrintsContent,
  wasmHardDeny,
  wasmIsCompound,
  wasmIsReadOnlyCommand,
  wasmListedOperands,
  wasmMayPrintGitContent,
  wasmMentionsSecretPath,
  wasmReadOnlyOperands,
  wasmRedirectsGit,
  wasmRunsGit,
  wasmSplitSegments,
  wasmTokenize,
  wasmWritingText,
} from "./perms-wasm";
import { isProtected } from "./protected";
import { commandBase, ENV_ASSIGNMENT, unwrapCommand, WRAPPERS } from "./wrappers";

export interface FolderMove {
  cd: boolean;
  to?: string[];
}

/** Commands whose first TWO words identify what is being run (`git status`, `npm test`). */
export const TWO_WORD_COMMANDS: ReadonlySet<string> = new Set([
  "git", "npm", "bun", "pnpm", "yarn", "npx", "bunx", "docker", "cargo", "go", "pip", "uv", "gh",
  "kubectl", "dotnet", "python", "node",
]);

/** Commands that run arbitrary other commands; never offered as a saved prefix (`saved-prefix.ts` knows more). */
export const BLANKET_COMMANDS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "cmd", "powershell", "pwsh", "su", "eval", "source", ".",
  ...WRAPPERS.keys(),
]);


/**
 * A longer command is not analysed (the gate refuses it), which bounds what a check can cost. Linux
 * cannot start one this long anyway: one argument ends at 128 KiB.
 */
export const MAX_CHECKED_COMMAND = 131_072;

/** True when the command contains a shell operator: `;` `|` `&` `>` `<` `$(` backtick or a newline. */
export function isCompound(command: string): boolean {
  return wasmIsCompound(command) ?? isCompoundFallback(command);
}

function isCompoundFallback(command: string): boolean {
  return /[;|&><`\n\r]|\$\(/.test(command);
}

/**
 * Is the backslash at `i` (inside double quotes) an escape? `\"` right before the end of the string or
 * whitespace is read as a Windows path ending in a backslash (`"C:\"`), closing the quote.
 */
function dqEscape(s: string, i: number): boolean {
  const next = s[i + 1] ?? "";
  if (next === '"') {
    const after = s[i + 2];
    return after !== undefined && !/\s/.test(after);
  }
  return /[\\$`]/.test(next);
}

/** Splits into words, honouring simple quotes. Returns null when a quote is left open. */
export function tokenize(command: string): string[] | null {
  const wasm = wasmTokenize(command);
  if (wasm !== undefined) return wasm.value;
  return tokenizeFallback(command);
}

function tokenizeFallback(command: string): string[] | null {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      if (c === "'") q = "";
      else cur += c;
      continue;
    }
    if (q === '"') {
      if (c === '"') q = "";
      else if (c === "\\" && dqEscape(command, i)) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
    } else if (c === "\\" && /[\s"'\\;&|<>$`]/.test(command[i + 1] ?? "")) {
      cur += command[++i];
      inWord = true;
    } else {
      cur += c;
      inWord = true;
    }
  }
  if (q) return null;
  if (inWord) words.push(cur);
  return words;
}

/** The prefix words a saved/explicit prefix rule would hold for this command, or null if none is safe to derive. */
export function extractPrefix(command: string): string[] | null {
  const wasm = wasmExtractPrefix(command);
  if (wasm !== undefined) return wasm.value;
  const words = tokenizeFallback(command);
  if (!words || words.length === 0) return null;
  const first = words[0] as string;
  if (ENV_ASSIGNMENT.test(first)) return null;
  if (BLANKET_COMMANDS.has(first)) return null;
  if (TWO_WORD_COMMANDS.has(first)) {
    const second = words[1];
    if (second === undefined || second.startsWith("-")) return null;
    return [first, second];
  }
  return [first];
}

/** Whole-word prefix match: `git status` matches `git status -s`, not `git statusx`. */
export function prefixMatches(words: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length === 0 || words.length < prefix.length) return false;
  return prefix.every((p, i) => words[i] === p);
}

/** Does this (non-compound) command start with the prefix string? */
export function commandHasPrefix(command: string, prefix: string): boolean {
  const wasm = wasmCommandHasPrefix(command, prefix);
  if (wasm !== undefined) return wasm;
  if (isCompoundFallback(command)) return false;
  const words = tokenizeFallback(command);
  const p = tokenizeFallback(prefix);
  if (!words || !p) return false;
  return prefixMatches(words, p);
}

function looksAbsolute(arg: string): boolean {
  // Any `<letter>:` start counts, including drive-relative `C:secret.txt`.
  return /^[\\/]/.test(arg) || /^[A-Za-z]:/.test(arg) || arg.startsWith("~");
}

function argIsRisky(arg: string): boolean {
  // Compare the arg, its backslash-free form (`\.\./x` is `../x` to a shell) and the value after `=`.
  const forms = new Set<string>([arg, arg.replace(/\\/g, "")]);
  const eq = arg.indexOf("=");
  if (eq >= 0) {
    forms.add(arg.slice(eq + 1));
    forms.add(arg.slice(eq + 1).replace(/\\/g, ""));
  }
  for (const f of forms) {
    if (looksAbsolute(f) || f.includes("..") || isSecretPath(f)) return true;
  }
  // Expansions could produce paths we cannot see.
  if (/[$%[{]/.test(arg)) return true;
  // A glob segment that starts with a dot can expand to `..`.
  if (/[*?]/.test(arg) && arg.split(/[\\/]/).some((seg) => seg.startsWith(".") && /[*?]/.test(seg))) return true;
  return false;
}

/**
 * Is there a glob metacharacter (`*` `?`) outside quotes and escapes? The shell would expand it into
 * file names the static text does not show (`cat id_*`, `cat server.k*`). Quoted ones (a grep
 * pattern, `"a.*b"`) are literal and fine.
 */
function hasUnquotedGlob(command: string): boolean {
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      if (c === "'") q = "";
    } else if (q === '"') {
      if (c === "\\") i++;
      else if (c === '"') q = "";
    } else if (c === "\\") {
      i++;
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === "*" || c === "?") {
      return true;
    }
  }
  return false;
}

/**
 * The options of one command that the built-in allow knows, spelled out in full. Everything else asks:
 * GNU tools and git take abbreviations and grow new flags, so a list of bad ones is never complete.
 */
interface Options {
  /** Short letters that take no value. */
  short: string;
  /** Short letters that take one, attached or as the next word. */
  valued?: string;
  /** Long options; a value after `=` is fine. */
  long: ReadonlySet<string>;
  /** Long options whose value may also be the next word. */
  longValued?: ReadonlySet<string>;
  /** `-20`. */
  count?: boolean;
}

const names = (list: string): ReadonlySet<string> => new Set(list.split(" "));

/**
 * Left out on purpose: recursion (`grep -r`, `-d`), link following (`ls -L`, `rg -L`), endless output
 * (`tail -f`), programs to run (`rg --pre`, `-z`), file lists (`wc --files0-from`) and hidden or
 * ignored files (`rg --hidden`, `-u`, `--no-ignore`).
 */
const SINGLE_COMMANDS: ReadonlyMap<string, Options> = new Map<string, Options>([
  ["pwd", { short: "LP", long: names("--logical --physical") }],
  ["which", { short: "as", long: names("--all") }],
  ["cat", { short: "AbeEnstTuv", long: names("--show-all --number-nonblank --show-ends --number --squeeze-blank --show-tabs --show-nonprinting") }],
  ["ls", {
    short: "1aAbBcCdfFgGhiklmnNopqQrRsStuUvxXZ",
    long: names(
      "--all --almost-all --author --escape --block-size --ignore-backups --classify --file-type --format --full-time " +
        "--group-directories-first --no-group --human-readable --si --hide --indicator-style --inode --ignore --numeric-uid-gid " +
        "--literal --hide-control-chars --show-control-chars --quote-name --quoting-style --reverse --recursive --size --sort " +
        "--time --time-style --tabsize --width --color --context --zero --dired --directory --hyperlink --kibibytes",
    ),
  }],
  ["head", { short: "qvz", valued: "nc", count: true, long: names("--quiet --silent --verbose --zero-terminated"), longValued: names("--lines --bytes") }],
  ["tail", { short: "qv", valued: "nc", count: true, long: names("--quiet --silent --verbose"), longValued: names("--lines --bytes") }],
  ["wc", { short: "cmlwL", long: names("--bytes --chars --lines --words --max-line-length --total") }],
  ["grep", {
    short: "nilLcvwxEFGPohHsqbIa",
    valued: "ABCmef",
    count: true,
    long: names(
      "--line-number --ignore-case --files-with-matches --files-without-match --count --invert-match --word-regexp " +
        "--line-regexp --extended-regexp --fixed-strings --basic-regexp --perl-regexp --only-matching --no-filename " +
        "--with-filename --no-messages --quiet --silent --byte-offset --color --colour --text",
    ),
    longValued: names("--after-context --before-context --context --max-count --regexp --file"),
  }],
  ["rg", {
    short: "0abcFHiIlnNopPqsSUvwx",
    valued: "ABCeEfgjmMrtTd",
    long: names(
      "--line-number --no-line-number --ignore-case --smart-case --case-sensitive --files-with-matches --files-without-match " +
        "--count --count-matches --invert-match --word-regexp --line-regexp --fixed-strings --only-matching --with-filename " +
        "--no-filename --heading --no-heading --column --no-column --trim --json --vimgrep --stats --pcre2 --multiline " +
        "--multiline-dotall --no-messages --null --passthru --byte-offset --crlf --no-config --quiet --pretty --text",
    ),
    longValued: names(
      "--after-context --before-context --context --max-count --regexp --file --glob --iglob --type --type-not --max-depth " +
        "--sort --sortr --color --colors --max-columns --replace --encoding --threads --engine --context-separator",
    ),
  }],
]);

interface Words {
  /** Option names seen, e.g. `-e`, `--file`. */
  seen: ReadonlySet<string>;
  positionals: string[];
  /** Values that may name a file: `--name=value`, `-f value` and `--file value`. */
  values: string[];
}

/**
 * A value given as its own word that starts with `-` (numbers aside) may be read as an option, or make
 * an option disappear into a value (`git diff --since --stat` prints the whole patch): ask.
 */
function looksLikeOption(word: string | undefined): boolean {
  return word !== undefined && word.startsWith("-") && !/^-\d*$/.test(word);
}

/** Splits a command's arguments by its option list; undefined when one of them is not on it. */
function parseWords(args: readonly string[], options: Options): Words | undefined {
  const seen = new Set<string>();
  const positionals: string[] = [];
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      const takesNext = options.longValued?.has(name) === true;
      if (!takesNext && !options.long.has(name)) return undefined;
      seen.add(name);
      if (eq >= 0) values.push(a.slice(eq + 1));
      else if (takesNext) {
        if (looksLikeOption(args[i + 1])) return undefined;
        const value = args[++i] ?? "";
        if (name === "--file") values.push(value);
      }
    } else if (a.length > 1 && a.startsWith("-")) {
      if (options.count && /^-\d+$/.test(a)) continue;
      for (let j = 1; j < a.length; j++) {
        const letter = a[j] as string;
        if (options.valued?.includes(letter)) {
          if (j + 1 === a.length && looksLikeOption(args[i + 1])) return undefined;
          const value = j + 1 < a.length ? a.slice(j + 1) : (args[++i] ?? "");
          seen.add(`-${letter}`);
          if (letter === "f") values.push(value);
          break;
        }
        if (!options.short.includes(letter)) return undefined;
        seen.add(`-${letter}`);
      }
    } else {
      positionals.push(a);
    }
  }
  return { seen, positionals, values };
}

/** A word that names a file rather than a directory: no trailing slash, and an extension on its last segment. */
function looksLikeFileOperand(word: string): boolean {
  if (/[\\/]$/.test(word)) return false;
  const last = word.split(/[\\/]/).pop() ?? "";
  return last !== "." && last !== ".." && /^[^.].*\.[A-Za-z0-9]+$|^\.[^.]+\.[A-Za-z0-9]+$/.test(last);
}

/** `git show|log|diff rev:path` reads a file out of history; a secret or protected path there is as bad as `cat`. */
function gitObjectPathRisky(args: readonly string[]): boolean {
  for (const a of args) {
    if (a.startsWith("-")) continue;
    const m = /^(?:[^:]*:(?:[0-3]:)?|:[0-3]:|:)(.+)$/.exec(a);
    const path = m?.[1];
    if (path === undefined) continue;
    if (isSecretPath(path) || isProtected(path)) return true;
  }
  return false;
}

/** What a command on the built-in list reads. */
interface ReadOnly {
  /** Words that may name a file or folder it reads; the gate follows links from them. */
  operands: string[];
  /** A git command whose output can hold the contents of tracked files. */
  printsContent: boolean;
}

/** `grep`, `cat`, `ls` and the other single commands. */
function readSingle(name: string, args: readonly string[]): ReadOnly | undefined {
  const options = SINGLE_COMMANDS.get(name);
  const words = options && parseWords(args, options);
  if (!words) return undefined;
  const { seen, positionals, values } = words;
  const read = (files: readonly string[]): ReadOnly => ({ operands: [...files, ...values], printsContent: false });
  if (name === "which") return read([]); // names looked up on PATH; no file is read
  // `tail +f` and `+1f` are the old spelling of `-f`.
  if (name === "tail" && positionals.some((p) => p.startsWith("+") && !/^\+\d+[bcl]?$/.test(p))) return undefined;
  if (name !== "grep" && name !== "rg") return read(positionals);
  const patternGiven = ["-e", "-f", "--regexp", "--file"].some((f) => seen.has(f));
  const files = patternGiven ? positionals : positionals.slice(1);
  // `rg` searches folders recursively and silently skips what its ignore rules cover, so it needs files.
  if (name === "rg" && (files.length === 0 || !files.every(looksLikeFileOperand))) return undefined;
  return read(files);
}

/** Options of `git diff|log|show` that put file contents in the output. */
const GIT_PATCH = names("--patch --unified --patch-with-stat --patch-with-raw --cc --diff-merges --binary --word-diff --color-words --function-context --check");
/** Options that replace the contents with names and counts. */
const GIT_SUMMARY = names("--stat --numstat --shortstat --dirstat --summary --name-only --name-status --raw --compact-summary --no-patch --quiet");
/** Options that choose or format commits and lines, and add no contents by themselves. */
const GIT_HISTORY = names(
  "--cached --staged --merge-base --color --no-color --color-moved --oneline --graph --decorate --no-decorate --abbrev " +
    "--abbrev-commit --no-abbrev-commit --pretty --format --date --relative-date --max-count --skip --since --until --after " +
    "--before --author --committer --grep --regexp-ignore-case --invert-grep --all-match --all --branches --tags --remotes " +
    "--reverse --first-parent --merges --no-merges --min-parents --max-parents --no-walk --follow --full-diff --topo-order " +
    "--date-order --author-date-order --left-right --cherry-pick --diff-filter --diff-algorithm --histogram --patience " +
    "--minimal --ignore-space-change --ignore-all-space --ignore-blank-lines --ignore-space-at-eol --ignore-cr-at-eol " +
    "--no-renames --find-renames --relative --no-prefix --exit-code --no-ext-diff --no-textconv --stat-width " +
    "--stat-name-width --stat-count",
);
/** The ones that take the next word as their value when it is not attached. */
const GIT_VALUED = names(
  "-n --max-count --skip --since --until --after --before --author --committer --grep --date --min-parents " +
    "--max-parents --diff-filter --diff-algorithm --stat-width --stat-name-width --stat-count",
);
const GIT_STATUS = names(
  "--short --branch --porcelain --long --untracked-files --ignored --renames --no-renames --ahead-behind --no-ahead-behind " +
    "--show-stash --column --no-column --ignore-submodules --null",
);
/** `HEAD`, `HEAD~2`, `HEAD^`: always a commit, never the hash of a file. */
const HEAD_REVISION = /^HEAD(?:[~^]\d*)*$/;
/** `rev:path`. A leading colon is something else (`:/text` searches commits, `:(…)` is a pathspec). */
const REVISION_PATH = /^[^:]+:./;

function readGit(sub: string, args: readonly string[]): ReadOnly | undefined {
  const status = sub === "status";
  const operands: string[] = [];
  /** Words before `--` that are not options: revisions, `rev:path` or paths. */
  const revisions: string[] = [];
  let patch = false;
  let summary = false;
  let dashDash = false;
  for (const [i, a] of args.entries()) {
    if (!dashDash && GIT_VALUED.has(a) && looksLikeOption(args[i + 1])) return undefined;
    if (dashDash || !a.startsWith("-")) {
      operands.push(a);
      if (!dashDash) revisions.push(a);
    } else if (a === "--") {
      dashDash = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a : a.slice(0, eq);
      if (eq >= 0) operands.push(a.slice(eq + 1));
      if (status) {
        if (name === "--verbose") patch = true;
        else if (!GIT_STATUS.has(name)) return undefined;
      } else if (GIT_PATCH.has(name)) patch = true;
      else if (GIT_SUMMARY.has(name)) summary = true;
      else if (!GIT_HISTORY.has(name)) return undefined;
    } else if (status) {
      if (!/^-(?:[sbvz]+|u(?:no|normal|all)?)$/.test(a)) return undefined;
      if (/^-[sbz]*v/.test(a)) patch = true; // `status -v` prints the staged diff
    } else if (/^-(?:[pucmW]|U\d*)$/.test(a)) patch = true;
    else if (a === "-s") summary = true;
    else if (!/^-(?:[bwRaiEz]|[Mn]\d*|\d+)$/.test(a)) return undefined;
  }
  let printsContent = patch;
  // A diff of two `rev:folder` words prints every file under them, so `diff` has no path exception.
  if (sub === "diff") printsContent = patch || !summary;
  if (sub === "show") {
    // `show` prints a file's blob whatever the options say: only named files, or surely commits, pass.
    const namedFiles = !dashDash && revisions.length > 0 && revisions.every((r) => REVISION_PATH.test(r));
    const commitSummary = summary && !patch && revisions.every((r) => HEAD_REVISION.test(r));
    printsContent = !namedFiles && !commitSummary;
  }
  return { operands, printsContent };
}

/**
 * Does the shell read other words than `tokenize` does? It drops a backslash before an ordinary
 * character (`-\r` is `-r`), keeps a double-quoted string open at a `\"` that `tokenize` takes for the
 * end of a Windows path, and separates words at space and tab only.
 */
function shellReadsOtherWords(command: string): boolean {
  if (/[^\S \t]/.test(command)) return true;
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      if (c === "'") q = "";
    } else if (c === "\\") {
      const next = command[i + 1] ?? "";
      if (q === "") {
        if (!/^[ \t"'\\;&|<>$`]$/.test(next)) return true;
        i++;
      } else if (/^["\\$`]$/.test(next)) {
        if (next === '"' && !dqEscape(command, i)) return true;
        i++;
      }
    } else if (q === '"') {
      if (c === '"') q = "";
    } else if (c === "'" || c === '"') {
      q = c;
    }
  }
  return false;
}

/** A command and options the built-in list knows, before its arguments are judged. */
function listed(command: string): (ReadOnly & { args: string[] }) | undefined {
  if (isCompoundFallback(command) || hasUnquotedGlob(command) || shellReadsOtherWords(command)) return undefined;
  const words = tokenizeFallback(command);
  if (!words || words.length === 0) return undefined;
  const first = words[0] as string;
  let args = words.slice(1);
  let read: ReadOnly | undefined;
  if (first === "git") {
    const sub = words[1] ?? "";
    if (sub !== "status" && sub !== "diff" && sub !== "log" && sub !== "show") return undefined;
    args = words.slice(2);
    if (sub !== "status" && gitObjectPathRisky(args)) return undefined;
    read = readGit(sub, args);
  } else {
    read = readSingle(first, args);
  }
  return read && { ...read, args };
}

/** Undefined: not on the built-in list (compound, an unknown option, a risky argument, …). */
function readOnly(command: string): ReadOnly | undefined {
  const read = listed(command);
  return read && !read.args.some(argIsRisky) ? read : undefined;
}

/**
 * Built-in read-only allow list, judged on the text alone. The gate additionally checks where the
 * operands lead and, for `gitPrintsContent`, what the repository tracks.
 */
export function isReadOnlyCommand(command: string): boolean {
  return wasmIsReadOnlyCommand(command) ?? readOnly(command) !== undefined;
}

/** The words a command on the built-in list may read as files; undefined when it is not on the list. */
export function readOnlyOperands(command: string): string[] | undefined {
  const wasm = wasmReadOnlyOperands(command);
  if (wasm !== undefined) return wasm.value;
  return readOnly(command)?.operands;
}

/** The same words for any command the list knows by name and options, risky arguments included. */
export function listedOperands(command: string): string[] | undefined {
  const wasm = wasmListedOperands(command);
  if (wasm !== undefined) return wasm.value;
  return listed(command)?.operands;
}

/** Commands that only print what they read: no option, and no file name a pattern turns into one, makes them write. */
const PURE_READERS: ReadonlySet<string> = names("cat head tail wc ls du cmp diff stat realpath readlink basename dirname grep");
/** Other commands that change no file unless redirected (the pure readers and the built-in list aside). */
const CHANGES_NOTHING: ReadonlySet<string> = names("cd echo printf test [ [[ true false find rg git");
/** Arguments with which one of them does change files or run a program. */
const UNLESS: ReadonlyMap<string, RegExp> = new Map([
  ["find", /^-(?:delete|exec|execdir|ok|okdir|fls|fprint0?|fprintf)$/],
  ["rg", /^--(?:pre|hostname-bin)(?:=|$)/],
]);
/** Commands with such arguments: nothing the shell has yet to expand may become one of them. */
const NEEDS_LITERAL_WORDS: ReadonlySet<string> = names("find rg git test [ [[ printf");
/** `if [ -d x ]; then ls`: a shell keyword before a command is not the command. */
const LEADING_KEYWORDS = /^(?:(?:if|then|elif|else|while|until|do|!)(?:[ \t]+|$))+|^(?:fi|done)$/;
/** `2>&1`, `>/dev/null`: redirections that write no file. */
const NO_FILE_REDIRECT = /\d?>&\d(?![^\s;&|()])|(?:\d|&)?>>?\s*\/dev\/null(?![^\s;&|()])/g;

/**
 * Does every part of this command line leave the working files as they are? Stricter than "not on a
 * list of writers": anything unknown counts as writing. Where the words lead is not judged here.
 */
export function changesNoFile(command: string): boolean {
  return wasmChangesNoFile(command) ?? changesNoFileFallback(command);
}

function changesNoFileFallback(command: string): boolean {
  // Judged for the whole line: a substitution is split off from the command it feeds.
  const expands = /[$`{]/.test(command);
  return splitSegmentsFallback(joinLines(command).replace(NO_FILE_REDIRECT, " ")).every((part) => {
    const segment = part.replace(LEADING_KEYWORDS, "");
    if (segment === "") return true;
    if (expands && NEEDS_LITERAL_WORDS.has(tokenizeFallback(segment)?.[0] ?? "")) return false;
    if (listed(segment) !== undefined) return true;
    if (isCompoundFallback(segment)) return false; // a redirect
    const [first, ...args] = tokenizeFallback(segment) ?? [];
    if (first !== undefined && PURE_READERS.has(first)) return true;
    if (hasUnquotedGlob(segment) || shellReadsOtherWords(segment)) return false;
    if (first === undefined || !CHANGES_NOTHING.has(first)) return false;
    // Of git only what records the files as they are; an option before the subcommand asks.
    if (first === "git") return args[0] === "add" || args[0] === "commit";
    const unless = UNLESS.get(first);
    return !unless || !args.some((a) => unless.test(a));
  });
}

/** A file name on a heredoc line: plain, or quoted with nothing in it for the shell to expand. */
const PLAIN_WORD = String.raw`(?:[\w./~@%+,=:-]+|'[^'\n]*'|"[^"$\\\n\x60]*")`;
/** `[mkdir -p d &&] cat > file <<'EOF'` and the `tee` spelling: nothing on the line runs what follows. */
const HEREDOC_TO_FILE = new RegExp(
  String.raw`^[ \t]*(?:(?:mkdir(?:[ \t]+-p)?|cd)[ \t]+${PLAIN_WORD}[ \t]*&&[ \t]*)*` +
    String.raw`(?:cat|tee)(?:[ \t]+${PLAIN_WORD}|[ \t]*>>?[ \t]*${PLAIN_WORD})*` +
    String.raw`[ \t]*<<(-?)[ \t]*(['"]?)([A-Za-z_]\w*)\2(?:[ \t]*>>?[ \t]*${PLAIN_WORD})*[ \t]*$`,
);
const MAX_HEREDOC_LINE = 4096;

/**
 * The command without the bodies of heredocs that only go into a file: text nothing runs, so what it
 * mentions is not written to. Only statements of that shape at the start count, and only when nothing
 * after them could run the file; in every other case each line is kept.
 */
function withoutFileHeredocs(command: string): string {
  const lines = command.split("\n");
  const headers: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    const header = line.length <= MAX_HEREDOC_LINE ? HEREDOC_TO_FILE.exec(line) : null;
    if (!header) break;
    const [, dash, quote, delimiter] = header;
    let end = i + 1;
    for (; end < lines.length; end++) {
      const body = lines[end] as string;
      if ((dash ? body.replace(/^\t+/, "") : body) === delimiter) break;
      if (!quote && /[$`\\]/.test(body)) return command; // the shell expands this one
    }
    if (end === lines.length) return command; // never closed
    headers.push(line);
    i = end + 1;
  }
  if (headers.length === 0) return command;
  const rest = lines.slice(i).join("\n");
  return changesNoFileFallback(rest) ? [...headers, rest].join("\n") : command;
}

/** A `tar` or `rsync` statement. */
const EXCLUDING = /((?:^|[;&|\n])[ \t]*(?:tar|rsync)(?=[ \t]))([^;&|<>\n]*)/g;
/** Its `--exclude`: a name to leave out, never one that is written. */
const EXCLUDED = /(?<=[ \t])--exclude(?:-dir)?(?:=|[ \t]+)(?:'[^'\n]*'|"[^"$`\\\n]*"|[^\s'"$`\\]+)/g;

/** The part of a command whose words may be written to. */
export function writingText(command: string): string {
  return wasmWritingText(command) ?? withoutFileHeredocs(command).replace(EXCLUDING, (_, head: string, args: string) => head + args.replace(EXCLUDED, ""));
}

/** A git command on the built-in list whose output can hold the contents of tracked files. */
export function gitPrintsContent(command: string): boolean {
  return wasmGitPrintsContent(command) ?? readOnly(command)?.printsContent === true;
}

// ---------------------------------------------------------------------------------------------
// Segments and hard deny
// ---------------------------------------------------------------------------------------------

/** Quote-aware split at command separators. `uncertain` means a quote or substitution confused the scan. */
function splitSegmentsScan(command: string): { segments: string[]; uncertain: boolean } {
  const out: string[] = [];
  let cur = "";
  let q: "" | "'" | '"' = "";
  let uncertain = false;
  const flush = (): void => {
    if (cur.trim()) out.push(cur.trim());
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      cur += c;
      if (c === "'") q = "";
      continue;
    }
    if (q === '"') {
      if (c === "\\" && dqEscape(command, i)) {
        cur += c + command[++i];
      } else if (c === '"') {
        cur += c;
        q = "";
      } else if (c === "`" || (c === "$" && command[i + 1] === "(")) {
        uncertain = true;
        flush();
        q = "";
        if (c === "$") i++;
      } else {
        cur += c;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
    } else if (c === "\\" && /[;&|<>"'\\`$()]/.test(command[i + 1] ?? "")) {
      cur += c + command[++i];
    } else if (c === "$" && command[i + 1] === "(") {
      flush();
      i++;
    } else if (/[;&|\n\r`()]/.test(c)) {
      flush();
    } else {
      cur += c;
    }
  }
  if (q) uncertain = true;
  flush();
  return { segments: out, uncertain };
}

/** Command segments (text between separators). Falls back to a quote-blind split when the scan is unsure. */
export function splitSegments(command: string): string[] {
  return wasmSplitSegments(command) ?? splitSegmentsFallback(command);
}

function splitSegmentsFallback(command: string): string[] {
  const { segments, uncertain } = splitSegmentsScan(command);
  if (!uncertain) return segments;
  const naive = command
    .split(/[;&|\n\r`()]|\$\(/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set([...segments, ...naive])];
}

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "ash", "mksh", "cmd", "powershell", "pwsh"]);
const FIND_EXEC: ReadonlySet<string> = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
/** `find` tests that narrow what it acts on; without one, `-delete` / `-exec` reach everything under the start path. */
const FIND_NARROWING: ReadonlySet<string> = new Set([
  "-name", "-iname", "-path", "-ipath", "-wholename", "-regex", "-iregex", "-newer", "-mtime", "-mmin", "-atime", "-amin",
  "-ctime", "-cmin", "-size", "-empty", "-user", "-group", "-perm", "-lname",
]);
const MAX_NESTING = 4;

/** The start paths of a `find` argument list (they come before the first test or action). */
function findStarts(args: readonly string[]): string[] {
  let i = 0;
  while (/^-[HLPO]/.test(args[i] ?? "") || args[i] === "-D") i += args[i] === "-D" ? 2 : 1;
  const starts: string[] = [];
  for (; i < args.length && !/^[-(!,]/.test(args[i] as string); i++) starts.push(args[i] as string);
  return starts;
}

/** The commands a `find` would run; `{}` stands for the start paths when nothing narrows the search. */
function findCommands(args: readonly string[]): string[][] {
  const narrowed = args.some((a) => FIND_NARROWING.has(a));
  const starts = findStarts(args);
  const out: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    if (!FIND_EXEC.has(args[i] as string)) continue;
    let end = i + 1;
    while (end < args.length && args[end] !== ";" && args[end] !== "+") end++;
    const argv = args.slice(i + 1, end);
    out.push(argv);
    if (!narrowed && argv.includes("{}")) out.push([...argv.filter((a) => a !== "{}"), ...starts]);
    i = end;
  }
  return out;
}

interface Reachable {
  /** The command and every command string it hands to a shell (`sh -c`, `eval`, `watch`, …). */
  texts: string[];
  /** Every command line that would run, wrappers removed. */
  argvs: string[][];
}

function reachable(command: string): Reachable {
  const texts = new Set<string>();
  const argvs: string[][] = [];
  const addText = (text: string, depth: number): void => {
    if (depth > MAX_NESTING || texts.has(text)) return;
    texts.add(text);
    for (const segment of splitSegmentsFallback(text)) addArgv(tokenizeFallback(segment) ?? segment.split(/\s+/).filter(Boolean), depth);
  };
  const addArgv = (raw: readonly string[], depth: number): void => {
    const { words, wrappers, payloads } = unwrapCommand(raw);
    for (const payload of payloads) addText(payload, depth + 1);
    if (words.length === 0) return;
    argvs.push(words);
    // `xargs` appends its input, so `xargs rm` runs `rm <something>`.
    if (wrappers.includes("xargs")) argvs.push([...words, "{}"]);
    const name = commandBase(words[0] as string);
    const args = words.slice(1);
    if (name === "eval") {
      addText(args.join(" "), depth + 1);
    } else if (SHELLS.has(name)) {
      const i = args.findIndex((a) => /^(-[a-z]*c|\/c|\/k|-command)$/i.test(a));
      if (i >= 0) {
        const rest = args.slice(i + 1);
        for (const inner of [rest.join(" "), ...rest]) addText(inner, depth + 1);
      }
      // `bash <<< 'cmd'`: the here-string is the script.
      const here = args.findIndex((a) => a.startsWith("<<<"));
      if (here >= 0) addText([args[here]!.slice(3), ...args.slice(here + 1)].join(" "), depth + 1);
    } else if (name === "find" && depth < MAX_NESTING) {
      for (const argv of findCommands(args)) addArgv(argv, depth + 1);
    }
  };
  addText(command, 0);
  return { texts: [...texts], argvs };
}

/** Options of `git` itself (before the subcommand) that take the next word. */
const GIT_GLOBAL_VALUED = names("-C -c --git-dir --work-tree --namespace --exec-path --super-prefix --config-env --attr-source");
/** Subcommands, beyond the four the built-in list reads, whose output holds file contents. */
const GIT_PRINTERS = names(
  "grep blame annotate cat-file format-patch diff-tree diff-index diff-files difftool range-diff whatchanged " +
    "fast-export archive checkout-index",
);
/** Subcommands that print hunks only when asked to. */
const GIT_ASKED = names("add checkout restore reset commit stash reflog");
const PATCH_ASKED = /^(?:-[a-z]*p[a-z]*|--patch|--unified.*|-U\d*)$/;

/** The subcommand of a `git …` argument list, its arguments, the `-C` folders and whether `-c` defines an alias. */
function gitParts(argv: readonly string[]): { sub: string; args: string[]; folders: string[]; aliased: boolean } {
  const folders: string[] = [];
  let aliased = false;
  let i = 1;
  for (; argv[i]?.startsWith("-"); i += GIT_GLOBAL_VALUED.has(argv[i] as string) ? 2 : 1) {
    if (argv[i] === "-C") folders.push(argv[i + 1] ?? "");
    if (argv[i] === "-c" && /^alias\./i.test(argv[i + 1] ?? "")) aliased = true;
  }
  return { sub: (argv[i] ?? "").split(/[<>]/)[0] as string, args: argv.slice(i + 1), folders, aliased };
}

function gitArgvMayPrint(argv: readonly string[]): boolean {
  const { sub, args, aliased } = gitParts(argv);
  if (aliased || GIT_PRINTERS.has(sub)) return true;
  if (GIT_ASKED.has(sub)) return args.some((a) => PATCH_ASKED.test(a));
  if (sub !== "diff" && sub !== "show" && sub !== "log" && sub !== "status") return false;
  const read = readGit(sub, args);
  if (read) return read.printsContent;
  // An option the list does not know: `diff` and `show` print anyway, `log` and `status` only when asked.
  if (sub === "diff" || sub === "show") return true;
  const asks = sub === "status" ? /^-(?:[a-z]*v|-verbose)/ : /^-(?:[pucmLU]|-(?:patch|unified|cc|diff-merges|word-diff|color-words|binary|remerge-diff))/;
  return args.some((a) => asks.test(a));
}

/** The commands as bash joins them: a backslash before a line break continues the line. */
const joinLines = (command: string): string => command.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, "$1");

/**
 * Might any git this command runs, however it is spelled or wrapped, print the contents of tracked
 * files? Broader than `gitPrintsContent` on purpose: it guards the allows that cover any spelling.
 */
export function mayPrintGitContent(command: string): boolean {
  return wasmMayPrintGitContent(command) ?? reachable(joinLines(command)).argvs.some((argv) => commandBase(argv[0] as string) === "git" && gitArgvMayPrint(argv));
}

/** Does the command point git at another repository than the folder it runs in? */
export function redirectsGit(command: string): boolean {
  const wasm = wasmRedirectsGit(command);
  if (wasm !== undefined) return wasm;
  const variables = /\bGIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|OBJECT_DIRECTORY|ALTERNATE_\w+|CONFIG\w*)=/;
  const options = /--git-dir|--work-tree|\benv\b[^;&|\n]*\s(?:-C|--chdir)/;
  return variables.test(command) || options.test(command) || /core\.worktree/i.test(command);
}

/** Where a command line moves (`cd`, `git -C`), in order; `to` is absent when that cannot be told statically. */
export function folderMoves(command: string): FolderMove[] {
  const wasm = wasmFolderMoves(command);
  if (wasm !== undefined) return wasm;
  const moves: FolderMove[] = [];
  for (const argv of reachable(joinLines(command)).argvs) {
    const name = commandBase(argv[0] as string);
    const cd = name === "cd" || name === "pushd";
    const to = cd ? [argv.slice(1).find((a) => !/^-./.test(a)) ?? ""] : name === "git" ? gitParts(argv).folders : [];
    if (to.length === 0) continue;
    // The home folder, `cd -` and anything the shell has yet to expand.
    const unknown = to.some((t) => t === "" || t === "-" || /[$`~*?[{\\]/.test(t));
    moves.push({ cd, ...(unknown ? {} : { to }) });
  }
  return moves;
}

/** Every word that could name a file, as typed and as the shell reads it, inside wrappers and payloads too. */
export function fileWords(command: string): string[] {
  const wasm = wasmFileWords(command);
  if (wasm !== undefined) return wasm;
  const words = [...commandWordsFallback(command), ...reachable(joinLines(command)).argvs.flat(), ...(listed(command)?.operands ?? [])];
  return words.flatMap((w) => (w.includes("\\") ? [w, w.replace(/\\(.)/g, "$1")] : [w]));
}

/** Each segment of a command, plus every command it would really run (wrappers removed); used to match deny rules. */
export function commandVariants(command: string): string[] {
  const wasm = wasmCommandVariants(command);
  if (wasm !== undefined) return wasm;
  const { texts, argvs } = reachable(command);
  const out = new Set<string>([command.trim()]);
  for (const text of texts) {
    out.add(text.trim());
    for (const segment of splitSegmentsFallback(text)) out.add(segment);
  }
  for (const argv of argvs) out.add(argv.join(" "));
  return [...out];
}

/** Does anything this command would run go through `git`? */
export function runsGit(command: string): boolean {
  return wasmRunsGit(command) ?? reachable(command).argvs.some((argv) => commandBase(argv[0] as string) === "git");
}

/** `estop resume`, options between the two included. */
const ESTOP_RESUME = /\bestop(?:\s+-\S+(?:\s+[^\s;&|<>-]\S*)?)*\s+resume\b/;

/**
 * Would this command lift the emergency stop (`estop resume`), or change its state file? Judged on the
 * text with quotes and backslashes removed, so a command string handed to `sh -c`, `script -c`, `eval` or
 * a pipe counts without knowing each wrapper. Words further apart count only where Karsa is named, so
 * another project's own "estop" stays usable. A command that only reads or prints is not one.
 */
export function clearsEstop(command: string): boolean {
  const wasm = wasmClearsEstop(command);
  if (wasm !== undefined) return wasm;
  const flat = joinLines(command).replace(/["'\\]/g, "").toLowerCase();
  const karsa = flat.includes("karsa") && flat.includes("estop");
  // `echo resume | xargs karsa estop`, `karsa estop $word`.
  const lifts = ESTOP_RESUME.test(flat) || (karsa && /\bresume\b|\bestop\b[^\n;&|]*[$`]/.test(flat));
  return (lifts || (karsa && flat.includes("estop.json"))) && !changesNoFileFallback(command);
}

/**
 * Secret-looking files, by base name (case-insensitive). They never ride on the built-in allows.
 * Convenience guard only: recursive or glob reads (`grep -r x .`, `cat *`) can still reach them.
 */
export { isSecretPath };

const HOME_VAR = String.raw`(?:~|\$home|\$\{home\}|\$env:userprofile|\$userprofile|\$\{userprofile\}|%userprofile%)`;
const DRIVE_ROOT_RE = /^(?:[a-z]:[\\/]*\*?|\\+\*?)$/i;
const HOME_RE = new RegExp(String.raw`^${HOME_VAR}(?:[\\/]+\*?)?$`, "i");
/** Roots a recursive forced `rm` must never wipe: /, ~, $HOME, $USERPROFILE, MSYS (/c) and Windows (C:\) drive roots. */
const ROOT_RE = /^(?:\/+\*?|\/[a-z]\/*\*?)$/i;
function isRootTarget(t: string): boolean {
  return ROOT_RE.test(t) || DRIVE_ROOT_RE.test(t) || HOME_RE.test(t);
}

function hardDenyWords(words: string[]): string | null {
  if (words.length === 0) return null;
  const cmd = commandBase(words[0] as string);
  const args = words.slice(1).map((a) => a.toLowerCase());
  if (cmd === "rm") {
    const flags = args.filter((a) => a.startsWith("-") && a !== "--");
    const recursive = flags.some((a) => a === "--recursive" || /^-[a-z]*r[a-z]*$/.test(a));
    const force = flags.some((a) => a === "--force" || /^-[a-z]*f[a-z]*$/.test(a));
    const targets = args.filter((a) => !a.startsWith("-"));
    if (recursive && force && targets.some(isRootTarget)) return "recursive forced rm of a drive root, /, ~ or the home directory";
    return null;
  }
  if (cmd === "rd" || cmd === "rmdir" || cmd === "del" || cmd === "erase") {
    const flagLike = (a: string): boolean => /^\/[a-z]$/.test(a);
    if (args.includes("/s") && args.some((a) => !flagLike(a) && DRIVE_ROOT_RE.test(a))) return `${cmd} /s on a drive root`;
    return null;
  }
  if (cmd === "remove-item" || cmd === "ri") {
    const recurse = args.some((a) => /^-r(e(c(u(r(s(e)?)?)?)?)?)?$/.test(a));
    if (recurse && args.filter((a) => !a.startsWith("-")).some((t) => DRIVE_ROOT_RE.test(t) || HOME_RE.test(t))) {
      return "Remove-Item -Recurse on a drive root or the home directory";
    }
    return null;
  }
  if (/^mkfs(\..*)?$/.test(cmd)) return "mkfs (formats a disk)";
  if (cmd === "dd") {
    if (args.some((a) => a.startsWith("if="))) return "dd if= (raw disk copy)";
    if (args.some((a) => /^of=\/dev\/(sd|nvme)/.test(a))) return "dd writing to a disk device";
    return null;
  }
  if (cmd === "format" && args.some((a) => /^[a-z]:[\\/]?$/.test(a))) return "format <drive>:";
  if (cmd === "diskpart") return "diskpart";
  if (cmd === "shutdown" || cmd === "reboot" || cmd === "poweroff" || cmd === "halt") return `${cmd} (stops the machine)`;
  if (cmd === "find" && args.includes("-delete") && !args.some((a) => FIND_NARROWING.has(a)) && findStarts(args).some(isRootTarget)) {
    return "find -delete on a drive root, /, ~ or the home directory";
  }
  return null;
}

/**
 * Catastrophic patterns, matched at command position (start, or right after `;` `&` `|` and friends),
 * case-insensitively. Returns a short description of what matched, or null.
 */
export function hardDeny(command: string): string | null {
  const wasm = wasmHardDeny(command);
  if (wasm !== undefined) return wasm.value;
  const { texts, argvs } = reachable(command);
  for (const text of texts) {
    if (text.replace(/\s+/g, "").includes(":(){:|:&};:")) return "fork bomb";
    if (/>\s*\/dev\/(sd|nvme)/i.test(text)) return "redirection to a disk device";
  }
  for (const argv of argvs) {
    const hit = hardDenyWords(argv);
    if (hit) return hit;
  }
  return null;
}

/** Names to try a glob against: `cat .en*` reads `.env` without naming it. */
const GLOB_SECRETS = [".env", ".env.local", ".envrc", ".npmrc", ".netrc", ".pgpass", ".git-credentials", "id_rsa", "id_ed25519"];

/** Would the shell expand this word to a secret file? Two literal characters are needed first, so `*` and `.*` do not count. */
function globReachesSecret(word: string): boolean {
  const base = word.split("/").pop() ?? "";
  if (!/^[^*?[\]]{2}[^*?[\]]*[*?[]/.test(base)) return false;
  const pattern = base
    .replace(/[.+^${}()|\\]/g, "\\$&")
    .replace(/\*+/g, ".*")
    .replaceAll("?", ".")
    .replace(/\[(?![^\]]+\])/g, "\\[");
  try {
    const re = new RegExp(`^${pattern}$`);
    return GLOB_SECRETS.some((name) => re.test(name));
  } catch {
    return false;
  }
}

/** `process.env` and friends are code, not a file (`grep -rn process.env src`). */
const ENV_OBJECT = /^(?:process|import\.meta|meta|bun|deno)\.env$/i;

/** Every word of a command, compound or not, that could name a file. */
export function commandWords(command: string): string[] {
  return wasmCommandWords(command) ?? commandWordsFallback(command);
}

function commandWordsFallback(command: string): string[] {
  // Both a crude split and the shell's own words: `".e"nv` is one word to a shell, and so is `.e\nv`.
  const joined = joinLines(command);
  return [...joined.split(/[\s;&|<>()'"`=]+/), ...(tokenizeFallback(joined) ?? [])];
}

/**
 * Does any word of this command (compound or not) look like a secret file? Deliberately crude: it splits on
 * whitespace, shell operators, quotes and `=`, and may over-report. Used so a session grant never covers it.
 */
export function mentionsSecretPath(command: string): boolean {
  const wasm = wasmMentionsSecretPath(command);
  if (wasm !== undefined) return wasm;
  const words = commandWordsFallback(command);
  const secret = (w: string): boolean => !ENV_OBJECT.test(w) && (isSecretPath(w) || globReachesSecret(w));
  return words.some((w) => w !== "" && (secret(w) || (w.includes("\\") && secret(w.replace(/\\(.)/g, "$1")))));
}
