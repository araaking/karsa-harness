// `karsa run -p "<prompt>"`: one prompt, no questions asked (permission mode `unattended`).

import { parseArgs } from "node:util";
import type { AgentEvent, PromptResult } from "../core";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { createRenderer } from "./render";
import { loadCliConfig, parseSessionMode } from "./session";
import { createSessionHost } from "./session-host";

export const RUN_HELP = `Usage: karsa run -p "<prompt>" [options]

Runs one prompt without asking anything. A tool call that needs approval is denied
unless you allow it with --allow or --allow-all.

Options:
  -p, --prompt <text>   The prompt to run (required)
      --json            Write every agent event to stdout as one JSON line, and nothing else
      --allow <x>       Allow a tool by name, or a bash command by prefix (repeatable)
      --allow-all       Allow every tool call except those marked irreversible
      --model <id>      Use this model instead of the one in the config
      --mode <m>        minimal (read-only tools only), standard, or parallel (concurrent tools)
      --show-thinking   Show the model's thinking on stderr (see also [ui] show_thinking)
  -h, --help            Show this help

Output: without --json the final answer goes to stdout; progress and warnings go to stderr.
Exit code: 0 when the model finished normally (end_turn), 1 otherwise.
`;

export const RUN_OPTIONS = {
  prompt: { type: "string", short: "p" },
  json: { type: "boolean" },
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  model: { type: "string" },
  mode: { type: "string" },
  "show-thinking": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

function lastAssistantText(messages: readonly { role: string; content: readonly { type: string; text?: string }[] }[]): string {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return "";
  return last.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

function toJsonLine(event: AgentEvent): string {
  try {
    return JSON.stringify(event);
  } catch {
    return JSON.stringify({ type: event.type, serializationError: true });
  }
}

export async function runCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: RUN_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(RUN_HELP);
    return 0;
  }
  const prompt = values.prompt;
  if (prompt === undefined || prompt.trim() === "") {
    throw new CliError('karsa run needs a prompt: karsa run -p "<prompt>". See `karsa run --help`.', 2);
  }
  const json = values.json === true;
  const warn = (m: string) => void deps.stderr.write(`warning: ${m}\n`);

  const loaded = await loadCliConfig(deps);
  let renderer: ReturnType<typeof createRenderer> | undefined;
  const host = await createSessionHost({
    deps,
    loaded,
    session: {
      mode: "unattended",
      allow: values.allow ?? [],
      allowAll: values["allow-all"] === true,
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(parseSessionMode(values.mode) !== undefined ? { sessionMode: parseSessionMode(values.mode) } : {}),
    },
    transport: {
      notice: warn,
      warn,
      emit: (event) => {
        renderer?.listener(event);
        if (json) void deps.stdout.write(`${toJsonLine(event)}\n`);
      },
    },
    features: { checkpoints: false, review: false, steering: false },
  });
  const { session } = host;
  const { agent } = session;
  renderer = createRenderer({
    info: deps.stderr,
    color: deps.stderr.isTTY === true && deps.env.NO_COLOR === undefined,
    describe: session.describe,
    costOf: session.costOf,
    ...(session.contextWindow !== undefined ? { contextWindow: session.contextWindow } : {}),
    maxTurns: loaded.config.limits.maxTurns,
    ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
    ...(session.memory.label ? { memoryLabel: session.memory.label } : {}),
    showThinking: values["show-thinking"] === true || loaded.config.ui?.showThinking === true,
    now: deps.now,
  });

  const unsubscribe = deps.interrupts?.(() => agent.abort());
  let result: PromptResult;
  try {
    result = await agent.prompt(prompt);
  } catch (e) {
    throw new CliError(errorMessage(e));
  } finally {
    unsubscribe?.();
    await host.close();
  }

  if (!json) {
    const text = lastAssistantText(agent.messages);
    if (text !== "") deps.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
  }
  return result.stopReason === "end_turn" ? 0 : 1;
}
