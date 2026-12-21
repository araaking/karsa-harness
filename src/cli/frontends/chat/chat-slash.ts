// Slash-command words: argument splitting, the live menu and Tab completion.

import { PERMISSION_MODES, type PermissionMode } from "../../../config";
import type { SlashMenuItem } from "../../ui/chat-input";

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

const SLASH_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
  skills: ["list", "add", "view", "remove"],
  mcp: ["list", "add", "enable", "disable", "remove"],
  plan: ["on", "off", "status"],
  perm: [...PERMISSION_MODES],
};

export const PERMISSION_MODE_DESC: Readonly<Record<PermissionMode, string>> = {
  strict: "Ask before every edit, write, and bash command (incl. read-only bash)",
  ask: "Auto-allow safe reads; ask before edits, writes, and mutating bash",
  "auto-edit": "Auto-approve edits/writes inside the project; still ask for bash",
  auto: "Auto-approve safe tools and bash (still guards secrets, .git, hard-deny)",
};

const SLASH_ARGS_REQUIRED = new Set(["queue"]);

export function buildSlashMenuItems(
  line: string,
  commands: readonly { name: string; description: string; argumentHint?: string }[],
): SlashMenuItem[] {
  if (!line.startsWith("/")) return [];
  const subMatch = /^\/([a-z0-9_-]+)\s+(\S*)$/i.exec(line);
  if (subMatch) {
    const cmd = subMatch[1]!.toLowerCase();
    const partial = subMatch[2]!.toLowerCase();
    const subs = SLASH_SUBCOMMANDS[cmd];
    if (!subs) return [];
    const matches = subs.filter((s) => s.startsWith(partial));
    return matches.map((sub) => ({
      name: `${cmd} ${sub}`,
      label: `/${cmd} ${sub}`,
      insertText: `/${cmd} ${sub}${sub === "add" || sub === "remove" || sub === "view" || sub === "enable" || sub === "disable" ? " " : ""}`,
      needsArgs: sub === "add" || sub === "remove" || sub === "view" || sub === "enable" || sub === "disable",
    }));
  }
  if (/\s/.test(line)) return [];
  const prefix = line.slice(1).toLowerCase();
  return commands
    .filter((c) => c.name.startsWith(prefix))
    .map((c) => ({
      name: c.name,
      label: `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`,
      ...(c.description ? { description: c.description } : {}),
      insertText: SLASH_ARGS_REQUIRED.has(c.name) ? `/${c.name} ` : `/${c.name}`,
      needsArgs: SLASH_ARGS_REQUIRED.has(c.name),
    }));
}

/** Tab-completer for `/commands` and known subcommands inside `karsa chat`. */
export function completeSlashLine(line: string, commandNames: readonly string[]): [string[], string] {
  if (!line.startsWith("/")) return [[], line];
  const subMatch = /^\/([a-z0-9_-]+)\s+(\S*)$/i.exec(line);
  if (subMatch) {
    const cmd = subMatch[1]!.toLowerCase();
    const partial = subMatch[2]!.toLowerCase();
    const subs = SLASH_SUBCOMMANDS[cmd];
    if (!subs) return [[], line];
    const hits = subs.filter((s) => s.startsWith(partial)).map((s) => `/${cmd} ${s}`);
    return [hits.length > 0 ? hits : [], line];
  }
  if (/\s/.test(line)) return [[], line];
  const prefix = line.slice(1).toLowerCase();
  const hits = commandNames.filter((n) => n.startsWith(prefix)).map((n) => `/${n}`);
  return [hits, line];
}
