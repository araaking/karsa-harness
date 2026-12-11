// A deeper static scan of a bash command, on top of bash-analysis: it looks at how the pieces
// connect (pipelines into interpreters, substitutions, redirections out of the folder, …) and
// reports findings instead of a yes/no. The policy gate uses them in two ways:
//
//   - severity "block": the call is denied outright (like the hard deny, but for the classic
//     download-and-run shapes a prefix rule should never wave through);
//   - severity "warn": the call still asks, but no saved rule or session grant is offered for
//     it, so an approval cannot quietly become permanent.
//
// Still a convenience guard, not a sandbox: anything this misses can still hurt you.

import { isSecretPath, splitSegments, tokenize } from "./bash-analysis";

export type ShellSeverity = "block" | "warn";

export interface ShellFinding {
  rule: string;
  severity: ShellSeverity;
  detail: string;
}

const INTERPRETERS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh",
  "python", "python3", "py", "node", "deno", "bun", "perl", "ruby", "php",
  "powershell", "pwsh", "cmd",
]);

const WRAPPERS: ReadonlySet<string> = new Set([
  "sudo", "doas", "env", "command", "nohup", "time", "exec", "nice", "stdbuf", "timeout",
]);

function baseName(word: string): string {
  // Unescape and unquote spellings (`s\h`, `"sh"`, `(sh)`, `{ sh; }`): the shell reads them the same way.
  const unescaped = word.replace(/\\(.)/g, "$1").replace(/["']/g, "");
  const name = unescaped.replace(/\\/g, "/").split("/").pop() ?? unescaped;
  return name
    .replace(/^[({!&]+/, "")
    .replace(/[)};]+$/, "")
    .replace(/\.(exe|com|bat|cmd)$/i, "")
    .toLowerCase();
}

/** Interpreter check tolerant of version suffixes (`python3.11`, `perl5`, `php8.2`, …). */
function isInterpreter(word: string): boolean {
  if (word === "") return false;
  if (INTERPRETERS.has(word)) return true;
  return INTERPRETERS.has(word.replace(/[0-9.]+$/, ""));
}

/** Options of a wrapper that take the NEXT word as their argument (attached forms need no skip). */
const WRAPPER_ARG_OPTS: Record<string, ReadonlySet<string>> = {
  sudo: new Set(["-u", "--user", "-g", "--group", "-h", "--host", "-p", "--prompt", "-C", "--close-from", "-T", "--command-timeout", "-t", "--type", "-r", "--role"]),
  doas: new Set(["-u", "-C", "-t"]),
  env: new Set(["-u", "--unset", "-C", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  stdbuf: new Set(["-i", "--input", "-o", "--output", "-e", "--error"]),
  timeout: new Set(["-k", "--kill-after", "-s", "--signal"]),
  exec: new Set(["-a"]),
};

/** Index just past a wrapper's own options (and, for `timeout`, its duration argument). */
function skipWrapperArgs(wrapper: string, words: string[], i: number): number {
  const argOpts = WRAPPER_ARG_OPTS[wrapper];
  while (words[i]?.startsWith("-") && words[i] !== "-") {
    const w = words[i]!;
    if (w === "--") return i + 1;
    i++;
    if (argOpts?.has(w)) i++; // the option's separate argument (`-u root`, `-n 10`, …)
  }
  // `timeout 5 sh`: the duration is a bare word between the wrapper and the command.
  if (wrapper === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/i.test(words[i] ?? "")) i++;
  return i;
}

/** The command word of a segment with leading env assignments and wrappers removed. */
function commandWord(segment: string): { word: string; words: string[] } {
  const words = tokenize(segment) ?? segment.split(/\s+/).filter(Boolean);
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    if (baseName(w) === "") {
      i++; // a bare `(`, `{`, `!`, … token before the real command
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++;
      continue;
    }
    const bn = baseName(w);
    if (WRAPPERS.has(bn)) {
      i = skipWrapperArgs(bn, words, i + 1);
      continue;
    }
    break;
  }
  const first = words[i] ?? "";
  return { word: baseName(first), words: words.slice(i) };
}

/** Splits on single `|` (not `||`) outside quotes. */
function splitPipes(command: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      cur += c;
      if (c === "'") q = "";
      continue;
    }
    if (c === "\\" && q === "") {
      cur += c + (command[++i] ?? "");
      continue;
    }
    if (q === '"') {
      cur += c;
      if (c === '"') q = "";
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
    } else if (c === "|") {
      if (command[i + 1] === "|") {
        cur += "||";
        i++;
      } else {
        out.push(cur);
        cur = "";
        if (command[i + 1] === "&") i++; // `|&` (pipe stderr too) is still a pipe
      }
    } else {
      cur += c;
    }
  }
  out.push(cur);
  return out;
}

/** Removes single-quoted spans (where `$(...)` and backticks are literal text). */
function withoutSingleQuotes(command: string): string {
  let out = "";
  let inSingle = false;
  for (const c of command) {
    if (c === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle) out += c;
  }
  return out;
}

function looksOutsideCwd(target: string): boolean {
  const t = target.replace(/\\(.)/g, "$1").replace(/["']/g, "");
  if (t === "/dev/null" || t === "dev/null" || t.toLowerCase() === "nul") return false; // the bit bucket is not "outside"
  return (
    /^[\\/]/.test(t) ||
    /^[A-Za-z]:/.test(t) ||
    t.startsWith("~") ||
    t.split(/[\\/]+/).includes("..") // a `..` PATH SEGMENT, not a substring (`foo..txt` stays inside)
  );
}

/** Character indexes that sit inside single or double quotes (a `>` there is literal text, not a redirect). */
function quotedIndexes(command: string): ReadonlySet<number> {
  const out = new Set<number>();
  let q: "" | "'" | '"' = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (q === "'") {
      out.add(i);
      if (c === "'") q = "";
      continue;
    }
    if (c === "\\" && q === "") {
      out.add(i);
      if (i + 1 < command.length) out.add(i + 1);
      i++;
      continue;
    }
    if (q === '"') {
      out.add(i);
      if (c === '"') q = "";
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      out.add(i);
    }
  }
  return out;
}

/** Bodies of `$(…)` and backtick substitutions (outside single quotes, where they are literal). */
function substitutionBodies(command: string): string[] {
  const text = withoutSingleQuotes(command);
  const bodies: string[] = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "$" && text[i + 1] === "(" && text[i + 2] !== "(") {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text[j] === "(") depth++;
        else if (text[j] === ")") depth--;
        j++;
      }
      bodies.push(text.slice(i + 2, Math.max(i + 2, j - 1)));
      i = j - 1;
    } else if (text[i] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end === -1) break;
      bodies.push(text.slice(i + 1, end));
      i = end;
    }
  }
  return bodies;
}

