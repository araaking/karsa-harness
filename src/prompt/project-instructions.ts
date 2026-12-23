// The project's instruction file (AGENTS.md or another configured name) as a context block. A file
// over the budget keeps whole sections and lists the rest, so nothing disappears without a trace.

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isSecretPath, realExistingSync } from "../core";
import type { ContextProvider } from "../core/hooks";
import { findGitRoot, findTrustRoot } from "./environment";

export const MAX_INSTRUCTIONS_CHARS = 40_000;
export const INSTRUCTION_FILES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];

/** A line that imports another file: `@relative/path.md`. */
const IMPORT_RE = /^@([^\s@]+\.md)\s*$/;
const HEADING_RE = /^#{1,6}\s+(.*)$/;
const FENCE_RE = /^\s*(?:```|~~~)/;
/** Sections with these words in the heading are kept before the others. */
const RULES_HEADING_RE = /git|secur|test|command|boundar|rule/i;

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The real path of `candidate` when it is a file that may be shown: inside `root` and not a secret. */
function readable(root: string, candidate: string): string | undefined {
  if (!isFile(candidate)) return undefined;
  const real = realExistingSync(candidate);
  if (real === undefined || !isInsideRoot(root, real)) return undefined;
  return isSecretPath(candidate) || isSecretPath(real) ? undefined : real;
}

/**
 * Nearest instruction file from cwd upward, stopping at the git root; cwd only when there is no git
 * root (or it is a git-managed home folder above). In each folder the first name of `files` that
 * exists wins.
 */
export function findProjectInstructions(
  cwd: string,
  files: readonly string[] = INSTRUCTION_FILES,
  homedir: string = osHomedir(),
): string | undefined {
  const realCwd = realExistingSync(cwd);
  if (realCwd === undefined) return undefined;
  const gitRoot = findGitRoot(realCwd);
  const root = gitRoot !== undefined && findTrustRoot(realCwd, homedir) === gitRoot ? gitRoot : undefined;
  const boundary = root ?? realCwd;
  let dir = root === undefined ? resolve(cwd) : realCwd;
  for (;;) {
    for (const name of files) {
      const candidate = join(dir, name);
      if (readable(boundary, candidate) !== undefined) return candidate;
    }
    if (root === undefined || dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A run of lines from one file. */
interface Part {
  file: string;
  /** 1-based line of `file` where `lines` starts. */
  line: number;
  lines: string[];
}

/** The import lines of a file: those outside code fences. */
function importLines(lines: readonly string[]): { index: number; target: string }[] {
  const found: { index: number; target: string }[] = [];
  let fenced = false;
  for (const [index, line] of lines.entries()) {
    if (FENCE_RE.test(line)) fenced = !fenced;
    const target = fenced ? undefined : IMPORT_RE.exec(line)?.[1];
    if (target !== undefined) found.push({ index, target });
  }
  return found;
}

/**
 * The files behind the project instructions, for the permission gate: the instruction file, what it
 * imports (a file not made yet included) and where links among them lead.
 */
export function projectInstructionFiles(cwd: string, files?: readonly string[], homedir?: string): string[] {
  const path = findProjectInstructions(cwd, files, homedir);
  if (path === undefined) return [];
  let imported: string[] = [];
  try {
    imported = importLines(readFileSync(path, "utf8").split("\n")).map((i) => resolve(dirname(path), i.target));
  } catch {
    // Unreadable now: the file itself is still named.
  }
  return [path, ...imported].flatMap((file) => {
    const real = realExistingSync(file);
    return real === undefined || real === file ? [file] : [file, real];
  });
}

/** The file as parts, with each import line (one level deep) replaced by the imported file. */
function expand(path: string, boundary: string): Part[] {
  const loaded = new Set([realExistingSync(path)]);
  const lines = readFileSync(path, "utf8").split("\n");
  const parts: Part[] = [];
  let start = 0;
  for (const { index: i, target } of importLines(lines)) {
    const candidate = resolve(dirname(path), target);
    const real = readable(boundary, candidate);
    if (real === undefined || loaded.has(real)) continue;
    loaded.add(real);
    if (i > start) parts.push({ file: path, line: start + 1, lines: lines.slice(start, i) });
    parts.push({ file: candidate, line: 1, lines: readFileSync(candidate, "utf8").split("\n") });
    start = i + 1;
  }
  if (lines.length > start) parts.push({ file: path, line: start + 1, lines: lines.slice(start) });
  return parts;
}

interface Section {
  title: string;
  file: string;
  line: number;
  text: string;
}

/** Splits at headings (not those inside code fences). Text before the first heading belongs to it. */
function sections(parts: readonly Part[]): Section[] {
  const out: Section[] = [];
  let headings = 0;
  for (const part of parts) {
    let fenced = false;
    let current: { title: string; line: number; lines: string[] } | undefined;
    const flush = () => {
      if (current) out.push({ title: current.title, file: part.file, line: current.line, text: current.lines.join("\n") });
    };
    for (const [i, line] of part.lines.entries()) {
      if (FENCE_RE.test(line)) fenced = !fenced;
      const title = fenced ? undefined : HEADING_RE.exec(line)?.[1];
      // The preamble of the whole text stays in one piece with the first heading.
      if (!current || (title !== undefined && (headings > 0 || out.length > 0))) {
        flush();
        current = { title: title ?? "(start of file)", line: part.line + i, lines: [] };
      }
      if (title !== undefined) {
        headings++;
        current.title = title;
      }
      current.lines.push(line);
    }
    flush();
  }
  return out;
}

/**
 * Fits the instructions into `maxChars`. The first section is kept (cut at half the budget). The
 * others are added shortest first, those about git, security, tests, commands, boundaries or rules
 * before the rest, and shown in document order. Every section left out is listed with file and line.
 */
function fit(all: readonly Section[], root: string, maxChars: number): string {
  const where = (s: Section, line = s.line) => `${relative(root, s.file) || s.file}:${line}`;
  const head = all[0]!;
  const headLimit = Math.floor(maxChars / 2);
  let headText = head.text;
  const missing: string[] = [];
  if (headText.length > headLimit) {
    const newline = headText.lastIndexOf("\n", headLimit);
    headText = headText.slice(0, newline > headLimit / 2 ? newline : headLimit);
    missing.push(`- rest of "${head.title}" (${where(head, head.line + headText.split("\n").length)})`);
  }
  const rest = all.slice(1);
  const entry = (s: Section) => `- ${s.title.slice(0, 80)} (${where(s)})`;
  const note =
    "These parts of the project instructions did not fit here. Before you act in one of these areas, read that part of the file with the `read` tool.";
  let used = headText.length + note.length + 2 + [...missing, ...rest.map(entry)].reduce((n, l) => n + l.length + 1, 0);
  const rank = (s: Section) => (RULES_HEADING_RE.test(s.title) ? 0 : 1);
  const kept = new Set<Section>();
  for (const s of [...rest].sort((a, b) => rank(a) - rank(b) || a.text.length - b.text.length)) {
    const cost = s.text.length + 1 - (entry(s).length + 1);
    if (used + cost > maxChars) continue;
    used += cost;
    kept.add(s);
  }
  missing.push(...rest.filter((s) => !kept.has(s)).map(entry));
  const body = [headText, ...rest.filter((s) => kept.has(s)).map((s) => s.text)].join("\n");
  if (missing.length === 0) return body;
  // Thousands of headings: even the list is bounded.
  let listed = 0;
  for (let size = 0; listed < missing.length && size + missing[listed]!.length < maxChars / 4; listed++) {
    size += missing[listed]!.length + 1;
  }
  const more = missing.length - listed;
  const tail = more > 0 ? [`- and ${more} more sections: read the rest of the file`] : [];
  return [body, "", note, ...missing.slice(0, listed), ...tail].join("\n");
}

export function createProjectInstructionsProvider({
  cwd,
  trusted = false,
  files = INSTRUCTION_FILES,
  maxChars = MAX_INSTRUCTIONS_CHARS,
  homedir = osHomedir(),
  userFile,
}: {
  cwd: string;
  /** Must be `true` for a project's instructions to load (fail-closed by default). */
  trusted?: boolean;
  /** File names looked for in each folder; the first that exists wins. */
  files?: readonly string[];
  maxChars?: number;
  /** A git-managed home folder is not the root of its sub-folders. Default `os.homedir()`. */
  homedir?: string | undefined;
  /** Optional user-global instruction file (e.g. `<home>/AGENTS.md`), loaded before project instructions regardless of trust (F1-15). */
  userFile?: string | undefined;
}): ContextProvider {
  return {
    async blocks() {
      const blocks: string[] = [];
      // What the user's file takes of `max_chars`: at most half of it.
      let userChars = 0;
      // It may be a link into a dotfiles folder, but not one to a secret file.
      const userReal = userFile !== undefined && isFile(userFile) ? realExistingSync(userFile) : undefined;
      if (userFile !== undefined && userReal !== undefined && !isSecretPath(userFile) && !isSecretPath(userReal)) {
        try {
          let userText = readFileSync(userFile, "utf8");
          if (userText.trim() !== "") {
            const cap = Math.floor(maxChars / 2);
            userChars = Math.min(userText.length, cap);
            if (userText.length > cap) userText = `${userText.slice(0, cap)}\n[truncated]`;
            blocks.push(`<project_instructions path="${userFile}" scope="user">\n${userText}\n</project_instructions>`);
          }
        } catch {
          // ignore unreadable user instruction file
        }
      }
      if (!trusted) return blocks;
      const path = findProjectInstructions(cwd, files, homedir);
      if (path === undefined) return blocks;
      const root = findTrustRoot(realExistingSync(cwd)!, homedir);
      let parts: Part[];
      try {
        parts = expand(path, root);
      } catch {
        return blocks;
      }
      let text = parts.map((p) => p.lines.join("\n")).join("\n");
      const remaining = maxChars - userChars;
      if (text.length > remaining) text = fit(sections(parts), root, remaining);
      blocks.push(`<project_instructions path="${path}">\n${text}\n</project_instructions>`);
      return blocks;
    },
  };
}

/**
 * Lazy nested `AGENTS.md` hook (F1-15): attaches subfolder instruction files once when a file
 * beneath them is touched. Trusted folders only; resets after compaction and forks per sub-agent.
 * One result gets at most `maxChars` of them; what does not fit comes with a later one.
 */
export function createNestedInstructionsHook({
  root,
  cwd = root,
  trusted,
  files = INSTRUCTION_FILES,
  maxChars = MAX_INSTRUCTIONS_CHARS,
  homedir,
}: {
  root: string;
  cwd?: string;
  trusted: boolean;
  files?: readonly string[];
  maxChars?: number;
  homedir?: string | undefined;
}) {
  const realRoot = realExistingSync(root) ?? root;
  // Already in the session context: the project's instruction file and what it imports.
  const inContext = projectInstructionFiles(cwd, files, homedir);
  const create = () => {
    const shown = new Set<string>(inContext);
    return {
      async afterToolCall(
        call: { id: string; name: string; args: unknown },
        result: { content: { type: string; text?: string }[]; details?: unknown; isError?: boolean },
      ) {
        if (!trusted || !["read", "write", "edit"].includes(call.name)) return result;
        const targetRaw = (call.args as { path?: unknown } | null)?.path;
        if (typeof targetRaw !== "string") return result;
        const real = realExistingSync(resolve(cwd, targetRaw));
        if (!real || !isInsideRoot(realRoot, real)) return result;
        const added: string[] = [];
        let room = maxChars;
        let dir = dirname(real);
        while (isInsideRoot(realRoot, dir) && dir !== realRoot) {
          // As at the root, the first name of the list that exists is the folder's file.
          const name = files.find((n) => readable(realRoot, join(dir, n)) !== undefined);
          const candidate = name === undefined ? undefined : join(dir, name);
          const cReal = candidate === undefined ? undefined : readable(realRoot, candidate);
          if (candidate !== undefined && cReal !== undefined && !shown.has(cReal)) {
            try {
              let body = readFileSync(cReal, "utf8");
              const size = Math.min(body.length, maxChars);
              if (size <= room) {
                room -= size;
                shown.add(cReal);
                if (body.length > maxChars) body = `${body.slice(0, maxChars)}\n[truncated]`;
                const safe = body.replace(/<(?=\s*\/\s*project_instructions)/gi, "&lt;");
                added.push(`\n<project_instructions path="${candidate}">\n${safe}\n</project_instructions>`);
              }
            } catch {
              // skip unreadable nested file
            }
          }
          const parent = dirname(dir);
          if (parent === dir) break;
          dir = parent;
        }
        if (added.length === 0) return result;
        return { ...result, content: [...result.content, ...added.map((text) => ({ type: "text" as const, text }))] };
      },
      reset: () => shown.clear(),
      fork: create,
    };
  };
  return create();
}
