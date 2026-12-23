// Shared slash-command parser and loader that populates a `CommandRegistry` from user/project
// markdown command files (`<home>/commands/*.md`, trusted `<cwd>/.agents/commands/*.md`).

import { commandsDir, projectCommandsDir } from "../../config";
import { expandCommand, loadCommands, type CommandDef } from "../../skills";
import type { CommandRegistry, ListedCommand } from "./session-commands";

export interface SlashInput {
  name: string;
  raw: string;
  args: string;
}

/**
 * `/word` or `/word args` at the start of a line; `word` may be `server:prompt` (an MCP prompt).
 * `name` is lower-cased (commands are not case sensitive); `raw` is the word as typed. A line like
 * `/tmp/x is broken` or `/etc/hosts` is NOT a command shape (the word must end at whitespace or the
 * end of the line) and goes to the model.
 */
export function parseSlashInput(text: string): SlashInput | undefined {
  const m = /^\/([A-Za-z0-9][A-Za-z0-9_-]*(?::[A-Za-z0-9_-]+)?)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!m) return undefined;
  return { name: (m[1] as string).toLowerCase(), raw: m[1] as string, args: (m[2] ?? "").trim() };
}

/** Splits command arguments at whitespace, honouring single and double quotes. */
export function splitCommandArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | undefined;
  let inTok = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inTok = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inTok) {
        out.push(cur);
        cur = "";
        inTok = false;
      }
      continue;
    }
    cur += ch;
    inTok = true;
  }
  if (inTok) out.push(cur);
  return out;
}

/** Loads markdown commands and registers them onto `registry` without overriding built-ins. */
export function registerMarkdownCommands(
  registry: CommandRegistry,
  opts: { home: string; cwd: string; projectTrusted: boolean; onWarning: (message: string) => void },
): CommandDef[] {
  const loaded = loadCommands({
    user: commandsDir(opts.home),
    ...(opts.projectTrusted ? { project: projectCommandsDir(opts.cwd) } : {}),
  });
  for (const w of loaded.warnings) opts.onWarning(w);
  for (const def of loaded.defs) {
    const added = registry.register(
      def.name,
      (args) => ({ handled: true, prompt: expandCommand(def, args) }),
      {
        description: def.description,
        ...(def.argumentHint !== undefined ? { argumentHint: def.argumentHint } : {}),
        builtin: false,
      },
    );
    if (!added) {
      opts.onWarning(`custom command "/${def.name}" was skipped because a built-in command has that name.`);
    }
  }
  return loaded.defs;
}

/** Formats the registry's commands into `/help` lines. */
export function formatRegistryHelp(commands: readonly ListedCommand[]): string {
  if (commands.length === 0) return "";
  const width = Math.max(...commands.map((c) => c.name.length + (c.argumentHint ? c.argumentHint.length + 1 : 0)), 10);
  return commands
    .map((c) => {
      const label = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`;
      return `  ${label.padEnd(width + 1)} ${c.description}`;
    })
    .join("\n");
}
