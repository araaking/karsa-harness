// `karsa chat`: an interactive loop on plain readline.

import { parseArgs } from "node:util";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createTerminalAsk } from "./ask";
import { createLineReader } from "./io";
import { createNotices } from "./notices";
import { createRenderer } from "./render";
import { startReviewer } from "./review";
import { loadCliConfig, openSession } from "./session";
import { loadSessionForResume, type StoredSession } from "./session-store";

export const CHAT_HELP = `Usage: karsa chat [options]

Starts an interactive session in the current folder. Permission questions are asked here.

Options:
      --allow <x>       Allow a tool by name, or a bash command by prefix, without asking (repeatable)
      --allow-all       Allow every tool call except those marked irreversible, without asking
      --model <id>      Use this model instead of the one in the config
      --resume <id>     Continue an earlier session of this folder (a session id, or "last"); it
                        keeps writing to the same log
  -h, --help            Show this help

In the chat:
  /help                 List the commands
  /exit, /quit          Leave
  Ctrl+C                Stops the running turn; at the prompt it leaves

While you chat, Karsa may review the conversation in the background and save what is worth
keeping (memory, skills). See [review] in the config; it can be turned off.
`;

export const CHAT_COMMANDS_HELP = `Commands:
  /help        Show this list
  /exit        Leave the chat (also /quit, or Ctrl+C at the prompt)
Ctrl+C while the model is working stops that turn.
Anything else you type is sent to the model.`;

const CHAT_OPTIONS = {
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  model: { type: "string" },
  resume: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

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
  let resume: StoredSession | undefined;
  if (values.resume !== undefined) resume = await loadSessionForResume(loaded.home, deps.cwd, values.resume);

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
      ask,
      onWarning: warn,
      ...(resume ? { resume } : {}),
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
      if (/^[/][A-Za-z]+$/.test(text)) {
        out(`Unknown command ${text}. Type /help for the list.`);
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
