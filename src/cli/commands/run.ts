// `karsa run`: one prompt, no questions asked (permission mode `unattended`), made to be used from
// scripts and CI: the prompt may come from stdin, `--json` ends with one result line, and the exit
// code says how the run ended.

import { parseArgs } from "node:util";
import { permissionsPath, DEFAULT_NOTIFY } from "../../config";
import type { AgentEvent, GateDecision, PromptResult, ToolCallInfo } from "../../core";
import type { Usage } from "../../llm";
import { createFileRuleStore, explain, policyContext, repoFacts } from "../../permissions";
import { stripTerminalControls } from "../../shared/terminal-text";
import { CliError, errorMessage, type CliDeps, type InStream } from "../deps";
import { createRenderer } from "../ui/render";
import { loadCliConfig, parseSessionMode } from "../session/config-loader";
import type { LoadedConfig, Session } from "../session/session";
import { instructionFileReader } from "../session/session-gate";
import { parseEngineFlag } from "../session/engine-select";
import { createSessionHost } from "../session/session-host";
import { loadSessionForChat } from "../store/session-store";

export const RUN_HELP = `Usage: karsa run -p "<prompt>" [options]
       <command> | karsa run [options]

Runs one prompt without asking anything. A tool call that needs approval is denied
unless you allow it with --allow or --allow-all. The denied calls are listed at
the end, with the option that would allow them.

The prompt is read from stdin with \`-p -\`, or without -p when stdin is not a
terminal (at most 1 MiB). With -p "text", stdin is ignored.

Options:
  -p, --prompt <text>   The prompt to run; \`-\` reads it from stdin
      --resume <id>     Continue a stored session (\`last\`: the newest of this folder, else the
                        newest of any project, naming its folder on stderr)
      --json            Write every agent event to stdout as one JSON line, then one
                        {"type":"result"} line, and nothing else
      --allow <x>       Allow a tool by name, or a bash command by prefix (repeatable)
      --allow-all       Allow every tool call except those marked irreversible
      --max-cost <usd>  Cost limit of this run (instead of limits.max_cost_usd)
      --max-turns <n>   Model calls of this run (instead of limits.max_turns)
      --max-time <s>    Wall-clock limit in seconds for this run (pauses during interactive waits)
      --model <id>      Use this model instead of the one in the config
      --engine <e>      Who does the work: karsa (default), claude-cli or acp. An external engine asks
                        nobody in \`karsa run\`: what its own settings do not allow is denied
      --mode <m>        minimal (read-only tools only), standard, parallel (concurrent tools), or a [modes.<name>]
      --show-thinking   Show the model's thinking on stderr (see also [ui] show_thinking)
  -h, --help            Show this help

Output: without --json the final answer goes to stdout; progress and warnings go to stderr.
Exit code:
  0    the model finished (also when some actions were denied)
  1    error
  2    wrong usage
  3    stopped at a limit (turns, cost, spend cap, output or context)
  130  interrupted
`;

export const RUN_OPTIONS = {
  prompt: { type: "string", short: "p" },
  resume: { type: "string" },
  json: { type: "boolean" },
  allow: { type: "string", multiple: true },
  "allow-all": { type: "boolean" },
  "max-cost": { type: "string" },
  "max-turns": { type: "string" },
  "max-time": { type: "string" },
  model: { type: "string" },
  engine: { type: "string" },
  mode: { type: "string" },
  "show-thinking": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type RunValues = ReturnType<typeof parseArgs<{ options: typeof RUN_OPTIONS }>>["values"];

const MAX_STDIN_PROMPT_BYTES = 1024 * 1024;
const MAX_DENIED_LINES = 5;
/** `/model` alone, with one word (and `@` filters), or `fav` / `unfav` of one. Longer text is a prompt. */
const MODEL_LINE = /^\/model([ \t]+(fav|unfav))?([ \t]+@\S+)*([ \t]+[^@\s]\S*)?([ \t]+@\S+)*$/i;

interface Denied {
  tool: string;
  summary: string;
  reason: string;
  allowWith?: string;
}

/** The last line of `--json`; filled in as the run goes, so a failure still reports what happened. */
interface RunResult {
  type: "result";
  sessionId: string | null;
  stopReason: string;
  exitCode: number;
  text: string;
  usage: Usage;
  costUsd: number | null;
  modelCalls: number;
  durationMs: number;
  denied: Denied[];
  error?: string;
}

function lastAssistantText(messages: readonly { role: string; content: readonly { type: string; text?: string }[] }[]): string {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "assistant") return "";
  return last.content.map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
}

