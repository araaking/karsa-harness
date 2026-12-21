/**
 * Static analysis of bash command strings. This is a convenience guard, not a sandbox: it reads the
 * command text the way a careful human would, and when in doubt it answers "ask".
 */

import { isProtected } from "./protected";
import { commandBase, ENV_ASSIGNMENT, unwrapCommand, WRAPPERS } from "./wrappers";

/** Commands whose first TWO words identify what is being run (`git status`, `npm test`). */
export const TWO_WORD_COMMANDS: ReadonlySet<string> = new Set([
  "git", "npm", "bun", "pnpm", "yarn", "npx", "bunx", "docker", "cargo", "go", "pip", "uv", "gh",
  "kubectl", "dotnet", "python", "node",
]);

/** Commands that run arbitrary other commands; never offered as a saved prefix. */
const BLANKET_COMMANDS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "cmd", "powershell", "pwsh", "su", "eval", "source", ".",
  ...WRAPPERS.keys(),
]);

const READ_ONLY_SINGLE: ReadonlySet<string> = new Set(["ls", "pwd", "cat", "head", "tail", "wc", "grep", "rg", "which"]);
const READ_ONLY_GIT: ReadonlySet<string> = new Set(["status", "diff", "log", "show"]);
/** Flags that make otherwise read-only commands run programs or write files. */
const DANGEROUS_FLAGS = ["--pre", "--output", "--ext-diff", "--textconv", "--hostname-bin"];

/** True when the command contains a shell operator: `;` `|` `&` `>` `<` `$(` backtick or a newline. */
export function isCompound(command: string): boolean {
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
  const words = tokenize(command);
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
  if (isCompound(command)) return false;
  const words = tokenize(command);
  const p = tokenize(prefix);
  if (!words || !p) return false;
  return prefixMatches(words, p);
}

function looksAbsolute(arg: string): boolean {
  // Any `<letter>:` start counts, including drive-relative `C:secret.txt`.
  return /^[\\/]/.test(arg) || /^[A-Za-z]:/.test(arg) || arg.startsWith("~");
}

function argIsRisky(arg: string): boolean {
  if (DANGEROUS_FLAGS.some((f) => arg.startsWith(f))) return true;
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

/** `-r`, `-R`, `--recursive`, `-d recurse`, `--directories=recurse`, also inside a bundle like `-rn`. */
function grepRecurses(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") break;
    if (a.startsWith("--")) {
      if (a === "--recursive" || a === "--dereference-recursive") return true;
      if (a === "--directories=recurse" || (a === "--directories" && args[i + 1] === "recurse")) return true;
      continue;
    }
    if (a.length > 1 && a.startsWith("-")) {
      if (/^-[A-Za-z0-9]*[rR]/.test(a)) return true; // -r, -R, -rn, -nr, -ir …
      if (a === "-d" && args[i + 1] === "recurse") return true;
      if (a.startsWith("-d") && a.slice(2) === "recurse") return true;
    }
  }
  return false;
}

/** `rg` options that take the next word as their value (so it is not mistaken for a file operand). */
const RG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-g", "--glob", "--iglob", "-t", "--type", "-T", "--type-not", "-A", "--after-context", "-B", "--before-context",
  "-C", "--context", "-m", "--max-count", "-j", "--threads", "-M", "--max-columns", "-E", "--encoding", "-r",
  "--replace", "-d", "--max-depth", "--max-filesize", "--type-add", "--type-clear", "--sort", "--sortr", "--engine",
  "--colors", "--color", "--ignore-file", "--path-separator", "--context-separator", "--dfa-size-limit",
  "--regex-size-limit", "--field-context-separator", "--field-match-separator", "--pre-glob", "--max-columns-preview",
]);

/** A word that names a file rather than a directory: no trailing slash, and an extension on its last segment. */
function looksLikeFileOperand(word: string): boolean {
  if (/[\\/]$/.test(word)) return false;
  const last = word.split(/[\\/]/).pop() ?? "";
  return last !== "." && last !== ".." && /^[^.].*\.[A-Za-z0-9]+$|^\.[^.]+\.[A-Za-z0-9]+$/.test(last);
}

/**
 * `rg` searches directories recursively and silently skips what its ignore rules cover; `--hidden`,
 * `-u` and `--no-ignore*` widen that to everything. The built-in allow therefore needs explicit
 * file operands (`rg foo src/a.ts`) and none of those flags; anything else asks.
 */
