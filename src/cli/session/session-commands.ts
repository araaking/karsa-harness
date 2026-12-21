// Command registry of a session host: slash-style commands a front-end can dispatch by name
// (`host.runCommand`, or a whole typed line with `host.dispatchLine`). Built-in commands are marked
// protected so markdown commands never shadow them.

import { parseSlashInput, type SlashInput } from "./commands";

export interface CommandResult {
  /** False when no command of that name is registered (the caller may then treat the line as text). */
  handled: boolean;
  /** Text to show the user. */
  output?: string;
  /** Text to send to the model instead (for commands that expand to a prompt). */
  prompt?: string;
  /** True when the front-end should leave the session (`/exit`, `/quit`). */
  exit?: boolean;
}

/** What a typed line turned out to be (`dispatchLine`). */
export type Dispatched =
  /** A command expanded into this text for the model. */
  | { kind: "prompt"; text: string }
  /** A command answered by itself; `output` may be empty. */
  | { kind: "output"; output: string }
  /** The command asks to leave the session. */
  | { kind: "exit"; output: string }
  /** No command ran: the line is the front-end's to handle. `slash` is set when it looked like one. */
  | { kind: "unknown"; slash?: SlashInput };

export interface CommandMeta {
  description?: string;
  argumentHint?: string;
  /** Built-in commands cannot be overwritten by user/project markdown commands. */
  builtin?: boolean;
}

export interface ListedCommand {
  name: string;
  description: string;
  argumentHint?: string;
  builtin: boolean;
}

export type CommandHandler = (args: string) => CommandResult | Promise<CommandResult>;

export interface CommandRegistry {
  register(name: string, handler: CommandHandler, meta?: CommandMeta): boolean;
  has(name: string): boolean;
  names(): string[];
  list(): ListedCommand[];
  run(name: string, args: string): Promise<CommandResult>;
}

export function createCommandRegistry(): CommandRegistry {
  const handlers = new Map<string, { handler: CommandHandler; meta: ListedCommand }>();
  const key = (name: string) => name.replace(/^\//, "").toLowerCase();
  return {
    register(name, handler, meta = {}) {
      const k = key(name);
      const existing = handlers.get(k);
      if (existing?.meta.builtin && !meta.builtin) return false;
      handlers.set(k, {
        handler,
        meta: {
          name: k,
          description: meta.description ?? "",
          ...(meta.argumentHint !== undefined ? { argumentHint: meta.argumentHint } : {}),
          builtin: meta.builtin === true,
        },
      });
      return true;
    },
    has: (name) => handlers.has(key(name)),
    names: () => [...handlers.keys()].sort(),
    list: () => [...handlers.values()].map((v) => v.meta).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    async run(name, args) {
      const entry = handlers.get(key(name));
      if (!entry) return { handled: false };
      return entry.handler(args);
    },
  };
}

/** The one slash pipeline: parse the line, look the command up, run it. */
export async function dispatchLine(registry: CommandRegistry, text: string): Promise<Dispatched> {
  const slash = parseSlashInput(text);
  if (slash === undefined) return { kind: "unknown" };
  const result = await registry.run(slash.name, slash.args);
  if (!result.handled) return { kind: "unknown", slash };
  if (result.exit) return { kind: "exit", output: result.output ?? "" };
  if (result.prompt !== undefined) return { kind: "prompt", text: result.prompt };
  return { kind: "output", output: result.output ?? "" };
}

/** A command handler that refuses arguments. */
export const noArgs =
  (name: string, fn: () => CommandResult | Promise<CommandResult>): CommandHandler =>
  (args) =>
    args !== "" ? { handled: true, output: `/${name} takes no arguments (got "${args}"). Type /help for the list.` } : fn();
