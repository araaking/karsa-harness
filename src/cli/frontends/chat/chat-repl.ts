// The read-run loop of one chat session: take a line, run a command, send an image or a prompt.

import { stripTerminalControls } from "../../../shared/terminal-text";
import { watchChanges } from "./chat-changes";
import { pathExists, sendImageLine } from "./chat-image";
import type { ChatScope } from "./chat-scope";
import { readComposerLine, type ChatUsage, type ComposerView } from "./chat-screen";
import { runTurnWithSteering } from "./chat-turn";
import { CliError, errorMessage } from "../../deps";
import { parseSlashInput } from "../../session/commands";
import type { Notices } from "../../ui/notices";
import { interactiveSelect, PromptCancelledError } from "../../ui/prompt-ui";
import type { Dispatched } from "../../session/session-host";

async function pickSlashCommand(scope: ChatScope, filterPrefix: string): Promise<{ name: string; args: string } | undefined> {
  const { ui, host } = scope;
  const { deps, pretty, color } = ui;
  const all = host.commands.list();
  const matches = filterPrefix === "" ? all : all.filter((c) => c.name.startsWith(filterPrefix));
  if (matches.length === 0) return undefined;
  ui.releaseReader();
  const items = matches.map((c) => ({
    value: c.name,
    label: `/${c.name}${c.argumentHint ? ` ${c.argumentHint}` : ""}`,
    ...(c.description ? { hint: c.description } : {}),
  }));
  let chosen: string;
  try {
    chosen = await interactiveSelect(deps.stdin, deps.stdout, "Commands", items, 0, color, { signal: ui.stop.signal });
  } catch (e) {
    if (e instanceof PromptCancelledError) return undefined;
    throw e;
  }
  if (chosen === "queue") {
    const msg = await ui.reader.readLine(pretty ? "\x1b[36m?\x1b[0m Message to queue: " : "Message to queue: ", ui.stop.signal);
    if (!msg || msg.trim() === "") return undefined;
    return { name: chosen, args: msg.trim() };
  }
  return { name: chosen, args: "" };
}

/** Commands that only read: Ctrl+C goes back to the prompt without waiting for them. */
const ABANDONABLE: ReadonlySet<string> = new Set(["diff", "checkpoints", "sessions", "paste"]);

/**
 * Dispatches a typed line. While a slash command runs the chat is busy: Ctrl+C aborts
 * `scope.command` instead of leaving. A command that changes something is always waited for.
 */
async function dispatch(scope: ChatScope, line: string): Promise<Dispatched> {
  const name = parseSlashInput(line)?.name;
  if (name === undefined) return scope.host.dispatchLine(line);
  const command = new AbortController();
  scope.command = command;
  try {
    const done = scope.host.dispatchLine(line, { signal: command.signal });
    if (!ABANDONABLE.has(name)) return await done;
    done.catch(() => {}); // still handled when it fails after being abandoned
    const cancelled = new Promise<Dispatched>((resolve) =>
      command.signal.addEventListener("abort", () => resolve({ kind: "output", output: `/${name} cancelled.` })),
    );
    return await Promise.race([done, cancelled]);
  } finally {
    scope.command = undefined;
  }
}

/** The text to send to the model for one typed line; `undefined` when there is nothing to send. */
async function promptFor(scope: ChatScope, text: string): Promise<string | undefined> {
  const { ui, host } = scope;
  const answer = (next: Dispatched): string | undefined => {
    if (next.kind === "unknown") return undefined;
    if (next.kind !== "prompt" && next.output !== "") ui.out(next.output);
    if (scope.switchTo !== undefined) return undefined;
    if (next.kind === "exit") ui.leaving = true;
    return next.kind === "prompt" ? next.text : undefined;
  };
  const pick = async (prefix: string): Promise<string | undefined> => {
    const picked = await pickSlashCommand(scope, prefix);
    return picked ? answer(await dispatch(scope, `/${picked.name} ${picked.args}`)) : undefined;
  };

  if (text === "/" && ui.rawTty) return pick("");
  const next = await dispatch(scope, text);
  if (next.kind !== "unknown") return answer(next);
  const { slash } = next;
  // Claude has its own commands and skills: an unknown one is its to answer.
  if (slash === undefined || !host.session.native) return text;
  if (ui.rawTty && slash.args === "" && host.commands.list().some((c) => c.name.startsWith(slash.name))) return pick(slash.name);
  if (await pathExists(`/${slash.raw}`)) return text;
  ui.out(
    `Unknown command /${slash.raw}. Type /help for the list. (To send a line that starts with / as plain text, begin it with another word.)`,
  );
  return undefined;
}

export const promptLabel = (pretty: boolean): string => (pretty ? "\x1b[1;36m❯\x1b[0m " : "> ");

export async function runChatLoop(
  view: ComposerView,
  scope: ChatScope,
  notices: Notices,
  history: string[],
  usage: ChatUsage,
  /** A line submitted to the composer that was open while the session started. */
  first?: string,
): Promise<void> {
  const { ui, loaded, host } = scope;
  const { deps } = ui;
  const { agent } = host.session;
  const label = promptLabel(ui.pretty);
  ui.commandNames = host.commands.names();
  const changes = watchChanges(scope, notices);

  while (!ui.leaving && scope.switchTo === undefined) {
    notices.flush();
    let line: string | undefined;
    if (first !== undefined) {
      line = first;
      first = undefined;
    } else if (ui.rawTty) {
      ui.releaseReader();
      const initial = ui.draft;
      ui.draft = undefined;
      line = await readComposerLine(view, label, history, usage, { initial });
    } else {
      line = await ui.reader.readLine(label);
    }
    if (line === undefined) {
      ui.leaving = true;
      break;
    }
    const text = line.trim();
    if (text === "") continue;
    changes.begin();
    const promptText = await promptFor(scope, text);
    if (promptText === undefined) continue;
    let failedImage = false;
    const sentImage = await sendImageLine(promptText, {
      deps,
      loaded,
      cwd: scope.cwd,
      send: (content) => runTurnWithSteering(scope, () => agent.promptContent(content)),
      fail: (message) => {
        failedImage = true;
        ui.out(message);
      },
      note: (message) => ui.out(message),
    });
    if (failedImage) continue;
    if (!sentImage) {
      try {
        await runTurnWithSteering(scope, () => agent.prompt(promptText));
      } catch (e) {
        throw new CliError(stripTerminalControls(errorMessage(e)));
      }
    }
    ui.out("");
    notices.flush();
    changes.end();
  }
}