function rgNeedsApproval(args: readonly string[]): boolean {
  const positionals: string[] = [];
  let patternGiven = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const name = a.split("=")[0] as string;
      if (name === "--hidden" || name === "--unrestricted" || name.startsWith("--no-ignore")) return true;
      if (name === "--files" || name === "--type-list") return true;
      if (name === "--regexp" || name === "--file") {
        patternGiven = true;
        if (!a.includes("=")) i++;
      } else if (RG_VALUE_FLAGS.has(name) && !a.includes("=")) {
        i++;
      }
      continue;
    }
    if (a.length > 1 && a.startsWith("-")) {
      if (/^-[A-Za-z]*u/.test(a)) return true; // -u, -uu, -uuu, or u inside a bundle
      if (a === "-e" || a === "-f") {
        patternGiven = true;
        i++;
      } else if (a.startsWith("-e") || a.startsWith("-f")) {
        patternGiven = true;
      } else if (RG_VALUE_FLAGS.has(a)) {
        i++;
      }
      continue;
    }
    positionals.push(a);
  }
  const operands = patternGiven ? positionals : positionals.slice(1);
  return operands.length === 0 || !operands.every(looksLikeFileOperand);
}

/** `tail -f`, `-F`, `--follow`, `--retry` (also in a bundle like `-fn5`) never end by themselves. */
function tailFollows(args: readonly string[]): boolean {
  for (const a of args) {
    if (a === "--") break;
    if (a.startsWith("--")) {
      if (a === "--follow" || a.startsWith("--follow=") || a === "--retry") return true;
      continue;
    }
    if (/^-[A-Za-z0-9]*[fF]/.test(a)) return true;
  }
  return false;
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

/** Built-in read-only allow list. Never true for compound commands or risky arguments. */
export function isReadOnlyCommand(command: string): boolean {
  if (isCompound(command)) return false;
  const words = tokenize(command);
  if (!words || words.length === 0) return false;
  if (hasUnquotedGlob(command)) return false;
  const first = words[0] as string;
  let args: string[];
  if (first === "git") {
    const sub = words[1] ?? "";
    if (!READ_ONLY_GIT.has(sub)) return false;
    args = words.slice(2);
    if ((sub === "show" || sub === "log" || sub === "diff") && gitObjectPathRisky(args)) return false;
  } else if (READ_ONLY_SINGLE.has(first)) {
    args = words.slice(1);
    if (first === "grep" && grepRecurses(args)) return false;
    if (first === "rg" && rgNeedsApproval(args)) return false;
    if (first === "tail" && tailFollows(args)) return false;
  } else {
    return false;
  }
  return !args.some(argIsRisky);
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
    for (const segment of splitSegments(text)) addArgv(tokenize(segment) ?? segment.split(/\s+/).filter(Boolean), depth);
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

/** Each segment of a command, plus every command it would really run (wrappers removed); used to match deny rules. */
export function commandVariants(command: string): string[] {
  const { texts, argvs } = reachable(command);
  const out = new Set<string>([command.trim()]);
  for (const text of texts) {
    out.add(text.trim());
    for (const segment of splitSegments(text)) out.add(segment);
  }
  for (const argv of argvs) out.add(argv.join(" "));
  return [...out];
}

/** Does anything this command would run go through `git`? */
export function runsGit(command: string): boolean {
  return reachable(command).argvs.some((argv) => commandBase(argv[0] as string) === "git");
}

/**
 * Secret-looking files, by base name (case-insensitive). They never ride on the built-in allows.
 * Convenience guard only: recursive or glob reads (`grep -r x .`, `cat *`) can still reach them.
 */
// Re-exported above from `../core`.
import { isSecretPath } from "../core";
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

/**
 * Does any word of this command (compound or not) look like a secret file? Deliberately crude: it splits on
 * whitespace, shell operators, quotes and `=`, and may over-report. Used so a session grant never covers it.
 */
export function mentionsSecretPath(command: string): boolean {
  // Both a crude split and the shell's own words: `".e"nv` is one word to a shell, and so is `.e\nv`.
  const words = [...command.split(/[\s;&|<>()'"`=]+/), ...(tokenize(command) ?? [])];
  const secret = (w: string): boolean => !ENV_OBJECT.test(w) && (isSecretPath(w) || globReachesSecret(w));
  return words.some((w) => w !== "" && (secret(w) || (w.includes("\\") && secret(w.replace(/\\(.)/g, "$1")))));
}
