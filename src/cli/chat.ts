// `karsa chat`: an interactive loop on plain readline.

import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatListedSession, listStoredSessions } from "./acp-store";
import { sniffImageBytes, type AskPermission, type AskUser } from "../core";
import { imageByteLimitForConfig } from "./llm";
import { formatRegistryHelp, parseSlashInput } from "./commands";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createTerminalAsk } from "./ask";
import { createLineReader } from "./io";
import { createNotices } from "./notices";
import { createRenderer } from "./render";
import { createSessionHost, type SessionHost } from "./session-host";
import { loadCliConfig, parseSessionMode } from "./session";
import {
  branchStoredSession,
  loadSessionForChat,
  parseBranchAt,
  type StoredSession,
} from "./session-store";

export const CHAT_HELP = `Usage: karsa chat [options]

Starts an interactive session in the current folder. Permission questions are asked here.

Options:
      --allow <x>       Allow a tool by name, or a bash command by prefix, without asking (repeatable)
      --allow-all       Allow every tool call except those marked irreversible, without asking
                        (hard-denied commands are still refused)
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
  /compact              Compact the earlier conversation into a summary, freeing the window
  /checkpoints          List workspace checkpoints (taken automatically at each prompt)
  /undo                 Restore the workspace to before the last prompt; repeat it to go
                        further back (gitignored and secret files are not restored)
  /plan [on|off]        Toggle read-only plan mode (mutating tools are blocked)
  /queue <text>         Queue a follow-up prompt (or /dequeue to cancel queued follow-ups)
  image:<path>          Send an image file (png, jpg, gif, webp) to the model, optionally
                        followed by a caption: image:shot.png what changed here?
  /exit, /quit          Leave
  Ctrl+C                Stops the running turn; at the prompt it leaves

While you chat, Karsa may review the conversation in the background and save what is worth
keeping (memory, skills). See [review] in the config; it can be turned off.
`;

export const CHAT_COMMANDS_HELP = `Commands:
  /help        Show this list
  /sessions    List this folder's sessions (resume one with: karsa chat --resume <id>)
  /compact     Compact the earlier conversation into a summary, freeing the context window
  /checkpoints List workspace checkpoints (automatic at each prompt)
  /undo        Restore the workspace files to before the last prompt (repeat to go further
               back; gitignored and secret files are not restored)
  /plan        Toggle read-only plan mode (/plan on|off|status)
  /queue <msg> Queue a follow-up prompt (/dequeue clears queued follow-ups)
  /exit        Leave the chat (also /quit, or Ctrl+C at the prompt)
Ctrl+C while the model is working stops that turn.
Anything else you type is sent to the model (while running in a terminal, lines you type steer the turn).`;

