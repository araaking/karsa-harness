import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ContextProvider } from "../core/hooks";

export interface EnvironmentOptions {
  cwd: string;
  /** Extra folders the session may read in (ACP `additionalDirectories`). */
  additionalDirs?: string[];
  /** Shell description, e.g. a resolved bash path. Shown as "unknown" when absent. */
  shell?: string;
  /** Clock, injectable for tests. */
  now?: () => Date;
  /** Defaults to `process.platform`. */
  platform?: string;
}

/** Walks up from `start` looking for a `.git` entry (directory or file). Never spawns git. */
export function findGitRoot(start: string): string | undefined {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function osName(platform: string): string {
  switch (platform) {
    case "win32":
      return "Windows (win32)";
    case "darwin":
      return "macOS (darwin)";
    case "linux":
      return "Linux";
    default:
      return platform;
  }
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** Local date as YYYY-MM-DD. */
function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function createEnvironmentProvider(options: EnvironmentOptions): ContextProvider {
  return {
    async blocks() {
      const now = options.now ? options.now() : new Date();
      const platform = options.platform ?? process.platform;
      const gitRoot = findGitRoot(options.cwd);
      const lines = [
        `cwd: ${options.cwd}`,
        `os: ${osName(platform)}`,
        `shell: ${options.shell ?? "unknown"}`,
        `date: ${formatDate(now)}`,
      ];
      if (options.additionalDirs !== undefined && options.additionalDirs.length > 0) {
        lines.push(`additional_dirs: ${options.additionalDirs.join(", ")}`);
      }
      if (gitRoot !== undefined) lines.push(`git_root: ${gitRoot}`);
      return [`<environment>\n${lines.join("\n")}\n</environment>`];
    },
  };
}
