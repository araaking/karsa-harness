import { wasmCommandBase, wasmUnwrapCommand } from "./perms-wasm";

// Commands that only run another command (`sudo`, `timeout`, `xargs`, …). One list for the hard deny,
// the deny rules and the shell scan, so a wrapper known to one is known to all.

interface Wrapper {
  /** Options that take the NEXT word as their value (attached forms need no entry). */
  valueOpts?: ReadonlySet<string>;
  /** Bare words between the wrapper's options and the command: a duration, a priority, a lock file. */
  positionals?: number;
}

const opts = (list: string): ReadonlySet<string> => new Set(list.split(" "));

export const WRAPPERS: ReadonlyMap<string, Wrapper> = new Map<string, Wrapper>([
  ["sudo", { valueOpts: opts("-u --user -g --group -h --host -p --prompt -C --close-from -T --command-timeout -t --type -r --role -D --chdir") }],
  ["doas", { valueOpts: opts("-u -C -t") }],
  ["env", { valueOpts: opts("-u --unset -C --chdir") }],
  ["command", {}],
  ["builtin", {}],
  ["nohup", {}],
  ["time", { valueOpts: opts("-o --output -f --format") }],
  ["exec", { valueOpts: opts("-a") }],
  ["nice", { valueOpts: opts("-n --adjustment") }],
  ["timeout", { valueOpts: opts("-k --kill-after -s --signal"), positionals: 1 }],
  ["stdbuf", { valueOpts: opts("-i --input -o --output -e --error") }],
  ["xargs", { valueOpts: opts("-I -n -P -L -s -d -E -a -J -R -S --max-args --max-procs --max-lines --max-chars --delimiter --arg-file") }],
  ["watch", { valueOpts: opts("-n --interval -q --equexit") }],
  ["setsid", {}],
  ["ionice", { valueOpts: opts("-c --class -n --classdata -p --pid -P --pgid -u --uid") }],
  ["chrt", { valueOpts: opts("-T --sched-runtime -P --sched-period -D --sched-deadline"), positionals: 1 }],
  ["taskset", { positionals: 1 }],
  ["unbuffer", {}],
  ["busybox", {}],
  ["toybox", {}],
  ["flock", { valueOpts: opts("-w --wait --timeout -E --conflict-exit-code"), positionals: 1 }],
]);

const KEYWORDS: ReadonlySet<string> = new Set(["then", "do", "else", "elif", "if", "while", "until"]);
export const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function commandBaseFallback(word: string): string {
  const unescaped = word.replace(/\\(.)/g, "$1").replace(/["']/g, "");
  const name = unescaped.replace(/\\/g, "/").split("/").pop() ?? unescaped;
  return name
    .replace(/^[({!&]+/, "")
    .replace(/[)};]+$/, "")
    .replace(/\.(exe|com|bat|cmd)$/i, "")
    .toLowerCase();
}

/** The command name of a word, the way a shell reads it: `s\h`, `"sh"`, `(sh`, `/bin/sh` are all `sh`. */
export function commandBase(word: string): string {
  return wasmCommandBase(word) ?? commandBaseFallback(word);
}

export interface Unwrapped {
  /** The command and its arguments, with keywords, env assignments and wrappers removed. */
  words: string[];
  /** Names of the wrappers removed, outermost first. */
  wrappers: string[];
  /** Strings a wrapper hands to a shell (`env -S`, `flock -c`, `watch`). */
  payloads: string[];
}

/** Is this `-x` / `--long` word followed by a separate value? Also true for a bundle ending in one (`-Eu root`). */
function takesValue(word: string, valueOpts: ReadonlySet<string> | undefined): boolean {
  if (!valueOpts) return false;
  if (valueOpts.has(word)) return true;
  if (!/^-[A-Za-z]{2,}$/.test(word)) return false;
  // Only a LAST letter takes the next word; a value option earlier in the bundle has its value attached.
  for (let i = 1; i < word.length - 1; i++) if (valueOpts.has(`-${word[i]}`)) return false;
  return valueOpts.has(`-${word[word.length - 1]}`);
}

function unwrapCommandFallback(words: readonly string[]): Unwrapped {
  const wrappers: string[] = [];
  const payloads: string[] = [];
  let i = 0;
  for (;;) {
    const w = words[i];
    if (w === undefined) break;
    const name = commandBaseFallback(w);
    if (name === "" || KEYWORDS.has(name) || ENV_ASSIGNMENT.test(w)) {
      i++;
      continue;
    }
    const wrapper = WRAPPERS.get(name);
    if (!wrapper) break;
    // `command -v rm` only looks a name up.
    if (name === "command" && /^-[pvV]*[vV]/.test(words[i + 1] ?? "")) break;
    wrappers.push(name);
    i++;
    for (let arg = words[i]; arg !== undefined; arg = words[i]) {
      if (arg === "--") {
        i++;
        break;
      }
      if (name === "env" && ENV_ASSIGNMENT.test(arg)) {
        i++;
        continue;
      }
      if (!arg.startsWith("-") || (arg === "-" && name !== "env")) break;
      if (name === "env" && (arg === "-S" || arg === "--split-string")) payloads.push(words[i + 1] ?? "");
      else if (name === "env" && arg.startsWith("--split-string=")) payloads.push(arg.slice("--split-string=".length));
      else if (name === "env" && /^-S./.test(arg)) payloads.push(arg.slice(2));
      i += takesValue(arg, wrapper.valueOpts) || (name === "env" && (arg === "-S" || arg === "--split-string")) ? 2 : 1;
    }
    i += wrapper.positionals ?? 0;
    if (name === "flock" && (words[i] === "-c" || words[i] === "--command")) {
      payloads.push(words[i + 1] ?? "");
      i += 2;
    }
    // Once is enough: the payload is parsed again, and one per nested `watch` would be quadratic.
    if (name === "watch" && i < words.length && wrappers.indexOf("watch") === wrappers.length - 1) {
      payloads.push(words.slice(i).join(" "));
    }
  }
  return { words: words.slice(i), wrappers, payloads };
}

export function unwrapCommand(words: readonly string[]): Unwrapped {
  return wasmUnwrapCommand(words) ?? unwrapCommandFallback(words);
}
