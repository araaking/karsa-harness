import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { realExistingSync } from "../core";
import type { ContextProvider } from "../core/hooks";
import { findGitRoot } from "./environment";

export const MAX_INSTRUCTIONS_CHARS = 40_000;
const FILE_NAME = "AGENTS.md";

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

/** Nearest AGENTS.md from cwd upward, stopping at the git root; cwd only when there is no git root. */
export function findProjectInstructions(cwd: string): string | undefined {
  const realCwd = realExistingSync(cwd);
  if (realCwd === undefined) return undefined;
  const start = resolve(cwd);
  const root = findGitRoot(realCwd);
  const boundary = root ?? realCwd;
  const check = (candidate: string): boolean => {
    if (!isFile(candidate)) return false;
    const realFile = realExistingSync(candidate);
    return realFile !== undefined && isInsideRoot(boundary, realFile);
  };
  if (root === undefined) {
    const candidate = join(start, FILE_NAME);
    return check(candidate) ? candidate : undefined;
  }
  let dir = realCwd;
  for (;;) {
    const candidate = join(dir, FILE_NAME);
    if (check(candidate)) return candidate;
    if (dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function createProjectInstructionsProvider({
  cwd,
  trusted = false,
}: {
  cwd: string;
  /** Must be `true` for a project's AGENTS.md to load (fail-closed by default). */
  trusted?: boolean;
}): ContextProvider {
  return {
    async blocks() {
      if (!trusted) return [];
      const path = findProjectInstructions(cwd);
      if (path === undefined) return [];
      let text: string;
      try {
        text = readFileSync(path, "utf8");
      } catch {
        return [];
      }
      if (text.length > MAX_INSTRUCTIONS_CHARS) {
        text =
          text.slice(0, MAX_INSTRUCTIONS_CHARS) +
          `\n[truncated: file has ${text.length} characters, only the first ${MAX_INSTRUCTIONS_CHARS} are shown]`;
      }
      return [`<project_instructions path="${path}">\n${text}\n</project_instructions>`];
    },
  };
}
