// Command registry of a session host: slash-style commands a front-end can dispatch by name
// (`host.runCommand`). Built-in commands are marked protected so markdown commands never shadow them.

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