function toJsonLine(event: AgentEvent | RunResult): string {
  try {
    return JSON.stringify(event);
  } catch {
    return JSON.stringify({ type: event.type, serializationError: true });
  }
}

async function readStdinPrompt(stdin: InStream): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_STDIN_PROMPT_BYTES) {
      throw new CliError("the prompt on stdin is larger than 1 MiB. Save it as a file and ask Karsa to read the file.", 2);
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readPrompt(values: RunValues, deps: CliDeps): Promise<string> {
  const flag = values.prompt;
  const fromStdin = flag === "-" || (flag === undefined && deps.stdin.isTTY !== true);
  const prompt = fromStdin ? await readStdinPrompt(deps.stdin) : flag;
  if (prompt === undefined || prompt.trim() === "") {
    throw new CliError('karsa run needs a prompt: karsa run -p "<prompt>". See `karsa run --help`.', 2);
  }
  return prompt;
}

/** The config with `--max-cost` / `--max-turns` applied. A resumed session starts at `spentBefore`, and the limit is for this run. */
function withRunLimits(loaded: LoadedConfig, values: RunValues, spentBefore: number): LoadedConfig {
  const cost = values["max-cost"];
  const turns = values["max-turns"];
  if (cost !== undefined && !(Number(cost) > 0 && Number.isFinite(Number(cost)))) {
    throw new CliError(`--max-cost must be a number of US dollars above 0 (got "${cost}").`, 2);
  }
  if (turns !== undefined && !(/^\d+$/.test(turns) && Number(turns) >= 1)) {
    throw new CliError(`--max-turns must be a whole number of at least 1 (got "${turns}").`, 2);
  }
  const limits = {
    ...loaded.config.limits,
    ...(cost !== undefined ? { maxCostUsd: spentBefore + Number(cost) } : {}),
    ...(turns !== undefined ? { maxTurns: Number(turns) } : {}),
  };
  return { ...loaded, config: { ...loaded.config, limits } };
}

/** For the user only: what was refused, and the flag or rule that would permit it. Never sent to the model. */
async function explainDenied(
  calls: readonly { call: ToolCallInfo; decision: GateDecision }[],
  ctx: { session: Session; home: string; cwd: string; deps: CliDeps; allow: string[]; allowAll: boolean },
): Promise<Denied[]> {
  const { session, cwd, deps } = ctx;
  const tools = session.tools;
  const out: Denied[] = [];
  if (!session.native) {
    // Karsa's rules and flags do not decide for an external engine: there is no `--allow` to suggest.
    for (const { call, decision } of calls) {
      out.push({ tool: call.name, summary: call.describe?.summary ?? call.name, reason: decision.reason ?? "" });
    }
    return out;
  }
  for (const { call, decision } of calls) {
    const policy = policyContext({
      cwd,
      ...(deps.platform ? { platform: deps.platform as NodeJS.Platform } : {}),
      rules: session.config.permissions.rules,
      allow: ctx.allow,
      allowAll: ctx.allowAll,
      store: createFileRuleStore(permissionsPath(ctx.home, cwd), { onError: () => {} }),
      irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
      defaultAllowTools: new Set(),
      knownTools: new Set(tools.map((t) => t.name)),
      readOnlyTools: new Set(tools.filter((t) => t.readOnly === true).map((t) => t.name)),
      getPermissionMode: () => session.permissionMode,
      instructionFiles: instructionFileReader(cwd, session.config.instructions.files, deps.homedir),
      ...(session.config.bash.shell !== undefined ? { shell: session.config.bash.shell } : {}),
    });
    const { allowWith } = explain(call, { ...policy, ...(await repoFacts(call, cwd, session.trust.trusted)) });
    out.push({
      tool: call.name,
      summary: call.describe?.summary ?? call.name,
      reason: decision.reason ?? "",
      ...(allowWith !== undefined ? { allowWith } : {}),
    });
  }
  return out;
}

function printDenied(denied: readonly Denied[], deps: CliDeps): void {
  for (const d of denied.slice(0, MAX_DENIED_LINES)) {
    const hint = d.allowWith !== undefined ? ` (to allow: ${d.allowWith})` : "";
    deps.stderr.write(`${stripTerminalControls(`Denied ${d.tool}: ${d.summary}${hint}`)}\n`);
  }
  if (denied.length > MAX_DENIED_LINES) deps.stderr.write(`Denied: and ${denied.length - MAX_DENIED_LINES} more.\n`);
}

function exitCodeOf(result: PromptResult): number {
  if (result.detail === "spend_cap") return 3;
  switch (result.stopReason) {
    case "end_turn":
      return 0;
    case "cancelled":
      return 130;
    case "max_tokens":
    case "max_turn_requests":
      return 3;
    default:
      return 1;
  }
}

async function runPrompt(values: RunValues, deps: CliDeps, report: RunResult): Promise<void> {
  const engine = parseEngineFlag(values.engine);
  const prompt = await readPrompt(values, deps);
  const json = values.json === true;
  const warn = (m: string) => void deps.stderr.write(`warning: ${m}\n`);
  const allow = values.allow ?? [];
  const allowAll = values["allow-all"] === true;

  const configured = await loadCliConfig(deps);
  const sessionMode = parseSessionMode(values.mode, configured.config.modes);
  const resume =
    values.resume !== undefined
      ? await loadSessionForChat(configured.home, deps.cwd, values.resume, (m) => void deps.stderr.write(`${m}\n`))
      : undefined;
  const loaded = withRunLimits(configured, values, resume?.replay.cost ?? 0);
  if (resume && resume.skippedLines.length > 0) {
    warn(`skipped ${resume.skippedLines.length} corrupt line(s) in the session log; the rest was loaded.`);
  }
  // A session resumed from another folder runs in its own folder, as in `chat`.
  const cwd = resume?.replay.header.cwd || deps.cwd;

  const refused: { call: ToolCallInfo; decision: GateDecision }[] = [];
  let renderer: ReturnType<typeof createRenderer> | undefined;
  const notify = loaded.config.notify ?? DEFAULT_NOTIFY;
  const maxTimeRaw = values["max-time"];
  let maxWallS: number | undefined;
  if (maxTimeRaw !== undefined) {
    const parsed = Number(maxTimeRaw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new CliError(`--max-time must be a number of seconds above 0 (got "${maxTimeRaw}").`, 2);
    }
    maxWallS = parsed;
  }
  const host = await createSessionHost({
    deps,
    loaded,
    session: {
      mode: "unattended",
      allow,
      allowAll,
      cwd,
      ...(maxWallS !== undefined ? { maxWallS } : {}),
      ...(values["max-turns"] !== undefined ? { maxTurns: Number(values["max-turns"]) } : {}),
      ...(resume ? { resume } : {}),
      ...(values.model !== undefined ? { model: values.model } : {}),
      ...(sessionMode !== undefined ? { sessionMode } : {}),
      ...(engine !== undefined ? { engine } : {}),
      gateObserver: (call, decision) => {
        if (decision.decision === "deny") refused.push({ call, decision });
      },
    },
    transport: {
      notice: warn,
      warn,
      emit: (event) => {
        if (event.type === "turn_start") report.modelCalls++;
        renderer?.listener(event);
        if (json) void deps.stdout.write(`${toJsonLine(event)}\n`);
      },
    },
    features: {
      checkpoints: false,
      review: false,
      steering: false,
      ...(notify.bell || notify.command !== undefined ? { notify: json ? "data-on-stdout" : "terminal" } : {}),
    },
  });
  const { session } = host;
  const { agent } = session;
  report.sessionId = session.sessionId;
  const maxCostUsd = values["max-cost"] !== undefined ? Number(values["max-cost"]) : loaded.config.limits.maxCostUsd;
  renderer = createRenderer({
    info: deps.stderr,
    color: deps.stderr.isTTY === true && deps.env.NO_COLOR === undefined,
    describe: session.describe,
    costOf: session.costOf,
    ...(session.contextWindow !== undefined ? { contextWindow: session.contextWindow } : {}),
    maxTurns: () => agent.maxTurns,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(session.memory.label ? { memoryLabel: session.memory.label } : {}),
    ...(session.native ? {} : { engine: { label: session.engine.label, totalCostUsd: () => agent.cost } }),
    showThinking: values["show-thinking"] === true || loaded.config.ui?.showThinking === true,
    now: deps.now,
  });
  if (values["max-cost"] !== undefined && resume && resume.replay.cost === undefined) {
    warn("the cost of the resumed session is partly unknown, so --max-cost cannot be enforced.");
  } else if (values["max-cost"] !== undefined && session.native && session.costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) === undefined) {
    warn(`the price of model "${session.model}" is unknown, so --max-cost cannot be enforced. Add [pricing."${session.model}"] to the config.`);
  }

  const before = { usage: agent.usage, cost: agent.knownCost, unpriced: agent.unpricedCalls };
  const unsubscribe = deps.interrupts?.(() => agent.abort());
  try {
    // `/model` is the session's to answer; an external engine gets the line as typed.
    const asked = session.native && MODEL_LINE.test(prompt.trim()) ? await host.dispatchLine(prompt.trim()) : undefined;
    if (asked?.kind === "output") {
      // A switch ends with this run.
      const text = `${asked.output}\nWith \`karsa run\`, choose the model with --model <id>.`;
      Object.assign(report, { text, stopReason: "end_turn", exitCode: 0 });
    } else {
      const result = await agent.prompt(prompt);
      report.stopReason = result.stopReason;
      report.exitCode = exitCodeOf(result);
      if (result.error !== undefined) report.error = result.error;
    }
  } catch (e) {
    throw new CliError(errorMessage(e));
  } finally {
    unsubscribe?.();
    // After a resume the history ends with an older answer when this run never reached the model.
    if (report.modelCalls > 0) report.text = lastAssistantText(agent.messages);
    const usage = agent.usage;
    report.usage = {
      input: usage.input - before.usage.input,
      output: usage.output - before.usage.output,
      cacheRead: usage.cacheRead - before.usage.cacheRead,
      cacheWrite: usage.cacheWrite - before.usage.cacheWrite,
    };
    report.costUsd = agent.unpricedCalls > before.unpriced ? null : agent.knownCost - before.cost;
    try {
      report.denied = await explainDenied(refused, { session, home: loaded.home, cwd, deps, allow, allowAll });
    } finally {
      await host.close();
    }
  }

  if (!json) {
    const { text } = report;
    if (text !== "") deps.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
    printDenied(report.denied, deps);
  }
}

export async function runCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: RUN_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(RUN_HELP);
    return 0;
  }
  const started = deps.now();
  const report: RunResult = {
    type: "result",
    sessionId: null,
    stopReason: "error",
    exitCode: 1,
    text: "",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    modelCalls: 0,
    durationMs: 0,
    denied: [],
  };
  const emitResult = (): void => {
    if (values.json !== true) return;
    report.durationMs = deps.now() - started;
    deps.stdout.write(`${toJsonLine(report)}\n`);
  };
  try {
    await runPrompt(values, deps, report);
  } catch (e) {
    report.stopReason = "error";
    report.exitCode = e instanceof CliError ? e.exitCode : 1;
    report.error = errorMessage(e);
    emitResult();
    throw e;
  }
  emitResult();
  return report.exitCode;
}
