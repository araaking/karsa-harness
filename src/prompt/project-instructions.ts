import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

/** Nearest AGENTS.md from cwd upward, stopping at the git root; cwd only when there is no git root. */
export function findProjectInstructions(cwd: string): string | undefined {
  const start = resolve(cwd);
  const root = findGitRoot(start);
  if (root === undefined) {
    const candidate = join(start, FILE_NAME);
    return isFile(candidate) ? candidate : undefined;
  }
  let dir = start;
  for (;;) {
    const candidate = join(dir, FILE_NAME);
    if (isFile(candidate)) return candidate;
    if (dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export function createProjectInstructionsProvider({ cwd }: { cwd: string }): ContextProvider {
  return {
    async blocks() {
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
