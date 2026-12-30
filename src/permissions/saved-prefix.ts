// What a saved "always allow `<prefix>` commands" answer may cover. A prefix is one or two words, so
// `git config`, `python3` or `/bin/bash` would allow any program at all through their arguments.
//
// This is a list of known ways, not a sandbox: `make`, `npm test` or `cargo run` run the project's own
// code by design, and a program that is missing here can still start another one.
//
// It runs in TypeScript in front of both policy kernels, so it needs no counterpart in `blood/`.

import { BLANKET_COMMANDS, tokenize, TWO_WORD_COMMANDS } from "./bash-analysis";
import { isInterpreter } from "./shell-scan";
import { commandBase, ENV_ASSIGNMENT } from "./wrappers";

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

/** Programs that run whatever they are given; no saved prefix covers them (nor `BLANKET_COMMANDS`). */
const RUNNERS = words(
  "ash mksh posh yash rbash nu xonsh elvish iex awk gawk mawk nawk sed gsed ssh script parallel " +
    "vi vim nvim view ex ed emacs at batch crontab systemd-run launchctl osascript schtasks wsl start " +
    "tmux screen unshare nsenter chroot runuser pkexec strace ltrace gdb lldb arch setarch caffeinate gtimeout xcrun nix-shell",
);

/** With interpreters: only a prefix that names the script or package says what is run. */
const NEEDS_TARGET = words("java npx bunx uvx");

/** Subcommands that run a program, or code, given on the command line or in the setting they change. */
const RUNNING_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["git", words(
    "bisect config difftool filter-branch filter-repo for-each-repo hook instaweb merge-index mergetool rebase " +
      "remote-ext send-email shell submodule",
  )],
  ...["npm", "pnpm", "yarn"].map((p) => [p, words("c config dlx exec explore node set x")] as const),
  ["bun", words("exec repl x")],
  ["deno", words("eval repl run")],
  ["dotnet", words("exec")],
  ["gh", words("alias ext extension extensions")],
  ["go", words("run")],
  ["kubectl", words("debug exec run")],
  ["uv", words("run tool")],
  ...["docker", "podman", "nerdctl"].map((p) => [p, words("exec run")] as const),
  ...["asdf", "bundle", "conda", "direnv", "flatpak", "fnm", "hatch", "mamba", "micromamba", "mise", "nix", "nvm", "pdm", "pipenv", "pipx", "poetry", "pyenv", "rbenv", "rustup", "rye", "volta"]
    .map((p) => [p, words("exec run shell x")] as const),
]);
/** Their running subcommand may come later (`docker compose exec`, `docker container run`). */
const NESTED = words("docker podman nerdctl");

/** Options that name a program to run, or a setting that does. */
interface RunningOptions {
  /** Without the dashes. GNU tools and git take any abbreviation, so `--upl` counts as `--upload-pack`. */
  long?: readonly string[];
  /** Letters, alone or in a bundle (`-qc`). */
  short?: string;
  /** Whole words, compared up to a `=`; `--exec` is read as `-exec`. */
  exact?: ReadonlySet<string>;
}

const NPM_OPTIONS: RunningOptions = { long: ["script-shell", "node-options", "git", "editor", "viewer", "shell"] };

/** By program, or by program and subcommand (`git clone`); both apply. */
const RUNNING_OPTIONS: ReadonlyMap<string, RunningOptions> = new Map<string, RunningOptions>([
  ["git", { long: ["exec", "upload-pack", "receive-pack", "open-files-in-pager", "template", "config"] }],
  ["git clone", { short: "cu" }],
  ["git grep", { short: "O" }],
  ["npm", NPM_OPTIONS],
  ["pnpm", NPM_OPTIONS],
  ["yarn", NPM_OPTIONS],
  ["cargo", { long: ["config"] }],
  ["go", { exact: words("-exec -toolexec -vettool -w") }],
  ["make", { long: ["eval"], short: "E", exact: words("SHELL") }],
  ["cmake", { exact: words("-E -P") }],
  ["find", { exact: words("-exec -execdir -ok -okdir -delete -fprint -fprint0 -fprintf -fls") }],
  ["fd", { long: ["exec", "exec-batch"], short: "xX" }],
  ["fdfind", { long: ["exec", "exec-batch"], short: "xX" }],
  ["rg", { long: ["pre", "hostname-bin"] }],
  ["tar", { long: ["checkpoint-action", "to-command", "use-compress-program", "info-script", "new-volume-script", "rsh-command", "rmt-command"], short: "IF" }],
  ["rsync", { long: ["rsh", "rsync-path", "remote-option"], short: "eM" }],
  ["scp", { short: "SoF" }],
  ["sftp", { short: "SoF" }],
  ["sort", { long: ["compress-program"] }],
  ["split", { long: ["filter"] }],
  ["install", { long: ["strip-program"] }],
  ["wget", { long: ["use-askpass", "execute"], short: "e" }],
  ["zip", { long: ["unzip-command"], exact: words("-TT") }],
]);

