// `karsa chat`: interactive terminal chat loop (rich inline ANSI on TTY, plain text on pipes).

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pkg from "../../package.json";
import {
  DEFAULT_COMPACTION,
  PERMISSION_MODES,
  isFolderTrusted,
  projectSkillsDir,
  sessionOutputsDir,
  setFolderTrusted,
  type PermissionMode,
} from "../config";
import { findGitRoot } from "../prompt";
import {
  DEFAULT_COMPACTION_SETTINGS,
  estimateMessagesChars,
  sniffImageBytes,
  type AskPermission,
  type AskUser,
  type Message,
} from "../core";
import { imageByteLimitForConfig } from "./llm";
import { formatRegistryHelp, parseSlashInput } from "./commands";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createTerminalAsk } from "./ask";
import { readChatLine, type SlashMenuItem } from "./chat-input";
import { readClipboardImage } from "./clipboard";
import { createLineReader, type LineReader } from "./io";
import {
  buildMcpAddSpec,
  collectMcpEntries,
  describeMcpServer,
  formatMcpEntries,
  removeMcpServer,
  setMcpServerEnabled,
  upsertMcpServer,
} from "./mcp";
import { createNotices } from "./notices";
import { interactiveSelect, isRawTty, PromptCancelledError, style } from "./prompt-ui";
import { createRenderer, type RenderUsageSnapshot } from "./render";
import { createSessionHost, type SessionHost } from "./session-host";
import { loadCliConfig, parseSessionMode } from "./session";
import { formatListedSession, listStoredSessions, type ListedSession } from "./acp-store";
import {
  branchStoredSession,
  loadSessionForChat,
  parseBranchAt,
  type StoredSession,
} from "./session-store";
import { inspectProjectTrustFiles, resolveFolderTrust } from "./session-toolset";
import { formatSkillsList, installSkillSource, listInstalledSkills, removeUserSkill } from "./skills";
import { getColumns, renderCallout, renderHeaderBlock, stripTerminalControls, type TtyOutStream } from "./tui";

export const CHAT_HELP = `Usage: karsa chat [options]

Starts an interactive session in the current folder. Permission questions are asked here.

Options:
      --allow <x>       Allow a tool by name, or a bash command by prefix, without asking (repeatable)
      --allow-all       Allow every tool call except those marked irreversible, without asking
                        (hard-denied commands are still refused)
      --permission <m>  Permission mode: strict, ask (default), auto-edit, or auto
      --model <id>      Use this model instead of the one in the config
      --mode <m>        minimal (read-only tools only), standard, or parallel (concurrent tools)
      --show-thinking   Show the model's thinking while it works (see also [ui] show_thinking)
      --resume <id>     Continue an earlier session (a session id, or "last"): looked up in
                        this folder first, then in every project; a path works too. It keeps
                        writing to the same log and runs in that session's own folder
      --list            List this folder's sessions and leave (see also: karsa sessions)
      --branch <id>     Start a new session from a copy of an earlier session's log, then chat
                        in the branch; the original is untouched
      --at <seq>        With --branch: copy entries up to this seq instead of the whole log
  -h, --help            Show this help

In the chat:
  /help                 List the commands
  /sessions             List this folder's sessions
  /new                  Start a fresh session in this folder
  /resume [id|last]     Pick an earlier session interactively, or switch to one by id/path
  /compact              Compact the earlier conversation into a summary, freeing the window
  /skills [subcmd]      List, add (<path|url>), view, or remove user skills
  /mcp [subcmd]         List, add, enable, disable, or remove MCP servers
  /checkpoints          List workspace checkpoints (taken automatically at each prompt)
  /undo                 Restore the workspace to before the last prompt; repeat it to go
                        further back (gitignored and secret files are not restored)
  /plan [on|off]        Toggle read-only plan mode (mutating tools are blocked)
  /perm [mode]          Set permission mode: strict | ask | auto-edit | auto
  /queue <text>         Queue a follow-up prompt (or /dequeue to cancel queued follow-ups)
  /paste [caption]      Attach an image from your clipboard (also Ctrl+V at the prompt)
  image:<path>          Send an image file (png, jpg, gif, webp), or just paste/drag its path:
                        /path/to/shot.png what changed here?
  /exit, /quit          Leave
  Ctrl+C                Stops the running turn; at the prompt it leaves

While you chat, Karsa may review the conversation in the background and save what is worth
keeping (memory, skills). See [review] in the config; it can be turned off.
`;

export const CHAT_COMMANDS_HELP = `Commands:
  /help                 Show this list
  /sessions             List this folder's sessions
  /new                  Start a fresh session (clears current context)
  /resume [id|last]     Pick an earlier session (arrow keys on a TTY) or switch by id/path
  /compact              Compact the earlier conversation into a summary, freeing context
  /skills [subcmd]      Manage skills: list | add <path|url> [--force] | view <name> | remove <name>
  /mcp [subcmd]         Manage MCP: list | add <name> <url|cmd...> | enable/disable/remove <name>
  /checkpoints          List workspace checkpoints (automatic at each prompt)
  /undo                 Restore the workspace files to before the last prompt (repeat to go
                        further back; gitignored and secret files are not restored)
  /plan                 Toggle read-only plan mode (/plan on|off|status)
  /perm [mode]          Set permission mode: strict | ask | auto-edit | auto
  /queue <msg>          Queue a follow-up prompt (/dequeue clears queued follow-ups)
  /paste [caption]      Send an image from your clipboard (also Ctrl+V on TTY; or paste a path)
  /exit                 Leave the chat (also /quit, or Ctrl+C at the prompt)
Ctrl+C while the model is working stops that turn.
Anything else you type is sent to the model (while running in a terminal, lines you type steer the turn).`;

const CHAT_OPTIONS = {
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  permission: { type: "string" },
  model: { type: "string" },
  mode: { type: "string" },
  "show-thinking": { type: "boolean" },
  resume: { type: "string" },
  branch: { type: "string" },
  at: { type: "string" },
  list: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

const IMAGE_MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function normalizeImagePath(raw: string): string {
  let p = raw.trim();
  if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
    p = p.slice(1, -1);
  }
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p);
    } catch {
      // Leave unchanged so the caller reports a clear file error.
    }
  }
  // Unescape shell-escaped spaces from terminal drag-and-drop (`/path/my\ shot.png`).
  p = p.replace(/\\ /g, " ");
  return p;
}

function splitLeadingPath(input: string): { rawPath: string; caption?: string } | undefined {
  if (input.startsWith('"') || input.startsWith("'")) {
    const q = input[0]!;
    const close = input.indexOf(q, 1);
    if (close <= 1) return undefined;
    const rawPath = input.slice(0, close + 1);
    const caption = input.slice(close + 1).trim();
    return { rawPath, ...(caption ? { caption } : {}) };
  }
  // Consume non-whitespace plus `\ ` escaped spaces (macOS/Linux drag-and-drop).
  const m = /^((?:\\ |\S)+)(?:\s+([\s\S]*))?$/.exec(input);
  if (!m) return undefined;
  const rawPath = m[1]!;
  const caption = m[2]?.trim();
  return { rawPath, ...(caption ? { caption } : {}) };
}

