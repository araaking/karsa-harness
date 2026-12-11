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
  const name = word.replace(/\\/g, "/").split("/").pop() ?? word;
  return name.replace(/\.(exe|com|bat|cmd)$/i, "").toLowerCase();
}

/** The command word of a segment with leading env assignments and wrappers removed. */
function commandWord(segment: string): { word: string; words: string[] } {
  const words = tokenize(segment) ?? segment.split(/\s+/).filter(Boolean);
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(baseName(w))) {
      i++;
      while (words[i]?.startsWith("-")) i++;
    } else break;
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
  return /^[\\/]/.test(target) || /^[A-Za-z]:/.test(target) || target.startsWith("~") || target.includes("..");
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
    if (INTERPRETERS.has(word) && word !== "") {
      add("pipe-to-interpreter", "block", `output is piped into ${word}, which would run it`);
      break;
    }
  }
  // network-fetch piped onward (into a file, a filter, anything)
  if (pipes.length > 1) {
    const first = commandWord(pipes[0]!);
    if (first.word === "curl" || first.word === "wget") {
      add("network-pipe", "warn", `${first.word} output is piped onward instead of being shown`);
    }
  }

  // substitutions run commands the static text cannot show
  const unquoted = withoutSingleQuotes(command);
  if (/\$\(|`|<\s*\(|>\s*\(/.test(unquoted)) {
    add("substitution", "warn", "command or process substitution ($(…), backticks) hides what will run");
  }

  // redirections: where do they write?
  for (const m of command.matchAll(/(>>?)\s*([^\s;&|]+)/g)) {
    const target = (m[2] ?? "").replace(/^['"]|['"]$/g, "");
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
    const rawFirst = baseName((tokenize(seg) ?? [])[0] ?? "");
    if (rawFirst === "sudo" || rawFirst === "doas" || word === "sudo" || word === "doas") {
      add("privilege", "warn", "runs a command with administrator rights (sudo)");
    }
    if (word === "eval") {
      add("eval", "warn", "eval runs a string as a command");
    }
    if (word === "find" && args.some((a) => a === "-exec" || a === "-execdir" || a === "-delete" || a === "-fprint" || a === "-fls")) {
      add("find-exec", "warn", "find -exec/-delete can run commands or delete files anywhere the search reaches");
    }
    if (word === "xargs") {
      add("xargs", "warn", "xargs turns its input into command arguments");
    }
    if (word === "env" && args.length === 0) {
      add("env-dump", "warn", "prints the whole environment");
    }
    if (word === "printenv" && args.length === 0) {
      add("env-dump", "warn", "prints the whole environment");
    }
    if (word === "chmod" || word === "chown") {
      const recursive = args.some((a) => a === "-R" || /^-[a-z]*R/.test(a));
      const broad = args.some((a) => a === "/" || a === "~" || a === "." || a === "*");
      if (recursive && broad) {
        add("recursive-permissions", "warn", `${word} -R on a broad target (${args.join(" ")})`);
      }
    }
    if (word === "rm" || word === "mv" || word === "cp") {
      const targets = args.filter((a) => !a.startsWith("-"));
      const outside = targets.find((t) => looksOutsideCwd(t));
      if (outside !== undefined) {
        add("destructive-outside", "warn", `${word} targets a path outside the working folder (${outside})`);
      }
    }
    if ((word === "curl" || word === "wget") && args.some((a) => a === "-o" || a === "--output" || a === "-O" || a === "--output-document")) {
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