/** Scans one bash command string and returns every finding, in rule order. */
export function scanBash(command: string): ShellFinding[] {
  const findings: ShellFinding[] = [];
  const add = (rule: string, severity: ShellSeverity, detail: string): void => {
    if (!findings.some((f) => f.rule === rule)) findings.push({ rule, severity, detail });
  };

  const pipes = splitPipes(command);
  const segments = splitSegments(command);

  // pipe-to-interpreter: `curl … | sh`, `wget -qO- … | python3`, …
  for (let i = 1; i < pipes.length; i++) {
    const { word } = commandWord(pipes[i]!);
    if (isInterpreter(word)) {
      add("pipe-to-interpreter", "block", `output is piped into ${word}, which would run it`);
      break;
    }
  }
  // network-fetch piped onward (into a file, a filter, anything) — from ANY pipeline segment,
  // not just the first (`true && curl x | tee f` counts too).
  if (pipes.length > 1) {
    for (let i = 0; i < pipes.length - 1; i++) {
      const w = commandWord(pipes[i]!).word;
      if (w === "curl" || w === "wget") {
        add("network-pipe", "warn", `${w} output is piped onward instead of being shown`);
        break;
      }
    }
  }

  // substitutions run commands the static text cannot show
  const unquoted = withoutSingleQuotes(command);
  if (/\$\((?!\()|`|<\s*\(|>\s*\(/.test(unquoted)) {
    add("substitution", "warn", "command or process substitution ($(…), backticks) hides what will run");
  }
  // …but a substitution that pipes into an interpreter is the download-and-run shape itself,
  // even when the quotes around it hide the pipe from splitPipes (`echo "$(curl x | sh)"`).
  for (const body of substitutionBodies(command)) {
    const parts = splitPipes(body);
    for (let i = 1; i < parts.length; i++) {
      const { word } = commandWord(parts[i]!);
      if (isInterpreter(word)) {
        add("pipe-to-interpreter", "block", `substitution pipes its output into ${word}, which would run it`);
        break;
      }
    }
  }

  // redirections: where do they write? (`>|` counts; a `>` inside quotes is literal text, not a redirect;
  // the target is unquoted/unescaped before the secret check, so `> ".e"nv` cannot slip past it.)
  const quoted = quotedIndexes(command);
  for (const m of command.matchAll(/(>>?\|?|>&)\s*([^\s;&|]+)/g)) {
    if (quoted.has(m.index)) continue;
    const target = (m[2] ?? "").replace(/\\(.)/g, "$1").replace(/["']/g, "");
    if (target === "" || target.startsWith("&")) continue; // fd duplication (>&2)
    if (isSecretPath(target)) {
      add("redirect-secret", "block", `redirection overwrites a secret-looking file (${target})`);
    } else if (looksOutsideCwd(target)) {
      add("redirect-outside", "warn", `redirection writes outside the working folder (${target})`);
    }
  }

  for (const seg of segments) {
    const { word, words } = commandWord(seg);
    const args = words.slice(1);
    const segWords = tokenize(seg) ?? [];
    const rawFirst = baseName(segWords[0] ?? "");
    // sudo anywhere in the segment counts (`FOO=1 sudo …`, `timeout 5 sudo …`, `nice sudo …`).
    if (segWords.some((w) => baseName(w) === "sudo" || baseName(w) === "doas") || word === "sudo" || word === "doas") {
      add("privilege", "warn", "runs a command with administrator rights (sudo)");
    }
    if (word === "eval") {
      add("eval", "warn", "eval runs a string as a command");
    }
    if (word === "find" && args.some((a) => a === "-exec" || a === "-execdir" || a === "-delete" || a === "-fprint" || a === "-fprintf" || a === "-fls")) {
      add("find-exec", "warn", "find -exec/-delete can run commands or delete files anywhere the search reaches");
    }
    if (word === "xargs") {
      add("xargs", "warn", "xargs turns its input into command arguments");
    }
    // Bare `env` dumps the environment. commandWord strips `env` as a wrapper, so look at the RAW
    // first word: `env` (plus only assignments/flags of its own) with no command after it dumps.
    if (rawFirst === "env" && word === "") {
      add("env-dump", "warn", "prints the whole environment");
    }
    if (word === "env" && args.length === 0) {
      add("env-dump", "warn", "prints the whole environment");
    }
    if (word === "printenv" && args.length === 0) {
      add("env-dump", "warn", "prints the whole environment");
    }
    if (word === "chmod" || word === "chown") {
      const recursive = args.some((a) => a === "-R" || a === "--recursive" || /^-[a-zA-Z]*R/.test(a));
      const broad = args.some((a) => a === "/" || a === "~" || a === "." || a === "*");
      if (recursive && broad) {
        add("recursive-permissions", "warn", `${word} -R on a broad target (${args.join(" ")})`);
      }
    }
    if (word === "rm" || word === "mv" || word === "cp") {
      const targets = args.filter((a) => !a.startsWith("-"));
      const td = args.find((a) => a.startsWith("--target-directory"));
      const tdValue = td === undefined ? undefined : td.includes("=") ? td.slice("--target-directory=".length) : args[args.indexOf(td) + 1];
      if (tdValue !== undefined && tdValue !== "" && looksOutsideCwd(tdValue)) targets.push(tdValue);
      const outside = targets.find((t) => looksOutsideCwd(t));
      if (outside !== undefined) {
        add("destructive-outside", "warn", `${word} targets a path outside the working folder (${outside})`);
      }
      // Overwriting a secret-looking file with cp/mv is the redirect-to-secret shape without a `>`.
      if ((word === "cp" || word === "mv") && targets.length > 0) {
        const dest = targets[targets.length - 1]!;
        if (isSecretPath(dest)) {
          add("redirect-secret", "block", `${word} overwrites a secret-looking file (${dest})`);
        }
      }
    }
    if (word === "tee") {
      const secret = args.filter((a) => !a.startsWith("-")).find((t) => isSecretPath(t));
      if (secret !== undefined) {
        add("redirect-secret", "block", `tee overwrites a secret-looking file (${secret})`);
      }
    }
    if (word === "dd") {
      const of = args.find((a) => a.startsWith("of="));
      if (of !== undefined && isSecretPath(of.slice(3))) {
        add("redirect-secret", "block", `dd writes a secret-looking file (${of.slice(3)})`);
      }
    }
    if (
      (word === "curl" || word === "wget") &&
      args.some(
        (a) =>
          a === "-o" || a === "--output" || a === "-O" || a === "--output-document" ||
          /^--output=/.test(a) || /^--output-document=/.test(a) || /^-o\S+/.test(a) || /^-O\S+/.test(a),
      )
    ) {
      add("download-to-file", "warn", `${word} downloads a file to disk`);
    }
  }

  return findings;
}

/** The `block` findings of a scan (empty when the command may proceed to the normal rules). */
export function blockingFindings(command: string): ShellFinding[] {
  return scanBash(command).filter((f) => f.severity === "block");
}

/** True when the scan found anything at all (used to withhold saved/session approvals). */
export function hasScanFindings(command: string): boolean {
  return scanBash(command).length > 0;
}