function looksLikeExplicitPath(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw.startsWith("~/") ||
    raw.startsWith("file://") ||
    raw.startsWith('"') ||
    raw.startsWith("'") ||
    /^[A-Za-z]:[\\/]/.test(raw)
  );
}

/**
 * A chat line that means "send this image":
 * - `image:<path> [caption…]`
 * - a bare single-token path ending in an image extension (`shot.png`, `C:\pics\a.jpg`)
 * - a pasted/dragged path (`/path/shot.png`, `~/shot.png`, `file:///...`, quoted, or `\ ` escaped)
 *   optionally followed by a caption.
 */
export function parseImageLine(line: string): { path: string; caption?: string } | undefined {
  const t = line.trim();
  if (t.toLowerCase().startsWith("image:")) {
    const rest = t.slice("image:".length).trim();
    if (rest === "") return undefined;
    const split = splitLeadingPath(rest);
    if (!split) return undefined;
    const path = normalizeImagePath(split.rawPath);
    if (!IMAGE_MEDIA[extname(path).toLowerCase()]) return undefined;
    return { path, ...(split.caption ? { caption: split.caption } : {}) };
  }
  const split = splitLeadingPath(t);
  if (!split) return undefined;
  const path = normalizeImagePath(split.rawPath);
  if (!IMAGE_MEDIA[extname(path).toLowerCase()]) return undefined;
  // Bare relative filenames without caption stay supported; unprefixed paths WITH caption require a path shape.
  if (split.caption && !looksLikeExplicitPath(split.rawPath)) return undefined;
  return { path, ...(split.caption ? { caption: split.caption } : {}) };
}

/** The chat's built-in slash commands (lower case). */
export const CHAT_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "exit",
  "quit",
  "help",
  "compact",
  "undo",
  "checkpoints",
  "sessions",
  "new",
  "resume",
  "skills",
  "mcp",
  "plan",
  "perm",
  "queue",
  "dequeue",
  "paste",
]);

/** Re-export of the shared slash-line parser. */
export const parseSlashLine = parseSlashInput;

export const EXIT_REVIEW_NOTICE =
  "Reviewing the session to save what is worth keeping... press Ctrl+C to skip";