/** Not the word itself but what the shell makes of it: a variable, a brace list, a pattern. */
const EXPANDS = /[$`{*?[]/;

/** The names a command word may stand for: as a shell reads it, as a Windows path, without a version. */
function programNames(word: string): string[] {
  const bases = [commandBase(word), commandBase(word.replace(/\\/g, "/"))];
  return [...new Set(bases.flatMap((b) => [b, b.replace(/[0-9.]+$/, "")]))].filter((b) => b !== "");
}

const needsTarget = (names: readonly string[]): boolean => names.some((n) => isInterpreter(n) || NEEDS_TARGET.has(n));

function namesProgram(word: string, options: RunningOptions, first: boolean): boolean {
  const name = word.split("=", 1)[0] as string;
  if (options.exact?.has(name.replace(/^--(?=.)/, "-"))) return true;
  if (word.startsWith("--")) return name.length > 2 && options.long?.some((o) => o.startsWith(name.slice(2))) === true;
  // `tar xIf p a.tar`: the first word of tar is a bundle without its dash.
  if (!word.startsWith("-") && !(first && /^[A-Za-z]+$/.test(word))) return false;
  return options.short !== undefined && [...options.short].some((letter) => word.includes(letter));
}

/**
 * May the shell turn a word of this command into an option its text does not show (`$'--exec'`,
 * `${X:---exec}`, `{--exec,x}`, a `*` that meets a file named `--exec=x`)? Quoted text cannot, except
 * for a variable in double quotes that starts the word.
 */
function hidesOption(command: string): boolean {
  let word = "";
  let q: "" | "'" | '"' = "";
  for (let i = 0; i <= command.length; i++) {
    const c = command[i];
    if (c === undefined || (q === "" && /\s/.test(c))) {
      if (/^(?:-.*)?[${*?[]/.test(word)) return true;
      word = "";
    } else if (q === "'") {
      if (c === "'") q = "";
      else word += EXPANDS.test(c) ? "_" : c;
    } else if (c === "\\") {
      const next = command[++i] ?? "";
      word += EXPANDS.test(next) ? "_" : next;
    } else if (c === '"') {
      q = q === "" ? '"' : "";
    } else if (c === "'" && q === "") {
      q = "'";
    } else if (c === "$") {
      const expands = /[\w{@*#?!$-]/.test(command[i + 1] ?? "") || (q === "" && /["']/.test(command[i + 1] ?? ""));
      if (expands && q === "") return true; // unquoted, its value is split into words of its own
      word += expands ? "$" : "_";
    } else {
      word += q !== "" && EXPANDS.test(c) ? "_" : c;
    }
  }
  return false;
}

/** May a saved `prefix` that matches this (non-compound) command let it run without a question? */
export function savedPrefixCovers(prefix: string, command: string): boolean {
  const rule = tokenize(prefix);
  const all = tokenize(command);
  if (!rule || !all || rule.length === 0 || all.length === 0) return false;
  const program = all[0] as string;
  if (ENV_ASSIGNMENT.test(program) || rule.some((w) => EXPANDS.test(w))) return false;
  const names = programNames(program);
  if (names.some((n) => BLANKET_COMMANDS.has(n) || RUNNERS.has(n))) return false;
  if (needsTarget(names) && (rule[1] === undefined || rule[1].startsWith("-"))) return false;

  // A shell drops a backslash before an ordinary letter: `\--exec` is `--exec`.
  const args = all.slice(1).map((w) => w.replace(/\\/g, ""));
  const sub = args[0]?.toLowerCase();
  // The checks on git's own config know the plain name only, and `git -c key=value` sets any config.
  if (names.includes("git") && (program !== "git" || sub === undefined || sub.startsWith("-"))) return false;
  for (const name of names) {
    const running = RUNNING_SUBCOMMANDS.get(name);
    const anywhere = NESTED.has(name) || sub?.startsWith("-") === true;
    if (running && (anywhere ? args : args.slice(0, 1)).some((a) => running.has(a.toLowerCase()))) return false;
    for (const options of [RUNNING_OPTIONS.get(name), RUNNING_OPTIONS.get(`${name} ${sub}`)]) {
      if (options && (hidesOption(command) || args.some((a, i) => namesProgram(a, options, name === "tar" && i === 0)))) return false;
    }
  }
  return true;
}

/**
 * The prefix an "always" answer to `command` may save, from the one its first words give; null when
 * there is none to offer. A program that needs it gets its second word: `python3 t.py`, not `python3`.
 */
export function savablePrefix(prefix: string, command: string): string | null {
  const rule = tokenize(prefix) ?? [];
  let saved = prefix;
  if (rule.length === 1) {
    const names = programNames(rule[0] as string);
    if (needsTarget(names) || names.some((n) => TWO_WORD_COMMANDS.has(n))) {
      const second = tokenize(command)?.[1];
      // A word with a space or a quote would not read back as the same word.
      if (second === undefined || second.startsWith("-") || /[\s"']/.test(second)) return null;
      saved = `${prefix} ${second}`;
    }
  }
  return savedPrefixCovers(saved, command) ? saved : null;
}
