// `karsa chat`: an interactive loop on plain readline.

import { randomUUID } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatListedSession, listStoredSessions } from "./acp-store";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createTerminalAsk } from "./ask";
import { createLineReader } from "./io";
import { createNotices } from "./notices";
import { createRenderer } from "./render";
import { startReviewer } from "./review";
import { loadCliConfig, openSession, parseSessionMode } from "./session";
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
  /undo                 Restore the workspace to before the last prompt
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
  /undo        Restore the workspace files to before the last prompt
  /exit        Leave the chat (also /quit, or Ctrl+C at the prompt)
Ctrl+C while the model is working stops that turn.
Anything else you type is sent to the model.`;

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

export const EXIT_REVIEW_NOTICE =
  "Reviewing the session to save what is worth keeping... press Ctrl+C to skip";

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

  const reader = createLineReader(deps.stdin, deps.stdout);
  let renderer: ReturnType<typeof createRenderer> | undefined;
  const ask = createTerminalAsk({ reader, out: deps.stdout, breakLine: () => renderer?.breakLine() });

  let session: Awaited<ReturnType<typeof openSession>>;
  try {
    session = await openSession({
      mode: "interactive",
      deps,
      loaded,
      allow: values.allow ?? [],
      allowAll: values["allow-all"] === true,
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(parseSessionMode(values.mode) !== undefined ? { sessionMode: parseSessionMode(values.mode) } : {}),
      ask,
      onWarning: warn,
      // A session resumed from another folder runs in its own folder (tools, memory, rules).
      ...(resume?.replay.header.cwd ? { cwd: resume.replay.header.cwd } : {}),
      ...(resume ? { resume } : {}),
      checkpoints: true,
    });
  } catch (e) {
    reader.close();
    throw e;
  }

  const { agent } = session;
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
  agent.subscribe(renderer.listener);

  // Background review notices never interleave with a turn being rendered.
  const notices = createNotices({
    isBusy: () => agent.running,
    emit: (line) => reader.print(line, deps.stderr),
  });
  const reviewer = await startReviewer({
    agent,
    kit: session.reviewKit,
    config: loaded.config.review,
    notice: (line) => notices.push(line),
  }).catch((e) => {
    warn(`the background review could not start: ${errorMessage(e)}`);
    return undefined;
  });

  let leaving = false;
  let exitCode = 0;
  const onInterrupt = () => {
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
      notices.flush();
      const line = await reader.readLine("> ");
      if (line === undefined) break;
      const text = line.trim();
      if (text === "") continue;
      if (text === "/exit" || text === "/quit") break;
      if (text === "/help") {
        out(CHAT_COMMANDS_HELP);
        continue;
      }
      if (text === "/compact") {
        const done = await agent.compactNow();
        out(
          done
            ? "Conversation compacted."
            : "Nothing to compact (compaction is off, or the history is already short).",
        );
        continue;
      }
      if (text === "/undo") {
        try {
          const r = await session.undo();
          out(
            `Undid to checkpoint "${r.label}" (${r.ref.slice(0, 8)}); removed ${r.removedUntracked} untracked file(s).` +
              (r.safetyRef ? ` A safety checkpoint of the undone state was kept (${r.safetyRef.slice(0, 8)}).` : ""),
          );
        } catch (e) {
          out(`Undo failed: ${errorMessage(e)}`);
        }
        continue;
      }
      if (text === "/checkpoints") {
        const list = await session.listCheckpoints();
        if (list.length === 0) out("No checkpoints yet for this session.");
        list.forEach((c, i) => out(`${i + 1}. ${c.ref.slice(0, 8)}  ${c.label}`));
        continue;
      }
      if (text === "/sessions") {
        const sessionCwd = resume?.replay.header.cwd || deps.cwd;
        const page = await listStoredSessions(loaded.home, { cwd: sessionCwd, offset: 0, limit: 50 });
        if (page.sessions.length === 0) out("No sessions for this folder yet.");
        for (const s of page.sessions) out(formatListedSession(s));
        if (page.sessions.length > 0) out("Resume one with: karsa chat --resume <id>");
        continue;
      }
      if (/^[/][A-Za-z]+$/.test(text)) {
        out(`Unknown command ${text}. Type /help for the list.`);
        continue;
      }
      const image = parseImageLine(text);
      if (image !== undefined) {
        const mediaType = IMAGE_MEDIA[extname(image.path).toLowerCase()]!;
        // Relative image paths belong to the SESSION's folder (a resumed session runs in its own
        // header cwd), not to wherever this chat process happened to be launched.
        const sessionCwd = resume?.replay.header.cwd || deps.cwd;
        const filePath = isAbsolute(image.path) ? image.path : resolve(sessionCwd, image.path);
        try {
          const info = await stat(filePath);
          if (!info.isFile()) throw new Error("not a file");
          if (info.size > 20 * 1024 * 1024) throw new Error(`the file is ${info.size} bytes; images are limited to 20 MB`);
          const data = await readFile(filePath);
          await agent.promptContent([
            { type: "image", data: data.toString("base64"), mediaType },
            { type: "text", text: image.caption ?? "What is in this image?" },
          ]);
        } catch (e) {
          if (e instanceof CliError) throw e;
          out(`Could not send the image ${image.path}: ${errorMessage(e)}`);
          continue;
        }
        out("");
        notices.flush();
        continue;
      }
      try {
        await agent.prompt(text);
      } catch (e) {
        throw new CliError(errorMessage(e));
      }
      out("");
      notices.flush();
    }
  } catch (e) {
    failure = e;
  } finally {
    offReader();
    offDeps?.();
    reader.close();
  }

  try {
    if (failure === undefined && reviewer && loaded.config.review.onExit && loaded.config.review.exitTimeoutS > 0) {
      // The last review before the session ends; a second Ctrl+C skips it.
      const skip = new AbortController();
      const offSkip = deps.interrupts?.(() => skip.abort());
      try {
        await reviewer.finish({
          timeoutMs: loaded.config.review.exitTimeoutS * 1000,
          skip: skip.signal,
          onWait: () => void deps.stderr.write(`${EXIT_REVIEW_NOTICE}\n`),
        });
      } finally {
        offSkip?.();
      }
      notices.flush();
    }
  } finally {
    reviewer?.dispose();
    await session.stop();
  }
  if (failure !== undefined) throw failure;
  if (leaving) out("");
  return exitCode;
}
