/**
 * Where the words of a bash command really lead. The lexical secret check reads names; this one follows
 * them on disk, the way the shell and the kernel would: links, globs, `cd`, `..` after a link.
 */
import { lstatSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { realExistingSync } from "../core";
import { fileWords, folderMoves } from "./bash-analysis";
import { resolveRealTarget, type Platform } from "./rules";

/** A word of a command that goes through a link, and where it ends up (absent when it cannot be followed). */
export interface LinkedWord {
  word: string;
  /** The word as typed, when `word` is one of the files its pattern matches. */
  source: string;
  target?: string;
}

const MAX_GLOB_MATCHES = 5000;
const MAX_FOLDERS = 16;
const GLOB = /[*?[]|\{[^{}]*(?:,|\.\.)[^{}]*\}/;
const BRACES = /\{[^{}]*(?:,|\.\.)[^{}]*\}/g;
/** A whole bracket expression, `[]a]` and `[[:alpha:]]` included. */
const BRACKETS = /\[[!^]?\]?(?:\[[:=.][^\]]*\]|[^\]])*\]/g;
/** `env -C dir`, `tar -C dir`, `make --directory=dir`: more places the words could be read from. */
const DIR_OPTION = /(?:^|\s)(?:-C\s*|--(?:chdir|directory)[=\s]\s*)([^\s;&|<>()'"]+)/g;

/** The folders a command runs in, starting at `cwd`; `followed` is false when a move cannot be told. */
export function visitedFolders(command: string, cwd: string): { folders: string[]; followed: boolean } {
  const folders = new Set([cwd]);
  let at = cwd;
  let followed = true;
  for (const move of folderMoves(command)) {
    if (!move.to) {
      followed = false;
      continue;
    }
    const folder = path.resolve(at, ...move.to);
    folders.add(folder);
    if (move.cd) at = folder;
  }
  return { folders: [...folders], followed };
}

/** One path segment of a shell pattern. Braces and classes over-match: an extra name only matters if it is a link. */
function nameMatcher(part: string): RegExp {
  let loose = part;
  for (let next = loose.replace(BRACES, "*"); next !== loose; next = loose.replace(BRACES, "*")) loose = next;
  const body = loose
    .replace(BRACKETS, "?")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*+/g, ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${part.startsWith(".") || part.startsWith("{") ? "" : "(?!\\.)"}${body}$`, "s");
}

/** What one check has already seen on disk. */
function disk() {
  const kinds = new Map<string, "link" | "other" | undefined>();
  const lists = new Map<string, string[]>();
  return {
    kind(at: string): "link" | "other" | undefined {
      if (!kinds.has(at)) {
        let kind: "link" | "other" | undefined;
        try {
          const found = lstatSync(at, { throwIfNoEntry: false });
          kind = found ? (found.isSymbolicLink() ? "link" : "other") : undefined;
        } catch {
          // Under a file, or a name the disk cannot hold: there is nothing to read.
        }
        kinds.set(at, kind);
      }
      return kinds.get(at);
    },
    names(folder: string): string[] {
      let names = lists.get(folder);
      if (!names) {
        try {
          names = readdirSync(folder);
        } catch {
          names = []; // The shell finds nothing in a folder that cannot be listed either.
        }
        lists.set(folder, names);
      }
      return names;
    },
  };
}

interface Reached {
  /** The path as typed, patterns filled in. */
  name: string;
  /** Absent for a link loop. */
  target?: string;
}

/**
 * The files `word` names that are reached through a link, walked the way the kernel does it: a `..`
 * after a link leaves the link's target, not the link. Undefined: too many matches to check.
 */
function follow(
  word: string,
  base: string,
  platform: Platform,
  seen: ReturnType<typeof disk>,
  /** Also the files a pattern matches without crossing a link. */
  all = false,
): Reached[] | undefined {
  const api = platform === "win32" ? path.win32 : path.posix;
  // Windows folds `..` before it looks at links.
  const typed = platform === "win32" ? api.normalize(word) : word;
  const root = api.isAbsolute(typed) ? api.parse(typed).root : "";
  const parts = typed.slice(root.length).split(platform === "win32" ? /[\\/]/ : "/").filter((p) => p !== "" && p !== ".");
  const out: Reached[] = [];
  let found = [{ text: root, real: root || base, linked: false }];
  for (const [i, part] of parts.entries()) {
    const matcher = GLOB.test(part) ? nameMatcher(part) : undefined;
    const next: typeof found = [];
    for (const step of found) {
      // Joined as text: normalizing here would fold a `..` that follows a link.
      const text = (name: string): string => (step.text === "" || step.text.endsWith("/") ? `${step.text}${name}` : `${step.text}/${name}`);
      if (part === "..") {
        next.push({ ...step, text: text(part), real: api.dirname(step.real) });
        continue;
      }
      for (const name of matcher ? seen.names(step.real).filter((n) => matcher.test(n)) : [part]) {
        const at = api.join(step.real, name);
        const kind = seen.kind(at);
        if (kind === "link") {
          const target = realExistingSync(at);
          if (target === undefined) out.push({ name: text(name) });
          else next.push({ text: text(name), real: target, linked: true });
        } else if (step.linked || (kind !== undefined && (all || !(matcher && i === parts.length - 1)))) {
          // At the end of a path that has crossed no link, only a link is of interest.
          next.push({ text: text(name), real: at, linked: step.linked });
        }
      }
      if (next.length > MAX_GLOB_MATCHES) return undefined;
    }
    found = next;
  }
  for (const step of found) if (step.linked || all) out.push({ name: step.text, target: step.real });
  return out;
}

/** The leading `~`, `$HOME` and `$PWD` a shell replaces before it opens anything. */
function expandVariables(word: string, base: string): string {
  return word
    .replace(/^(?:~\+|\$PWD|\$\{PWD\})(?=\/|$)/, () => base)
    .replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, () => homedir());
}

/** The file names a word can carry: itself, or the value attached to an option (`-fFILE`, `-d@FILE`). */
function fileSpellings(word: string): string[] {
  const value = /^-[A-Za-z0-9]/.test(word) ? word.slice(2) : word.startsWith("-") ? "" : word;
  return value.startsWith("@") ? [value, value.slice(1)] : [value];
}

const isFolder = (folder: string): boolean => {
  try {
    return statSync(folder).isDirectory();
  } catch {
    return false;
  }
};

/** The file words of a command, and the folders it may read them from. */
function placedWords(command: string, cwd: string): { words: Set<string>; folders: string[] } {
  const words = new Set(fileWords(command).flatMap(fileSpellings));
  words.delete("");
  const named = [...command.matchAll(DIR_OPTION)].map((m) => path.resolve(cwd, m[1] as string));
  // A script written by a heredoc can name any number of folders; only real ones count, and not endlessly.
  const folders = [...new Set([...visitedFolders(command, cwd).folders, ...named])].filter((f, i) => i === 0 || isFolder(f));
  return { words, folders: folders.slice(0, MAX_FOLDERS) };
}

/** Could a pattern in this word match one of the names? Case does not matter here. */
function mayMatch(word: string, names: readonly string[]): boolean {
  return word.split(/[\\/]/).some((part) => {
    if (!GLOB.test(part)) return false;
    const matcher = new RegExp(nameMatcher(part).source, "is");
    return names.some((name) => matcher.test(name));
  });
}

/**
 * Every path a word of this command may name: as typed from each folder it runs in, and where its
 * links lead. A pattern that could match one of `wanted` is filled in with what it matches there.
 */
export function bashPaths(command: string, cwd: string, platform: Platform, wanted: readonly string[]): string[] {
  const api = platform === "win32" ? path.win32 : path.posix;
  const { words, folders } = placedWords(command, cwd);
  const seen = disk();
  const paths = new Set<string>();
  for (const folder of folders) {
    // Links in the working folder's own path are not the command's doing.
    const base = resolveRealTarget(".", folder, platform) ?? folder;
    for (const word of words) {
      const expanded = expandVariables(word, folder);
      paths.add(api.resolve(folder, expanded));
      // Another platform's disk cannot be looked at. A loop or too many matches leave no target:
      // the secret check already refuses those.
      if (platform !== process.platform) continue;
      for (const { target } of follow(expanded, base, platform, seen, mayMatch(expanded, wanted)) ?? []) {
        if (target !== undefined) paths.add(target);
      }
    }
  }
  return [...paths];
}

/** Every word of this command, or file a pattern in it matches, that goes through a link. */
export function bashLinks(command: string, cwd: string, platform: Platform): LinkedWord[] {
  // Another platform's disk cannot be looked at.
  if (platform !== process.platform) return [];
  const api = platform === "win32" ? path.win32 : path.posix;
  const { words, folders } = placedWords(command, cwd);
  const seen = disk();
  const links = new Map<string, LinkedWord>();
  for (const folder of folders) {
    // Links in the working folder's own path are not the command's doing.
    const base = resolveRealTarget(".", folder, platform) ?? folder;
    for (const source of words) {
      const expanded = expandVariables(source, base);
      const reached = follow(expanded, base, platform, seen);
      if (reached === undefined) links.set(source, { word: source, source });
      for (const { name, target } of reached ?? []) {
        if (target === api.resolve(base, name)) continue;
        const word = name === expanded ? source : name;
        links.set(`${word}\0${target}`, { word, source, ...(target !== undefined ? { target } : {}) });
      }
    }
  }
  return [...links.values()];
}