const CHAT_OPTIONS = {
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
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

/**
 * A chat line that means "send this image": `image:<path> [caption…]`, or a bare single-token
 * path ending in an image extension. Anything else is a normal prompt.
 */
export function parseImageLine(line: string): { path: string; caption?: string } | undefined {
  const t = line.trim();
  if (t.toLowerCase().startsWith("image:")) {
    const rest = t.slice("image:".length).trim();
    if (rest === "") return undefined;
    const m = /^("[^"]+"|\S+)(?:\s+([\s\S]*))?$/.exec(rest);
    if (!m) return undefined;
    const path = (m[1] as string).replace(/^"|"$/g, "");
    if (!IMAGE_MEDIA[extname(path).toLowerCase()]) return undefined;
    return { path, ...(m[2]?.trim() ? { caption: m[2].trim() } : {}) };
  }
  if (/^\S+$/.test(t) && IMAGE_MEDIA[extname(t).toLowerCase()]) return { path: t };
  return undefined;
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
  "plan",
  "queue",
  "dequeue",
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

export async function chatCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: CHAT_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(CHAT_HELP);
    return 0;
  }
  const out = (s: string) => void deps.stdout.write(`${s}\n`);
  const warn = (m: string) => void deps.stderr.write(`warning: ${m}\n`);

  const loaded = await loadCliConfig(deps);
  if (values.list === true) {
    const page = await listStoredSessions(loaded.home, { cwd: deps.cwd, offset: 0, limit: 50 });
    if (page.sessions.length === 0) out(`No sessions for ${deps.cwd} yet.`);
    for (const s of page.sessions) out(formatListedSession(s));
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

  if (resume && resume.skippedLines.length > 0) {
    const lines = resume.skippedLines.slice(0, 5).map((n) => `line ${n}`).join(", ");
    warn(
      `skipped ${resume.skippedLines.length} corrupt line(s) in the session log (${lines}${resume.skippedLines.length > 5 ? ", ..." : ""}); the rest was loaded, nothing was deleted.`,
    );
  }

  const reader = createLineReader(deps.stdin, deps.stdout);
  let renderer: ReturnType<typeof createRenderer> | undefined;
  const rawAsk = createTerminalAsk({ reader, out: deps.stdout, breakLine: () => renderer?.breakLine() });
  let steerPause: (() => void) | undefined;
  let steerResume: (() => void) | undefined;
  const ask: AskPermission = async (req, signal) => {
    steerPause?.();
    try {
      return await rawAsk(req, signal);
    } finally {
      steerResume?.();
    }
  };
  const askUser: AskUser = async (req, signal) => {
    steerPause?.();
    try {
      renderer?.breakLine();
      out(`Question: ${req.question}`);
      const options = req.options ?? [];
      options.forEach((o, i) => out(`  ${i + 1}) ${o.label}`));
      const allowFree = req.allowFreeText !== false;
      const hint =
        options.length > 0
          ? `Answer (1-${options.length}${allowFree ? " or text" : ""}, empty to cancel): `
          : "Answer (empty to cancel): ";
      const line = await reader.readLine(hint, signal);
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

  // Background review notices never interleave with a turn being rendered.
  let notices: ReturnType<typeof createNotices> | undefined;
  let host: SessionHost;
  try {
    host = await createSessionHost({
      deps,
      loaded,
      session: {
        mode: "interactive",
        allow: values.allow ?? [],
        allowAll: values["allow-all"] === true,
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
        emit: (event) => renderer?.listener(event),
      },
      features: { checkpoints: true, review: true, steering: true },
    });
  } catch (e) {
    reader.close();
    throw e;
  }
  const { session } = host;

  const { agent } = session;
  const noArgs = (name: string, fn: () => { handled: true; output?: string; exit?: boolean } | Promise<{ handled: true; output?: string; exit?: boolean }>) =>
    (cmdArgs: string) =>
      cmdArgs !== ""
        ? { handled: true, output: `/${name} takes no arguments (got "${cmdArgs}"). Type /help for the list.` }
        : fn();
  const sessionCwd = resume?.replay.header.cwd || deps.cwd;
  host.commands.register("exit", noArgs("exit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
  host.commands.register("quit", noArgs("quit", () => ({ handled: true, exit: true })), { description: "Leave the chat", builtin: true });
  host.commands.register(
    "help",
    noArgs("help", () => {
      const extra = host.commands.list().filter((c) => !CHAT_COMMAND_NAMES.has(c.name));
      const customBlock = extra.length > 0 ? `\nCustom commands:\n${formatRegistryHelp(extra)}` : "";
      return { handled: true, output: `${CHAT_COMMANDS_HELP}${customBlock}` };
    }),
    { description: "Show this help", builtin: true },
  );
  host.commands.register(
    "compact",
    noArgs("compact", async () => {
      const done = await agent.compactNow();
      return {
        handled: true,
        output: done ? "Conversation compacted." : "Nothing to compact (compaction is off, or the history is already short).",
      };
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
        output: `${page.sessions.map(formatListedSession).join("\n")}\nResume one with: karsa chat --resume <id>`,
      };
    }),
    { description: "List this folder's sessions", builtin: true },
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
      if (!active || paused > 0 || steerCtl !== undefined || leaving) return;
      const ctl = new AbortController();
      steerCtl = ctl;
      void reader.readLine("", ctl.signal).then((typed) => {
        if (steerCtl === ctl) steerCtl = undefined;
        if (typed === undefined || ctl.signal.aborted || !active) return;
        const trimmed = typed.trim();
        if (trimmed !== "") {
          const s = parseSlashInput(trimmed);
          if (s?.name === "queue" && s.args !== "") {
            void host.followUp(s.args).catch((e) => warn(`queued follow-up failed: ${errorMessage(e)}`));
            reader.print("(follow-up queued)", deps.stdout);
          } else if (s?.name === "dequeue") {
            const n = agent.clearFollowUps();
            reader.print(n === 0 ? "No queued follow-ups." : `Cleared ${n} queued follow-up(s).`, deps.stdout);
          } else {
            host.steer(trimmed);
            reader.print("(steer queued)", deps.stdout);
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
  renderer = createRenderer({
    text: deps.stdout,
    info: deps.stdout,
    color: deps.stdout.isTTY === true && deps.env.NO_COLOR === undefined,
    describe: session.describe,
    costOf: session.costOf,
    ...(session.contextWindow !== undefined ? { contextWindow: session.contextWindow } : {}),
    maxTurns: loaded.config.limits.maxTurns,
    ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
    ...(session.memory.label ? { memoryLabel: session.memory.label } : {}),
    showThinking: values["show-thinking"] === true || loaded.config.ui?.showThinking === true,
    now: deps.now,
  });
  notices = createNotices({
    isBusy: () => agent.running,
    emit: (line) => reader.print(line, deps.stderr),
  });
  const noticeQueue = notices;

  let leaving = false;
  let exitCode = 0;
  const onInterrupt = (signal?: NodeJS.Signals) => {
    if (signal === "SIGTERM" || signal === "SIGHUP") {
      // A service stop or a closed terminal: leave (after stopping a running turn), not just cancel it.
      if (agent.running) agent.abort();
      leaving = true;
      exitCode = signal === "SIGTERM" ? 143 : 129;
      reader.close();
      return;
    }
    if (agent.running) {
      agent.abort();
    } else {
      leaving = true;
      exitCode = 130;
      reader.close();
    }
  };
  const offReader = reader.onInterrupt(onInterrupt);
  const offDeps = deps.interrupts?.(onInterrupt);

  out(`Karsa chat. Model: ${session.model}.${session.memory.label ? ` Memory: ${session.memory.label}.` : ""}`);
  if (resume) out(`Resumed session ${session.sessionId} (${session.resumedMessages} messages).`);
  out("Type /help for commands, /exit to leave.");

  let failure: unknown;
  try {
    while (!leaving) {
      noticeQueue.flush();
      const line = await reader.readLine("> ");
      if (line === undefined) break;
      const text = line.trim();
      if (text === "") continue;
      // Only registered commands are intercepted; an unknown `/word` gets a hint unless it is an existing path.
      const slash = parseSlashInput(text);
      let promptText = text;
      if (slash !== undefined) {
        if (host.commands.has(slash.name)) {
          const res = await host.runCommand(slash.name, slash.args);
          if (res.output !== undefined && res.output !== "") out(res.output);
          if (res.exit) break;
          if (res.prompt === undefined) continue;
          promptText = res.prompt;
        } else if (!(await pathExists(`/${slash.raw}`))) {
          out(
            `Unknown command /${slash.raw}. Type /help for the list. (To send a line that starts with / as plain text, begin it with another word.)`,
          );
          continue;
        }
      }
      const image = parseImageLine(promptText);
      if (image !== undefined) {
        // The size limit is the strictest of the primary and fallback providers (Anthropic: 5 MB).
        const maxBytes = imageByteLimitForConfig(loaded.config);
        // Relative image paths belong to the SESSION's folder (a resumed session runs in its own
        // header cwd), not to wherever this chat process happened to be launched.
        const filePath = isAbsolute(image.path) ? image.path : resolve(sessionCwd, image.path);
        try {
          const info = await stat(filePath);
          if (!info.isFile()) throw new Error("not a file");
          if (info.size > maxBytes) {
            throw new Error(`the file is ${(info.size / (1024 * 1024)).toFixed(1)} MB; images are limited to ${maxBytes / (1024 * 1024)} MB`);
          }
          const data = await readFile(filePath);
          // The media type comes from the file's own bytes, not from its extension; a bad image is
          // refused here, before it can enter the history (where every later prompt would resend it).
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
    offReader();
    offDeps?.();
    reader.close();
  }

  // The last review before the session ends; a second Ctrl+C skips it.
  const skip = new AbortController();
  const offSkip = deps.interrupts?.(() => skip.abort());
  try {
    await host.close({
      skipReview: failure !== undefined,
      skip: skip.signal,
      onWait: () => void deps.stderr.write(`${EXIT_REVIEW_NOTICE}\n`),
    });
  } finally {
    offSkip?.();
  }
  noticeQueue.flush();
  if (failure !== undefined) throw failure;
  if (leaving) out("");
  return exitCode;
}
