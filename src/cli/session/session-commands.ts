// Command registry of a session host: slash-style commands a front-end can dispatch by name
// (`host.runCommand`, or a whole typed line with `host.dispatchLine`). Built-in commands are marked
// protected so markdown commands never shadow them.

import { existsSync } from "node:fs";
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
  /** May run while a turn is running: it only reads, or flips a setting the running loop reads live. */
  midTurn?: boolean;
  /** Answers when typed, but is not listed (a command that is not available here). */
  hidden?: boolean;
}

export interface ListedCommand {
  name: string;
  description: string;
  argumentHint?: string;
  builtin: boolean;
}

export interface CommandContext {
  /** Aborted when the user gives up on the command (Ctrl+C). */
  signal?: AbortSignal;
}

export type CommandHandler = (args: string, context?: CommandContext) => CommandResult | Promise<CommandResult>;

export interface CommandRegistry {
  register(name: string, handler: CommandHandler, meta?: CommandMeta): boolean;
  has(name: string): boolean;
  runsMidTurn(name: string): boolean;
  names(): string[];
  list(): ListedCommand[];
  run(name: string, args: string, context?: CommandContext): Promise<CommandResult>;
}

export function createCommandRegistry(): CommandRegistry {
  const handlers = new Map<string, { handler: CommandHandler; meta: ListedCommand; midTurn: boolean; hidden: boolean }>();
  const key = (name: string) => name.replace(/^\//, "").toLowerCase();
  return {
    register(name, handler, meta = {}) {
      const k = key(name);
      const existing = handlers.get(k);
      if (existing?.meta.builtin && !meta.builtin) return false;
      handlers.set(k, {
        handler,
        midTurn: meta.midTurn === true,
        hidden: meta.hidden === true,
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
    runsMidTurn: (name) => handlers.get(key(name))?.midTurn === true,
    names: () => [...handlers.keys()].sort(),
    list: () =>
      [...handlers.values()]
        .filter((v) => !v.hidden)
        .map((v) => v.meta)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    async run(name, args, context) {
      const entry = handlers.get(key(name));
      if (!entry) return { handled: false };
      return entry.handler(args, context);
    },
  };
}

/** The one slash pipeline: parse the line, look the command up, run it. */
export async function dispatchLine(registry: CommandRegistry, text: string, context?: CommandContext): Promise<Dispatched> {
  const slash = parseSlashInput(text);
  if (slash === undefined) return { kind: "unknown" };
  const result = await registry.run(slash.name, slash.args, context);
  if (!result.handled) return { kind: "unknown", slash };
  if (result.exit) return { kind: "exit", output: result.output ?? "" };
  if (result.prompt !== undefined) return { kind: "prompt", text: result.prompt };
  return { kind: "output", output: result.output ?? "" };
}

/**
 * The slash pipeline for a line typed while a turn runs. `unknown` means plain text, to steer the turn
 * with. A command line never does that: it runs (`midTurn` commands) or is answered with a refusal.
 */
export async function dispatchMidTurn(registry: CommandRegistry, text: string): Promise<Dispatched> {
  const slash = parseSlashInput(text);
  if (slash === undefined) return { kind: "unknown" };
  if (registry.runsMidTurn(slash.name)) return dispatchLine(registry, text);
  if (registry.has(slash.name)) return { kind: "output", output: `/${slash.name} is available after the current turn.` };
  // `/tmp is full` is a remark about a folder, not a command.
  if (existsSync(`/${slash.raw}`)) return { kind: "unknown", slash };
  return { kind: "output", output: `Unknown command /${slash.raw}: it was not sent to the model.` };
}

/** Commands that need Karsa's own agent: typed with an external engine, they say so. */
export function registerUnavailable(registry: CommandRegistry, label: string, names: readonly string[]): void {
  for (const name of names) {
    registry.register(name, () => ({ handled: true, output: `Not available with ${label}: /${name} is for Karsa's own engine.` }), {
      builtin: true,
      hidden: true,
      midTurn: true,
    });
  }
}

/** A command handler that refuses arguments. */
export const noArgs =
  (name: string, fn: () => CommandResult | Promise<CommandResult>): CommandHandler =>
  (args) =>
    args !== "" ? { handled: true, output: `/${name} takes no arguments (got "${args}"). Type /help for the list.` } : fn();
