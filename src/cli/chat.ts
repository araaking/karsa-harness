// `karsa chat`: an interactive loop on plain readline.

import { parseArgs } from "node:util";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createTerminalAsk } from "./ask";
import { createLineReader } from "./io";
import { createRenderer } from "./render";
import { loadCliConfig, openSession } from "./session";

export const CHAT_HELP = `Usage: karsa chat [options]

Starts an interactive session in the current folder. Permission questions are asked here.

Options:
      --allow <x>       Allow a tool by name, or a bash command by prefix, without asking (repeatable)
      --allow-all       Allow every tool call except those marked irreversible, without asking
      --model <id>      Use this model instead of the one in the config
  -h, --help            Show this help

In the chat:
  /help                 List the commands
  /exit, /quit          Leave
  Ctrl+C                Stops the running turn; at the prompt it leaves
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
  help: { type: "boolean", short: "h" },
} as const;

export async function chatCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: CHAT_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(CHAT_HELP);
    return 0;
  }
  const out = (s: string) => void deps.stdout.write(`${s}\n`);
  const warn = (m: string) => void deps.stderr.write(`warning: ${m}\n`);

  const loaded = await loadCliConfig(deps);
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
  out("Type /help for commands, /exit to leave.");
  try {
    while (!leaving) {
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
    }
  } finally {
    offReader();
    offDeps?.();
    reader.close();
    await session.stop();
  }
  if (leaving) out("");
  return exitCode;
}
