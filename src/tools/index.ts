import type { Message } from "../core";
import type { Tool } from "../core/types";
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
  };
  /** Environment the child process starts from. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /** A resumed history to reseed the todo list from (its last recorded todo state wins). */
  resumeMessages?: readonly Message[];
}

export function createTools(options: CreateToolsOptions): Tool[] {
  const { cwd, outputsDir } = options;
  const todoSeed = options.resumeMessages ? todoEntriesFromMessages(options.resumeMessages) : undefined;
  return [
    createReadTool({ cwd }),
    createWriteTool({ cwd }),
    createEditTool({ cwd }),
    createBashTool({ cwd, outputsDir, ...options.bash, baseEnv: options.baseEnv }),
    createGrepTool({ cwd }),
    createGlobTool({ cwd }),
    createLsTool({ cwd }),
    createTodoTool({ store: new TodoStore(todoSeed) }),
  ];
}

export { resolveShell, ShellNotFoundError } from "./shell";
export type { ShellResolveOptions } from "./shell";
export { truncateMiddle, MAX_LINES, MAX_BYTES } from "./truncate";
export { createGrepTool, createGlobTool, createLsTool, globToRegExp } from "./search";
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
