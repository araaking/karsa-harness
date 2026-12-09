import type { Tool } from "../core/types";
import { createBashTool } from "./bash";
import { createEditTool } from "./edit";
import { createReadTool } from "./read";
import { createWriteTool } from "./write";

export interface CreateToolsOptions {
  cwd: string;
  outputsDir: string;
  bash?: {
    shellPath?: string;
    /** Default 120. */
    timeoutS?: number;
    /** Default 600. */
    maxTimeoutS?: number;
    /** Variable names exempt from the KEY/SECRET/TOKEN filter. */
    envPassthrough?: string[];
  };
  /** Environment the child process starts from. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
}

export function createTools(options: CreateToolsOptions): Tool[] {
  const { cwd, outputsDir } = options;
  return [
    createReadTool({ cwd }),
    createWriteTool({ cwd }),
    createEditTool({ cwd }),
    createBashTool({ cwd, outputsDir, ...options.bash, baseEnv: options.baseEnv }),
  ];
}

export { resolveShell, ShellNotFoundError } from "./shell";
export type { ShellResolveOptions } from "./shell";
export { truncateMiddle, MAX_LINES, MAX_BYTES } from "./truncate";