async function pathExists(p: string): Promise<boolean> {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

function shortCwd(cwd: string, home?: string): string {
  let shown = cwd;
  if (home && cwd.startsWith(home)) shown = `~${cwd.slice(home.length)}`;
  if (shown.length <= 44) return shown;
  const leaf = basename(shown);
  const parent = basename(dirname(shown));
  return parent && parent !== shown ? `…/${parent}/${leaf}` : `…/${shown.slice(-40)}`;
}

function formatShortAge(iso: string, nowMs: number): string {
  const diffS = Math.max(0, Math.round((nowMs - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffS)) return iso.slice(0, 10);
  if (diffS < 60) return `${diffS}s ago`;
  if (diffS < 3600) return `${Math.floor(diffS / 60)}m ago`;
  if (diffS < 86400) return `${Math.floor(diffS / 3600)}h ago`;
  if (diffS < 86400 * 14) return `${Math.floor(diffS / 86400)}d ago`;
  return iso.slice(0, 10);
}

function splitCommandArgs(raw: string): string[] {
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

const PERMISSION_MODE_DESC: Readonly<Record<PermissionMode, string>> = {
  strict: "Ask before every edit, write, and bash command (incl. read-only bash)",
  ask: "Auto-allow safe reads; ask before edits, writes, and mutating bash",
  "auto-edit": "Auto-approve edits/writes inside the project; still ask for bash",
  auto: "Auto-approve safe tools and bash (still guards secrets, .git, hard-deny)",
};

function parsePermissionMode(raw: string | undefined): PermissionMode | undefined {
  if (raw === undefined) return undefined;
  const val = raw.trim().toLowerCase();
  if ((PERMISSION_MODES as readonly string[]).includes(val)) return val as PermissionMode;
  throw new CliError(`--permission must be one of: ${PERMISSION_MODES.join(", ")} (got "${raw}").`, 2);
}

const SLASH_ARGS_REQUIRED = new Set(["queue"]);

function buildSlashMenuItems(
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

function previewResumedMessages(messages: readonly Message[], limit = 4): string[] {
  const picked: string[] = [];
  for (let i = messages.length - 1; i >= 0 && picked.length < limit; i--) {
    const m = messages[i]!;
    if (m.role !== "user" && m.role !== "assistant") continue;
    const text = m.content
      .filter((c): c is { type: "text"; text: string } => c.type === "text")
      .map((c) => c.text)
      .filter((t) => !t.startsWith("<environment>") && !t.startsWith("<skills>") && !t.startsWith("<project_instructions>") && !t.startsWith("<memory"))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    const clipped = text.length > 96 ? `${text.slice(0, 93)}...` : text;
    picked.unshift(`  ${m.role === "user" ? "you" : "karsa"}: ${clipped}`);
  }
  return picked;
}

export async function chatCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: CHAT_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(CHAT_HELP);
    return 0;
  }
  const color = deps.stdout.isTTY === true && deps.env.NO_COLOR === undefined;
  const pretty = color;
  const rawTty = isRawTty(deps.stdin, deps.stdout);
  const s = style(color);
  const out = (line: string) => void deps.stdout.write(`${line}\n`);
  const ttyOut = deps.stdout as TtyOutStream;
  let suppressUntrustedWarning = false;
  const warn = (m: string) => {
    if (suppressUntrustedWarning && m.includes("not trusted")) return;
    deps.stderr.write(pretty ? `${s.yellow("│")} ${s.dim(m)}\n` : `warning: ${m}\n`);
  };
  const promptedTrustRoots = new Set<string>();
  const untrustedSkippedRoots = new Set<string>();
  const ensureFolderTrustPrompt = async (targetCwd: string): Promise<"ok" | "exit" | "interrupt"> => {
    if (!rawTty || deps.env.KARSA_TRUST_PROJECT === "1") return "ok";
    const root = findGitRoot(targetCwd) ?? targetCwd;
    if (promptedTrustRoots.has(root)) return "ok";
    if (isFolderTrusted(loaded.home, root, deps.platform)) return "ok";
    const found = inspectProjectTrustFiles(targetCwd);
    if (!found.any) return "ok";
    promptedTrustRoots.add(root);
    const itemsFound: string[] = [];
    if (found.instructions) itemsFound.push("AGENTS.md");
    if (found.skills) itemsFound.push(".agents/skills");
    if (found.mcp) itemsFound.push(".agents/mcp.toml");
    const listed =
      itemsFound.length > 1
        ? `${itemsFound.slice(0, -1).join(", ")} and ${itemsFound[itemsFound.length - 1]}`
        : itemsFound[0]!;
    releaseReader();
    try {
      const choice = await interactiveSelect(
        deps.stdin,
        deps.stdout,
        "Folder access",
        [
          { value: "trust", label: "Trust and continue" },
          { value: "skip", label: "Continue without trusting" },
          { value: "exit", label: "Exit" },
        ],
        1,
        color,
        {
          subtitle: stripTerminalControls(root),
          body: `Trust this folder? Karsa can load its ${listed}. Project settings can affect agent behavior and MCP commands. Continue only if you trust these files. Your trust decision will be saved.`,
          footer: "enter continue · esc exit",
          framed: true,
          clearOnDone: true,
          numbered: true,
          showDefaultTag: false,
          accent: "amber",
        },
      );
      if (choice === "exit") return "exit";
      if (choice === "trust") {
        try {
          setFolderTrusted(loaded.home, root, true, deps.platform);
        } catch (e) {
          warn(`Could not save folder trust: ${errorMessage(e)}`);
          untrustedSkippedRoots.add(root);
        }
        return "ok";
      }
      untrustedSkippedRoots.add(root);
      return "ok";
    } catch (e) {
      if (e instanceof PromptCancelledError) return e.reason === "ctrl_c" ? "interrupt" : "exit";
      throw e;
    }
  };

  const loaded = await loadCliConfig(deps);
  if (values.list === true) {
    const page = await listStoredSessions(loaded.home, { cwd: deps.cwd, offset: 0, limit: 50 });
    if (page.sessions.length === 0) out(`No sessions for ${deps.cwd} yet.`);
    for (const row of page.sessions) out(formatListedSession(row));
    return 0;
  }
  let resume: StoredSession | undefined;
  if (values.branch !== undefined && values.resume !== undefined) {
    throw new CliError("Give either --branch or --resume, not both.", 2);
  }
  if (values.branch !== undefined) {
    const source = await loadSessionForChat(loaded.home, deps.cwd, values.branch, { repair: false }); // branching never rewrites the parent log
    const atSeq = parseBranchAt(values.at, source.replay.lastSeq);
    resume = await branchStoredSession(loaded.home, source, {
      newId: deps.newSessionId?.() ?? randomUUID().slice(0, 8),
      nowMs: deps.now(),
      ...(atSeq !== undefined ? { atSeq } : {}),
    });
    out(`Branched session ${source.replay.header.id} -> ${resume.replay.header.id}.`);
  } else if (values.resume !== undefined) {
    if (values.at !== undefined) throw new CliError("--at only makes sense together with --branch.", 2);
    resume = await loadSessionForChat(loaded.home, deps.cwd, values.resume);
  }

  let activeReader: LineReader | undefined;
  let offActiveReader: (() => void) | undefined;
  let onInterruptRef: ((signal?: NodeJS.Signals) => void) = () => {};
  let activeCommandNames: readonly string[] = [...CHAT_COMMAND_NAMES].sort();
  const ensureReader = (): LineReader => {
    if (!activeReader) {
      activeReader = createLineReader(deps.stdin, deps.stdout, {
        completer: (line) => completeSlashLine(line, activeCommandNames),
      });
      offActiveReader = activeReader.onInterrupt((sig?: NodeJS.Signals) => onInterruptRef(sig));
    }
    return activeReader;
  };
  const releaseReader = (): void => {
    offActiveReader?.();
    offActiveReader = undefined;
    if (activeReader) {
      activeReader.close();
      activeReader = undefined;
    }
  };
  const readerProxy: LineReader = {
    readLine: (prompt, signal) => ensureReader().readLine(prompt, signal),
    onInterrupt: (handler) => ensureReader().onInterrupt(handler),
    print: (line, fallback) => {
      if (activeReader) activeReader.print(line, fallback);
      else fallback.write(`${line}\n`);
    },
    close: releaseReader,
  };

  let renderer: ReturnType<typeof createRenderer> | undefined;
  const rawAsk = createTerminalAsk({ reader: readerProxy, out: deps.stdout, breakLine: () => renderer?.breakLine(), color });
  let steerPause: (() => void) | undefined;
  let steerResume: (() => void) | undefined;
  const ask: AskPermission = async (req, signal) => {
    steerPause?.();
    try {
      if (rawTty && !signal.aborted) {
        renderer?.breakLine();
        releaseReader();
        const items = req.options.map((o) => ({ value: o.id, label: o.name }));
        try {
          const picked = await interactiveSelect(
            deps.stdin,
            deps.stdout,
            `Permission needed (${req.tool})`,
            items,
            0,
            color,
            {
              subtitle: "Choose action",
              body: req.summary,
              footer: "enter select · esc cancel",
              framed: true,
              accent: "amber",
              showDefaultTag: false,
            },
          );
          return { outcome: "selected", optionId: picked };
        } catch (e) {
          if (e instanceof PromptCancelledError) {
            onInterruptRef();
            return { outcome: "cancelled" };
          }
          throw e;
        }
      }
      return await rawAsk(req, signal);
    } finally {
      steerResume?.();
    }
  };
  const askUser: AskUser = async (req, signal) => {
    steerPause?.();
    try {
      renderer?.breakLine();
      const options = req.options ?? [];
      const allowFree = req.allowFreeText !== false;
      if (rawTty && !signal.aborted && options.length > 0) {
        releaseReader();
        const items = options.map((o) => ({ value: `opt:${o.id}`, label: o.label }));
        if (allowFree) items.push({ value: "__custom__", label: "Type a custom answer…" });
        try {
          const picked = await interactiveSelect(deps.stdin, deps.stdout, req.question, items, 0, color, {
            footer: "enter select · esc cancel",
            framed: true,
            showDefaultTag: false,
          });
          if (picked !== "__custom__") return { kind: "option", id: picked.slice("opt:".length) };
        } catch (e) {
          if (e instanceof PromptCancelledError) return { kind: "cancelled" };
          throw e;
        }
        const typed = await ensureReader().readLine(pretty ? `${s.cyan("❯")} Answer: ` : "Answer (empty to cancel): ", signal);
        if (typed === undefined || signal.aborted) return { kind: "cancelled" };
        const t = typed.trim();
        return t === "" ? { kind: "cancelled" } : { kind: "text", text: t };
      }
      out(pretty ? `${s.cyan("?")} ${s.bold(req.question)}` : `Question: ${req.question}`);
      options.forEach((o, i) => out(pretty ? `  ${s.cyan(`${i + 1})`)} ${o.label}` : `  ${i + 1}) ${o.label}`));
      const hint =
        options.length > 0
          ? `Answer (1-${options.length}${allowFree ? " or text" : ""}, empty to cancel): `
          : "Answer (empty to cancel): ";
      const line = await ensureReader().readLine(hint, signal);
      if (line === undefined || signal.aborted) return { kind: "cancelled" };
      const t = line.trim();
      if (t === "") return { kind: "cancelled" };
      if (/^\d+$/.test(t)) {
        const idx = Number(t) - 1;
        if (options[idx]) return { kind: "option", id: options[idx]!.id };
      }
      const byId = options.find((o) => o.id.toLowerCase() === t.toLowerCase());
      if (byId) return { kind: "option", id: byId.id };
      if (!allowFree) return { kind: "cancelled" };
      return { kind: "text", text: t };
    } finally {
      steerResume?.();
    }
  };

  let leaving = false;
  let exitCode = 0;
  let failure: unknown;
  const promptHistory: string[] = [];

  try {
    while (!leaving && failure === undefined) {
      const targetCwd = resume?.replay.header.cwd || deps.cwd;
      const trustGate = await ensureFolderTrustPrompt(targetCwd);
      if (trustGate === "exit") {
        leaving = true;
        break;
      }
      if (trustGate === "interrupt") {
        leaving = true;
        exitCode = 130;
        break;
      }
      const targetRoot = findGitRoot(targetCwd) ?? targetCwd;
      const skippedTrustForThisRoot = untrustedSkippedRoots.has(targetRoot);
      suppressUntrustedWarning = skippedTrustForThisRoot;

      if (resume && resume.skippedLines.length > 0) {
        const lines = resume.skippedLines.slice(0, 5).map((n) => `line ${n}`).join(", ");
        warn(
          `skipped ${resume.skippedLines.length} corrupt line(s) in the session log (${lines}${resume.skippedLines.length > 5 ? ", ..." : ""}); the rest was loaded, nothing was deleted.`,
        );
      }

      let notices: ReturnType<typeof createNotices> | undefined;
      let lastCompactDropped = 0;
      let host: SessionHost;
      try {
        host = await createSessionHost({
          deps,
          loaded,
          session: {
            mode: "interactive",
            allow: values.allow ?? [],
            allowAll: values["allow-all"] === true,
            ...(parsePermissionMode(values.permission) !== undefined
              ? { permissionMode: parsePermissionMode(values.permission) }
              : {}),
            ...(values.model !== undefined ? { model: values.model } : {}),
            ...(parseSessionMode(values.mode) !== undefined ? { sessionMode: parseSessionMode(values.mode) } : {}),
            // A session resumed from another folder runs in its own folder (tools, memory, rules).
            ...(resume?.replay.header.cwd ? { cwd: resume.replay.header.cwd } : {}),
            ...(resume ? { resume } : {}),
          },
          transport: {
            ask,
            askUser,
            notice: (line) => notices?.push(line),
            warn,
            emit: (event) => {
              if (event.type === "compaction") lastCompactDropped = event.droppedMessages;
              renderer?.listener(event);
            },
          },
          features: { checkpoints: true, review: true, steering: true },
        });
      } catch (e) {
        releaseReader();
        throw e;
      }

      const { session } = host;
      const { agent } = session;
      const sessionCwd = resume?.replay.header.cwd || deps.cwd;
      let switchTo: StoredSession | "new" | undefined;

      const noArgs =
        (
          name: string,
          fn: () => { handled: true; output?: string; exit?: boolean } | Promise<{ handled: true; output?: string; exit?: boolean }>,
        ) =>
        (cmdArgs: string) =>
          cmdArgs !== ""
            ? { handled: true, output: `/${name} takes no arguments (got "${cmdArgs}"). Type /help for the list.` }
            : fn();

      host.commands.register("exit", noArgs("exit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
      host.commands.register("quit", noArgs("quit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
      host.commands.register(
        "help",
        noArgs("help", () => {
          const extra = host.commands.list().filter((c) => !CHAT_COMMAND_NAMES.has(c.name));
          if (!pretty) {
            const customBlock = extra.length > 0 ? `\nCustom commands:\n${formatRegistryHelp(extra)}` : "";
            return { handled: true, output: `${CHAT_COMMANDS_HELP}${customBlock}` };
          }
          const builtins = host.commands.list().filter((c) => CHAT_COMMAND_NAMES.has(c.name));
          const allRows = [...builtins, ...extra];
          const labelW = Math.min(36, Math.max(...allRows.map((c) => c.name.length + 1 + (c.argumentHint ? c.argumentHint.length + 1 : 0)), 12));
          const fmtRow = (c: { name: string; description: string; argumentHint?: string }) => {
            const lbl = `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`;
            const pad = " ".repeat(Math.max(2, labelW - lbl.length + 2));
            return `  ${s.cyan(lbl)}${pad}${s.dim(c.description)}`;
          };
          const lines: string[] = [s.bold("Commands"), ...builtins.map(fmtRow)];
          if (extra.length > 0) lines.push("", s.bold("Custom commands"), ...extra.map(fmtRow));
          lines.push(
            "",
            s.dim("Shortcuts: Shift+Tab cycle permission mode · Ctrl+V paste image · Ctrl+C stop turn / exit"),
          );
          return { handled: true, output: lines.join("\n") };
        }),
        { description: "Show this help", builtin: true },
      );
      host.commands.register(
        "compact",
        noArgs("compact", async () => {
          const cfgEnabled = loaded.config.compaction?.enabled ?? DEFAULT_COMPACTION.enabled;
          if (!cfgEnabled) {
            return { handled: true, output: "Compaction is disabled in config.toml ([compaction] enabled = false)." };
          }
          const beforeMsgs = agent.messages.length;
          const beforeTok = Math.round(estimateMessagesChars(agent.messages) / 4);
          lastCompactDropped = 0;
          const done = await agent.compactNow();
          if (done) {
            const afterTok = Math.round(estimateMessagesChars(agent.messages) / 4);
            return {
              handled: true,
              output: `Conversation compacted. (dropped ${lastCompactDropped} messages, ~${beforeTok.toLocaleString("en-US")} -> ~${afterTok.toLocaleString("en-US")} tokens)`,
            };
          }
          const keepRecent = loaded.config.compaction?.keepRecent ?? DEFAULT_COMPACTION_SETTINGS.keepRecent;
          if (beforeMsgs <= keepRecent) {
            return {
              handled: true,
              output: `Nothing to compact yet: history has ${beforeMsgs} message${beforeMsgs === 1 ? "" : "s"} (keeps the newest ${keepRecent}).`,
            };
          }
          return { handled: true, output: "Nothing to compact (compacting would not shrink the history)." };
        }),
        { description: "Compact the earlier conversation", builtin: true },
      );
      host.commands.register(
        "undo",
        noArgs("undo", async () => {
          try {
            const r = await session.undo();
            return {
              handled: true,
              output:
                `Undid to checkpoint "${r.label}" (${r.ref.slice(0, 8)}); removed ${r.removedUntracked} untracked file(s).` +
                (r.safetyRef ? ` A safety checkpoint of the undone state was kept (${r.safetyRef.slice(0, 8)}).` : ""),
            };
          } catch (e) {
            return { handled: true, output: `Undo failed: ${errorMessage(e)}` };
          }
        }),
        { description: "Restore workspace to before the last prompt", builtin: true },
      );
      host.commands.register(
        "checkpoints",
        noArgs("checkpoints", async () => {
          const list = await session.listCheckpoints();
          if (list.length === 0) return { handled: true, output: "No checkpoints yet for this session." };
          return { handled: true, output: list.map((c, i) => `${i + 1}. ${c.ref.slice(0, 8)}  ${c.label}`).join("\n") };
        }),
        { description: "List workspace checkpoints", builtin: true },
      );
      host.commands.register(
        "sessions",
        noArgs("sessions", async () => {
          const page = await listStoredSessions(loaded.home, { cwd: sessionCwd, offset: 0, limit: 50 });
          if (page.sessions.length === 0) return { handled: true, output: "No sessions for this folder yet." };
          return {
            handled: true,
            output: `${page.sessions.map(formatListedSession).join("\n")}\nResume one with: /resume <id>  (or just /resume to pick interactively)`,
          };
        }),
        { description: "List this folder's sessions", builtin: true },
      );
      host.commands.register(
        "new",
        noArgs("new", () => {
          switchTo = "new";
          return { handled: true, exit: true };
        }),
        { description: "Start a fresh session", builtin: true },
      );
      host.commands.register(
        "resume",
        async (cmdArgs) => {
          let ref = cmdArgs.trim();
          if (ref === "") {
            let page = await listStoredSessions(loaded.home, { cwd: sessionCwd, offset: 0, limit: 50 });
            let crossProject = false;
            if (page.sessions.length === 0) {
              page = await listStoredSessions(loaded.home, { offset: 0, limit: 50 });
              crossProject = true;
            }
            const candidates: ListedSession[] = page.sessions.filter((item) => item.sessionId !== session.sessionId);
            if (candidates.length === 0) {
              return { handled: true, output: "No other saved sessions found yet." };
            }
            if (!rawTty) {
              return {
                handled: true,
                output: `${candidates.map(formatListedSession).join("\n")}\nResume one with: /resume <id> (or /resume last)`,
              };
            }
            releaseReader();
            try {
              const items = candidates.map((item) => {
                const age = formatShortAge(item.updatedAt, deps.now());
                const title = item.title ? item.title.slice(0, 56) : "(untitled)";
                const proj = crossProject ? ` · ${shortCwd(item.cwd, deps.homedir)}` : "";
                return { value: item.sessionId, label: `${item.sessionId}  ${title}`, hint: `${age}${proj}` };
              });
              ref = await interactiveSelect(deps.stdin, deps.stdout, "Resume which session?", items, 0, color, {
                subtitle: crossProject ? "Showing sessions across all projects" : `Sessions in ${shortCwd(sessionCwd, deps.homedir)}`,
                footer: "↑/↓ move · type to filter · enter resume · esc cancel",
                framed: true,
              });
            } catch (e) {
              if (e instanceof PromptCancelledError) return { handled: true, output: "Resume cancelled." };
              throw e;
            }
          }
          try {
            switchTo = await loadSessionForChat(loaded.home, sessionCwd, ref);
            return { handled: true, exit: true };
          } catch (e) {
            return { handled: true, output: `Could not resume "${ref}": ${errorMessage(e)}` };
          }
        },
        { description: "Resume an earlier session", argumentHint: "[id|last]", builtin: true },
      );
      host.commands.register(
        "skills",
        async (cmdArgs) => {
          const tokens = splitCommandArgs(cmdArgs);
          const sub = tokens[0]?.toLowerCase() ?? "list";
          if (sub === "list") {
            const trust = resolveFolderTrust({ cwd: sessionCwd, home: loaded.home, deps, onWarning: () => {} });
            const hasProj = existsSync(projectSkillsDir(sessionCwd));
            const list = await listInstalledSkills({
              home: loaded.home,
              cwd: sessionCwd,
              projectTrusted: trust.trusted,
              ...(deps.platform ? { platform: deps.platform } : {}),
            });
            return { handled: true, output: formatSkillsList(list, { untrustedProjectSkills: !trust.trusted && hasProj }) };
          }
          if (sub === "add") {
            const force = tokens.includes("--force");
            const src = tokens.slice(1).find((t) => t !== "--force");
            if (!src) return { handled: true, output: "Usage: /skills add <folder|SKILL.md|https://...> [--force]" };
            try {
              const installed = await installSkillSource({ source: src, home: loaded.home, cwd: sessionCwd, force });
              return {
                handled: true,
                output: `Installed skill "${installed.name}" to ${installed.dest}. It is available via skill_view right away (and in the <skills> index on new sessions).`,
              };
            } catch (e) {
              return { handled: true, output: `Could not add skill: ${errorMessage(e)}` };
            }
          }
          if (sub === "remove") {
            const name = tokens[1];
            if (!name) return { handled: true, output: "Usage: /skills remove <name>" };
            try {
              const removed = removeUserSkill(loaded.home, name);
              return { handled: true, output: `Removed skill "${name}" (${removed}).` };
            } catch (e) {
              return { handled: true, output: `Could not remove skill: ${errorMessage(e)}` };
            }
          }
          if (sub === "view") {
            const name = tokens[1];
            if (!name) return { handled: true, output: "Usage: /skills view <name>" };
            const trust = resolveFolderTrust({ cwd: sessionCwd, home: loaded.home, deps, onWarning: () => {} });
            const list = await listInstalledSkills({
              home: loaded.home,
              cwd: sessionCwd,
              projectTrusted: trust.trusted,
              ...(deps.platform ? { platform: deps.platform } : {}),
            });
            const skill = list.find((item) => item.name === name);
            if (!skill) return { handled: true, output: `Skill "${name}" not found.` };
            try {
              const content = await readFile(skill.file, "utf8");
              const lines = content.split(/\r?\n/);
              const preview = lines.slice(0, 40).join("\n");
              const more = lines.length > 40 ? `\n… (${lines.length - 40} more lines in ${skill.file})` : "";
              return { handled: true, output: `[${skill.scope}] ${skill.file}\n${preview}${more}` };
            } catch (e) {
              return { handled: true, output: `Could not read ${skill.file}: ${errorMessage(e)}` };
            }
          }
          return { handled: true, output: "Usage: /skills [list | add <path|url> [--force] | view <name> | remove <name>]" };
        },
        { description: "List, add, view, or remove skills", argumentHint: "[subcmd]", builtin: true },
      );
      host.commands.register(
        "mcp",
        async (cmdArgs) => {
          const tokens = splitCommandArgs(cmdArgs);
          const sub = tokens[0]?.toLowerCase() ?? "list";
          const current = await loadCliConfig(deps);
          const trust = resolveFolderTrust({ cwd: sessionCwd, home: current.home, deps, onWarning: () => {} });
          const activeMcpTools = session.tools.map((t) => t.name).filter((n) => n.startsWith("mcp__"));
          if (sub === "list") {
            const info = await collectMcpEntries({ config: current.config, cwd: sessionCwd, trusted: trust.trusted });
            return { handled: true, output: formatMcpEntries(info, activeMcpTools) };
          }
          if (sub === "add") {
            const name = tokens[1];
            const rest = tokens.slice(2);
            const sep = rest.indexOf("--");
            const payload = sep >= 0 ? rest.slice(sep + 1) : rest;
            if (!name || payload.length === 0) {
              return { handled: true, output: "Usage: /mcp add <name> <https://url | command [args...]>" };
            }
            try {
              const isUrl = payload.length === 1 && /^https?:\/\//i.test(payload[0]!);
              const spec = buildMcpAddSpec(isUrl ? { name, url: payload[0]! } : { name, commandArgs: payload });
              await upsertMcpServer(current.path, current.config, name, spec);
              return {
                handled: true,
                output: `Added MCP server "${name}" (${describeMcpServer(spec)}). Run /resume or restart chat to connect it.`,
              };
            } catch (e) {
              return { handled: true, output: `Could not add MCP server: ${errorMessage(e)}` };
            }
          }
          if (sub === "remove") {
            const name = tokens[1];
            if (!name) return { handled: true, output: "Usage: /mcp remove <name>" };
            const res = await removeMcpServer(current.path, current.config, name);
            return {
              handled: true,
              output: res.removed
                ? `Removed MCP server "${name}". Restart or /resume to disconnect its tools.`
                : `MCP server "${name}" not found.`,
            };
          }
          if (sub === "enable" || sub === "disable") {
            const name = tokens[1];
            if (!name) return { handled: true, output: `Usage: /mcp ${sub} <name>` };
            const enabled = sub === "enable";
            const res = await setMcpServerEnabled(current.path, current.config, name, enabled);
            return {
              handled: true,
              output: res.found
                ? `${enabled ? "Enabled" : "Disabled"} MCP server "${name}". Restart or /resume to apply.`
                : `MCP server "${name}" not found.`,
            };
          }
          return { handled: true, output: "Usage: /mcp [list | add <name> <url|cmd...> | enable/disable/remove <name>]" };
        },
        { description: "List, add, toggle, or remove MCP servers", argumentHint: "[subcmd]", builtin: true },
      );
      host.commands.register(
        "dequeue",
        noArgs("dequeue", () => {
          const n = agent.clearFollowUps();
          return { handled: true, output: n === 0 ? "No queued follow-ups." : `Cleared ${n} queued follow-up(s).` };
        }),
        { description: "Cancel queued follow-up prompts", builtin: true },
      );
      host.commands.register(
        "perm",
        async (cmdArgs) => {
          const arg = cmdArgs.trim().toLowerCase();
          if (arg === "") {
            if (!rawTty) {
              const rows = PERMISSION_MODES.map(
                (m) => `  ${m === session.permissionMode ? "*" : " "} ${m.padEnd(10)} ${PERMISSION_MODE_DESC[m]}`,
              );
              return { handled: true, output: `Permission mode: ${session.permissionMode}\n${rows.join("\n")}\nSet with: /perm <${PERMISSION_MODES.join("|")}>` };
            }
            releaseReader();
            const items = PERMISSION_MODES.map((m) => ({
              value: m,
              label: m,
              hint: PERMISSION_MODE_DESC[m],
            }));
            const defIdx = Math.max(0, PERMISSION_MODES.indexOf(session.permissionMode));
            try {
              const picked = (await interactiveSelect(
                deps.stdin,
                deps.stdout,
                "Permission mode",
                items,
                defIdx,
                color,
                {
                  subtitle: `Current: ${session.permissionMode} · tip: press Shift+Tab in the composer to cycle`,
                  footer: "↑/↓ move · 1-4 jump · enter select · esc cancel",
                  framed: true,
                },
              )) as PermissionMode;
              session.setPermissionMode(picked);
              return { handled: true, output: `Permission mode set to ${picked} — ${PERMISSION_MODE_DESC[picked]}.` };
            } catch (e) {
              if (e instanceof PromptCancelledError) return { handled: true, output: `Permission mode unchanged (${session.permissionMode}).` };
              throw e;
            }
          }
          if (!(PERMISSION_MODES as readonly string[]).includes(arg)) {
            return {
              handled: true,
              output: `Usage: /perm [${PERMISSION_MODES.join("|")}] (current: ${session.permissionMode})`,
            };
          }
          const next = arg as PermissionMode;
          session.setPermissionMode(next);
          return { handled: true, output: `Permission mode set to ${next} — ${PERMISSION_MODE_DESC[next]}.` };
        },
        { description: "Switch permission mode", argumentHint: "[strict|ask|auto-edit|auto]", builtin: true },
      );
      host.commands.register(
        "paste",
        async (cmdArgs) => {
          const maxBytes = imageByteLimitForConfig(loaded.config);
          const clipped = readClipboardImage(sessionOutputsDir(session.dir), {
            maxBytes,
            now: deps.now,
            ...(deps.platform ? { platform: deps.platform } : {}),
          });
          if (!clipped.ok) return { handled: true, output: clipped.error };
          const quoted = /\s/.test(clipped.path) ? `"${clipped.path}"` : clipped.path;
          const caption = cmdArgs.trim();
          return {
            handled: true,
            prompt: `image:${quoted}${caption ? ` ${caption}` : ""}`,
          };
        },
        { description: "Send an image from clipboard", argumentHint: "[caption]", builtin: true },
      );
      host.commands.register(
        "queue",
        async (cmdArgs) => {
          if (cmdArgs === "") return { handled: true, output: "Usage: /queue <message>" };
          void host.followUp(cmdArgs).catch((e) => warn(`queued follow-up failed: ${errorMessage(e)}`));
          return { handled: true, output: "(follow-up queued)" };
        },
        { description: "Queue a follow-up prompt", argumentHint: "<text>", builtin: true },
      );

      // Live steering while a turn runs on an interactive terminal (never on piped stdin, where
      // buffered lines like "/exit" belong to the main prompt loop).
      const runTurnWithSteering = async (start: () => Promise<unknown>): Promise<void> => {
        if (deps.stdin.isTTY !== true) {
          await start();
          return;
        }
        let active = true;
        let paused = 0;
        let steerCtl: AbortController | undefined;
        const pump = () => {
          if (!active || paused > 0 || steerCtl !== undefined || leaving || switchTo !== undefined) return;
          const ctl = new AbortController();
          steerCtl = ctl;
          void ensureReader().readLine("", ctl.signal).then((typed) => {
            if (steerCtl === ctl) steerCtl = undefined;
            if (typed === undefined || ctl.signal.aborted || !active) return;
            const trimmed = typed.trim();
            if (trimmed !== "") {
              const sl = parseSlashInput(trimmed);
              if (sl?.name === "queue" && sl.args !== "") {
                void host.followUp(sl.args).catch((e) => warn(`queued follow-up failed: ${errorMessage(e)}`));
                readerProxy.print("(follow-up queued)", deps.stdout);
              } else if (sl?.name === "dequeue") {
                const n = agent.clearFollowUps();
                readerProxy.print(n === 0 ? "No queued follow-ups." : `Cleared ${n} queued follow-up(s).`, deps.stdout);
              } else {
                host.steer(trimmed);
                readerProxy.print("(steer queued)", deps.stdout);
              }
            }
            pump();
          });
        };
        steerPause = () => {
          paused++;
          steerCtl?.abort();
          steerCtl = undefined;
        };
        steerResume = () => {
          paused = Math.max(0, paused - 1);
          pump();
        };
        pump();
        try {
          await start();
        } finally {
          active = false;
          steerCtl?.abort();
          steerPause = undefined;
          steerResume = undefined;
        }
      };

      let lastUsage: RenderUsageSnapshot | undefined;
      let sessionCostUsd: number | undefined = 0;
      renderer = createRenderer({
        text: deps.stdout,
        info: deps.stdout,
        color,
        pretty,
        describe: session.describe,
        costOf: session.costOf,
        ...(session.contextWindow !== undefined ? { contextWindow: session.contextWindow } : {}),
        maxTurns: loaded.config.limits.maxTurns,
        ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
        ...(session.memory.label ? { memoryLabel: session.memory.label } : {}),
        showThinking: values["show-thinking"] === true || loaded.config.ui?.showThinking === true,
        onUsageUpdate: (snap) => {
          lastUsage = snap;
          if (snap.cost === undefined || sessionCostUsd === undefined) sessionCostUsd = undefined;
          else sessionCostUsd += snap.cost;
        },
        now: deps.now,
      });
      notices = createNotices({
        isBusy: () => agent.running,
        emit: (line) => readerProxy.print(line, deps.stderr),
      });
      const noticeQueue = notices;

      onInterruptRef = (signal?: NodeJS.Signals) => {
        if (signal === "SIGTERM" || signal === "SIGHUP") {
          if (agent.running) agent.abort();
          leaving = true;
          exitCode = signal === "SIGTERM" ? 143 : 129;
          releaseReader();
          return;
        }
        if (agent.running) {
          agent.abort();
        } else {
          leaving = true;
          exitCode = 130;
          releaseReader();
        }
      };
      const offDeps = deps.interrupts?.((sig) => onInterruptRef(sig));
      ensureReader();

      if (pretty) {
        const cols = getColumns(ttyOut);
        const mcpCount = session.tools.filter((t) => t.name.startsWith("mcp__")).length;
        const line2Parts = [session.model];
        if (session.memory.label) line2Parts.push(session.memory.label);
        if (mcpCount > 0) line2Parts.push(`${mcpCount} mcp tool${mcpCount === 1 ? "" : "s"}`);
        const line3Parts = [`session ${session.sessionId}`];
        if (session.mode !== "standard") line3Parts.push(`mode ${session.mode}`);
        if (session.planMode) line3Parts.push("plan mode");
        out("");
        out(
          renderHeaderBlock({
            title: "Karsa Chat",
            badge: `v${pkg.version}`,
            lines: [
              s.dim(line2Parts.join(" · ")),
              s.dim(line3Parts.join(" · ")),
              s.dim(shortCwd(sessionCwd, deps.homedir)),
            ],
            color: true,
            width: cols,
          }),
        );
        if (skippedTrustForThisRoot) {
          out("");
          out(
            renderCallout(
              "amber",
              "Untrusted folder",
              [`Project instructions/skills skipped for this session. Run \`karsa trust ${shortCwd(targetRoot, deps.homedir)}\` anytime.`],
              true,
              cols,
            ),
          );
        }
        if (resume) {
          out("");
          out(
            renderCallout(
              "green",
              `Resumed ${session.sessionId} (${session.resumedMessages} messages)`,
              previewResumedMessages(resume.replay.messages).map((l) => l.trim()),
              true,
              cols,
            ),
          );
        }
        out("");
      } else {
        out(`Karsa chat. Model: ${session.model}.${session.memory.label ? ` Memory: ${session.memory.label}.` : ""}`);
        if (resume) out(`Resumed session ${session.sessionId} (${session.resumedMessages} messages).`);
        out("Type /help for commands, /exit to leave.");
      }

      const promptLabel = pretty ? "\x1b[1;36m❯\x1b[0m " : "> ";
      activeCommandNames = host.commands.names();

      const pickSlashCommand = async (filterPrefix: string): Promise<{ name: string; args: string } | undefined> => {
        const all = host.commands.list();
        const matches = filterPrefix === "" ? all : all.filter((c) => c.name.startsWith(filterPrefix));
        if (matches.length === 0) return undefined;
        releaseReader();
        const items = matches.map((c) => ({
          value: c.name,
          label: `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`,
          ...(c.description ? { hint: c.description } : {}),
        }));
        let chosen: string;
        try {
          chosen = await interactiveSelect(deps.stdin, deps.stdout, "Commands", items, 0, color);
        } catch (e) {
          if (e instanceof PromptCancelledError) return undefined;
          throw e;
        }
        if (chosen === "queue") {
          const msg = await ensureReader().readLine(pretty ? "\x1b[36m?\x1b[0m Message to queue: " : "Message to queue: ");
          if (!msg || msg.trim() === "") return undefined;
          return { name: chosen, args: msg.trim() };
        }
        return { name: chosen, args: "" };
      };

      try {
        while (!leaving && switchTo === undefined) {
          noticeQueue.flush();
          let line: string | undefined;
          if (rawTty) {
            releaseReader();
            line = await readChatLine({
              stdin: deps.stdin,
              stdout: deps.stdout,
              prompt: promptLabel,
              color,
              history: promptHistory,
              placeholder: "Ask anything · / commands · Ctrl+V image · Shift+Tab mode",
              getMetaRight: () => {
                if (lastUsage && lastUsage.lastContext !== undefined && lastUsage.contextWindow !== undefined) {
                  const pct = Math.round((lastUsage.lastContext / lastUsage.contextWindow) * 100);
                  const pctColored = pct >= 85 ? s.red(`ctx ${pct}%`) : pct >= 60 ? s.yellow(`ctx ${pct}%`) : s.dim(`ctx ${pct}%`);
                  const costTag = sessionCostUsd !== undefined && sessionCostUsd > 0 ? `${s.dim(" · ")}${s.dim(`$${sessionCostUsd.toFixed(4)}`)}` : "";
                  return `${pctColored}${costTag}${s.dim(` · ${session.sessionId}`)}`;
                }
                return s.dim(`session ${session.sessionId}${session.memory.label ? ` · ${session.memory.label}` : ""}`);
              },
              getFooterLeft: () => {
                const planTag = session.planMode ? `${s.dim(" · ")}${s.yellow("plan")}` : "";
                if (session.permissionMode === "auto") {
                  return `${s.yellow("▸▸ perm:auto")} ${s.dim("· shift+tab")}${planTag}`;
                }
                if (session.permissionMode === "auto-edit") {
                  return `${s.cyan("▸ perm:auto-edit")} ${s.dim("· shift+tab")}${planTag}`;
                }
                if (session.permissionMode === "strict") {
                  return `${s.green("● perm:strict")} ${s.dim("· shift+tab")}${planTag}`;
                }
                return `${s.dim("/help · perm:ask · shift+tab mode")}${planTag}`;
              },
              getFooterRight: () => {
                const cols = getColumns(ttyOut);
                return s.dim(cols >= 100 ? `${shortCwd(sessionCwd, deps.homedir)} · ${session.model}` : session.model);
              },
              onCyclePermissionMode: () => {
                const idx = PERMISSION_MODES.indexOf(session.permissionMode);
                const next = PERMISSION_MODES[(idx + 1) % PERMISSION_MODES.length]!;
                session.setPermissionMode(next);
                return next;
              },
              getSlashItems: (input) => buildSlashMenuItems(input, host.commands.list()),
              onInterrupt: () => onInterruptRef(),
              onPasteImage: async () => {
                const maxBytes = imageByteLimitForConfig(loaded.config);
                const clipped = readClipboardImage(sessionOutputsDir(session.dir), {
                  maxBytes,
                  now: deps.now,
                  ...(deps.platform ? { platform: deps.platform } : {}),
                });
                return clipped.ok ? { path: clipped.path } : { error: clipped.error };
              },
            });
          } else {
            line = await ensureReader().readLine(promptLabel);
          }
          if (line === undefined) {
            leaving = true;
            break;
          }
          const text = line.trim();
          if (text === "") continue;
          let promptText = text;
          if (text === "/" && rawTty) {
            const picked = await pickSlashCommand("");
            if (!picked) continue;
            const res = await host.runCommand(picked.name, picked.args);
            if (res.output !== undefined && res.output !== "") out(res.output);
            if (switchTo !== undefined) break;
            if (res.exit) {
              leaving = true;
              break;
            }
            if (res.prompt === undefined) continue;
            promptText = res.prompt;
          } else {
            const slash = parseSlashInput(text);
            if (slash !== undefined) {
              if (host.commands.has(slash.name)) {
                const res = await host.runCommand(slash.name, slash.args);
                if (res.output !== undefined && res.output !== "") out(res.output);
                if (switchTo !== undefined) break;
                if (res.exit) {
                  leaving = true;
                  break;
                }
                if (res.prompt === undefined) continue;
                promptText = res.prompt;
              } else if (rawTty && slash.args === "" && host.commands.list().some((c) => c.name.startsWith(slash.name))) {
                const picked = await pickSlashCommand(slash.name);
                if (!picked) continue;
                const res = await host.runCommand(picked.name, picked.args);
                if (res.output !== undefined && res.output !== "") out(res.output);
                if (switchTo !== undefined) break;
                if (res.exit) {
                  leaving = true;
                  break;
                }
                if (res.prompt === undefined) continue;
                promptText = res.prompt;
              } else if (!(await pathExists(`/${slash.raw}`))) {
                out(
                  `Unknown command /${slash.raw}. Type /help for the list. (To send a line that starts with / as plain text, begin it with another word.)`,
                );
                continue;
              }
            }
          }
          const image = parseImageLine(promptText);
          if (image !== undefined) {
            const explicitPrefix = promptText.trimStart().toLowerCase().startsWith("image:");
            const maxBytes = imageByteLimitForConfig(loaded.config);
            const expanded =
              image.path.startsWith("~/") && deps.homedir ? join(deps.homedir, image.path.slice(2)) : image.path;
            const filePath = isAbsolute(expanded) ? expanded : resolve(sessionCwd, expanded);
            const exists = await pathExists(filePath);
            // If an unprefixed pasted path+caption doesn't exist on disk (e.g. quoting a remote path),
            // let the message go to the model as plain text instead of blocking the prompt.
            if (!exists && !explicitPrefix && image.caption !== undefined) {
              // fall through to normal text prompt
            } else {
              try {
                const info = await stat(filePath);
                if (!info.isFile()) throw new Error("not a file");
                if (info.size > maxBytes) {
                  throw new Error(`the file is ${(info.size / (1024 * 1024)).toFixed(1)} MB; images are limited to ${maxBytes / (1024 * 1024)} MB`);
                }
                const data = await readFile(filePath);
                const checked = sniffImageBytes(data, maxBytes);
                if ("error" in checked) throw new Error(checked.error);
                await runTurnWithSteering(() =>
                  agent.promptContent([
                    { type: "image", data: data.toString("base64"), mediaType: checked.mediaType },
                    { type: "text", text: image.caption ?? "What is in this image?" },
                  ]),
                );
              } catch (e) {
                if (e instanceof CliError) throw e;
                out(`Could not send the image ${image.path}: ${errorMessage(e)}`);
                continue;
              }
              out("");
              noticeQueue.flush();
              continue;
            }
          }
          try {
            await runTurnWithSteering(() => agent.prompt(promptText));
          } catch (e) {
            throw new CliError(errorMessage(e));
          }
          out("");
          noticeQueue.flush();
        }
      } catch (e) {
        failure = e;
      } finally {
        offDeps?.();
        renderer?.dispose?.();
      }

      const switching = switchTo !== undefined && failure === undefined && !leaving;
      const skip = new AbortController();
      const offSkip = deps.interrupts?.(() => skip.abort());
      try {
        await host.close({
          skipReview: failure !== undefined || switching,
          skip: skip.signal,
          onWait: () => void deps.stderr.write(`${EXIT_REVIEW_NOTICE}\n`),
        });
      } finally {
        offSkip?.();
      }
      noticeQueue.flush();

      if (switching) {
        resume = switchTo === "new" ? undefined : switchTo;
        continue;
      }
      break;
    }
  } finally {
    releaseReader();
  }

  if (failure !== undefined) throw failure;
  if (leaving && exitCode === 130) out("");
  return exitCode;
}
