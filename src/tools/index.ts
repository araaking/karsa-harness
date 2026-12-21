import type { Message } from "../core";
import type { FileStateStore } from "../core/file-state";
import type { Tool } from "../core/types";
import type { LiveGroups } from "../shared/live-groups";
import { createBashTool } from "./bash";
import { createEditTool } from "./edit";
import { createReadTool } from "./read";
import { createGlobTool, createGrepTool, createLsTool } from "./search";
import { createTodoTool, todoEntriesFromMessages, TodoStore } from "./todo";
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
    /** Receives non-fatal shell warnings (the POSIX `sh` fallback). */
    onWarning?: (message: string) => void;
    /** Process-group registry for `cmd &` children. Default: the process-wide one (killed at exit). */
    liveGroups?: LiveGroups;
    /** Fold noisy output before the model sees it. Default true. */
    condense?: boolean;
  };
  /** Environment the child process starts from. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /** A resumed history to reseed the todo list from (its last recorded todo state wins). */
  resumeMessages?: readonly Message[];
  /**
   * Freshness tracker shared by read/edit/write (one per session): edit and write refuse an existing file the
   * model has not read, or that changed on disk since it did. Omitted = no check.
   */
  fileState?: FileStateStore;
  /** Maximum decoded size for image files returned by `read` (default 20 MB; 5 MB for Anthropic). */
  maxImageBytes?: number;
}

export function createTools(options: CreateToolsOptions): Tool[] {
  const { cwd, outputsDir } = options;
  const todoSeed = options.resumeMessages ? todoEntriesFromMessages(options.resumeMessages) : undefined;
  return [
    createReadTool({
      cwd,
      outputsDir,
      ...(options.fileState ? { fileState: options.fileState } : {}),
      ...(options.maxImageBytes !== undefined ? { maxImageBytes: options.maxImageBytes } : {}),
    }),
    createWriteTool({ cwd, ...(options.fileState ? { fileState: options.fileState } : {}) }),
    createEditTool({ cwd, ...(options.fileState ? { fileState: options.fileState } : {}) }),
    createBashTool({ cwd, outputsDir, ...options.bash, baseEnv: options.baseEnv }),
    createGrepTool({ cwd }),
    createGlobTool({ cwd }),
    createLsTool({ cwd }),
    createTodoTool({ store: new TodoStore(todoSeed) }),
  ];
}

export { ASK_USER_TOOL, createAskUserTool, MAX_ASK_USER_OPTIONS } from "./ask-user";
export { isShFallback, resolveShell, SH_FALLBACK_WARNING, ShellNotFoundError } from "./shell";
export type { ShellResolveOptions } from "./shell";
export { truncateMiddle, MAX_LINES, MAX_BYTES } from "./truncate";
export { createGrepTool, createGlobTool, createLsTool } from "./search";
export {
  createTodoTool,
  encodeTodoMarker,
  renderTodoText,
  todoEntriesFromMessages,
  TodoStore,
  TODO_MARKER,
  TODO_TOOL,
  type TodoEntry,
  type TodoStatus,
} from "./todo";
