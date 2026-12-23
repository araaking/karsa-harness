// The "acp" driver: an external ACP agent (by default the Claude adapter, started with `npx`) over stdio.
// Karsa is its client: it never sends a system prompt, `_meta` or a login request, offers no file system
// or terminal, and only ADDS its MCP server to the session. The agent's model, tools, settings and
// history stay its own.

import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { AcpAuthRequiredError, createAcpClient, type AcpAskContext, type AcpClient, type McpServerSpec } from "../../acp";
import type { AgentEvent, PermissionOutcome, PermissionRequest } from "../../core";
import { errorMessage } from "../../shared/errors";
import { createLiveGroups, liveBashGroups, type LiveGroups } from "../../shared/live-groups";
import { descendantPids, isPidAlive, killGroupNow, terminateTree } from "../../shared/process-tree";
import { attachStderrTail, type StdioStderrTail } from "../../shared/stdio-mcp";
import { stripTerminalControls } from "../../shared/terminal-text";
import type { EngineDriver, EngineDriverContext, EngineEvent, EnginePermissionHandler, EngineTurn, EngineTurnResult } from "./engine-types";

/** A first `npx` run downloads the adapter before it answers. */
const START_TIMEOUT_MS = 180_000;
/** How long a cancelled prompt may take to end. */
const ABORT_GRACE_MS = 5_000;
const CLOSE_WAIT_MS = 2_000;
const EXIT_WAIT_MS = 1_500;
const KILL_GRACE_MS = 2_000;
const STDERR_CHARS = 2_000;
/** A longer line is not a message of the protocol. */
const MAX_LINE_CHARS = 64 * 1024 * 1024;

export interface AcpDriverOptions extends EngineDriverContext {
  command: string;
  args: readonly string[];
  /** What the user calls this engine (`[engine.acp] name`). */
  label: string;
  /** Karsa's version, in `clientInfo`. */
  version: string;
  /** Karsa's own MCP server. */
  mcpServers: McpServerSpec[];
  permission: EnginePermissionHandler;
  model?: string | undefined;
  /** Why the agent's own login is refused here (a shared front end); absent allows it. */
  requireApiAuth?: string | undefined;
  /** Output of the agent that is not protocol (`npx` messages) and protocol problems; goes to stderr. */
  onNoise(line: string): void;
  onPlan?: ((entries: { content: string; status: "pending" | "in_progress" | "completed"; priority?: "high" | "medium" | "low" }[]) => void) | undefined;
  startTimeoutMs?: number;
  abortGraceMs?: number;
}

interface Proc {
  child: ChildProcess;
  client: AcpClient;
  stderr: StdioStderrTail;
  exited: Promise<void>;
  /** How it ended (`exit 3`), once it has. */
  ended?: string;
  spawnError?: NodeJS.ErrnoException;
  /** The session is open: prompts and settings can go to it. */
  opened: boolean;
  /** It did not answer a cancel: it is not used again. */
  stuck: boolean;
}

/** The running prompt: its events are handed over one after the other. */
interface Running {
  emit: EngineTurn["emit"];
  chain: Promise<void>;
  failed?: string;
}

class NotLoggedIn extends Error {}
class StartTimeout extends Error {}

const CANCELLED: EngineTurnResult = { stopReason: "cancelled", subtype: "cancelled", isError: true };

/** Waits for `task`, at most `ms`; the timer does not outlive the wait. */
async function within(task: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([task, new Promise((r) => (timer = setTimeout(r, ms)))]).catch(() => {});
  clearTimeout(timer);
}

/** The agent's output, one line at a time, until `end` or the stream's own end. */
function lineSource(stream: Readable | null): { lines: AsyncIterable<string>; end(): void } {
  const queued: string[] = [];
  let buffer = "";
  let ended = false;
  let wake: (() => void) | undefined;
  const end = (): void => {
    if (ended) return;
    ended = true;
    if (buffer !== "") queued.push(buffer);
    wake?.();
  };
  stream?.setEncoding("utf8");
  stream?.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_LINE_CHARS && !buffer.includes("\n")) buffer = "";
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      queued.push(buffer.slice(0, at));
      buffer = buffer.slice(at + 1);
    }
    wake?.();
  });
  stream?.on("end", end);
  stream?.on("error", end);
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      if (queued.length > 0) yield queued.shift()!;
      else if (ended) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  return { lines: lines(), end };
}

/** Only what ExternalAgent does not derive itself: assistant messages and tool calls. */
function engineEvent(event: AgentEvent): EngineEvent | undefined {
  switch (event.type) {
    case "message_start":
    case "message_end":
      return event.message.role === "assistant" ? event : undefined;
    case "message_update":
    case "tool_execution_start":
    case "tool_execution_update":
    case "tool_execution_end":
      return event;
    default:
      return undefined;
  }
}

export function createAcpDriver(o: AcpDriverOptions): EngineDriver {
  const groups: LiveGroups = createLiveGroups({ parent: liveBashGroups });
  const login = `${o.label} is not logged in. Run \`claude auth login\` in your terminal, then try again.`;
  let sessionId = o.resume ? o.externalId : "";
  /** The model the user asked for; applied again to a new process. */
  let wanted = o.model;
  let proc: Proc | undefined;
  let running: Running | undefined;
  let saidNoMcp = false;
  let closed = false;

  const clean = (text: string): string => stripTerminalControls(o.redact(text));

  function deliver(event: EngineEvent): void {
    const turn = running;
    if (!turn) return;
    turn.chain = turn.chain.then(() => turn.emit(event)).catch((e) => void (turn.failed = errorMessage(e)));
  }

  async function ask(request: PermissionRequest, signal: AbortSignal, { call, rejectOnce }: AcpAskContext): Promise<PermissionOutcome> {
    // Only what a running prompt does can be approved.
    if (!running) return { outcome: "cancelled" };
    // The call is announced and logged first.
    await running.chain;
    const paths = [...(call.locations ?? []), ...(call.diffs ?? [])].map((l) => l.path);
    // What the agent is told to always allow it never asks about again, so Karsa and its emergency stop
    // would not see it. Its standing grant is offered only when it has no one-time approval.
    const once = request.options.find((x) => x.kind === "allow_once")?.id;
    const standing = once === undefined ? request.options.find((x) => x.kind === "allow_always")?.id : undefined;
    const options: PermissionRequest["options"] = [
      ...(standing !== undefined ? [{ id: standing, name: "Allow (the agent will not ask again)", kind: "allow_once" as const }] : []),
      ...request.options.filter((x) => x.kind !== "allow_always"),
    ];
    const answer = await o.permission(
      {
        toolCallId: call.toolCallId,
        toolName: call.name,
        input: call.rawInput ?? {},
        kind: call.kind,
        paths,
        summary: request.summary,
        ...(request.detail !== undefined ? { detail: request.detail } : {}),
        options,
      },
      signal,
    );
    // An allow by rule carries no option: it never takes the standing grant, which only the user gives.
    const optionId = answer.optionId ?? (answer.allow ? once : rejectOnce);
    if (answer.allow && standing !== undefined && optionId === standing) {
      deliver({ type: "engine_notice", message: `${o.label} offers no one-time approval: later calls of this kind will bypass Karsa.` });
    }
    return optionId === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId };
  }

  function spawnProc(): Proc {
    const child = spawn(o.command, [...o.args], {
      cwd: o.cwd,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so that ending it ends what it started.
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    if (child.pid !== undefined) groups.add(child.pid);
    child.stdin?.on("error", () => {});
    // A program that could not be started may have no pipes: its output ends when that is known.
    const output = lineSource(child.stdout);
    const client = createAcpClient({
      lines: output.lines,
      write: (line) => void child.stdin?.write(`${line}\n`),
      clientInfo: { name: "karsa", title: "Karsa", version: o.version },
      onEvent: (event) => {
        const mapped = engineEvent(event);
        if (mapped) deliver(mapped);
      },
      ask,
      onPlan: (entries) => o.onPlan?.(entries),
      onConfigOptions: () => {
        const model = client.configOptions.find((c) => c.category === "model" || c.id === "model")?.currentValue;
        if (model !== undefined) deliver({ type: "engine_info", model });
      },
      onNoise: (line) => o.onNoise(clean(line)),
      onDiagnostic: (message) => o.onNoise(clean(`${o.label}: ${message}`)),
    });
    const p: Proc = { child, client, stderr: attachStderrTail(child.stderr, STDERR_CHARS), exited: Promise.resolve(), opened: false, stuck: false };
    p.exited = new Promise<void>((resolve) => {
      child.once("error", (err) => {
        p.spawnError = err;
        p.ended = errorMessage(err);
        resolve();
      });
      child.once("exit", (code, sig) => {
        p.ended = `exit ${code ?? sig}`;
        resolve();
      });
    });
    // What it wrote last is still read; a grandchild holding the pipe open must not stall that.
    void p.exited.then(() => setTimeout(output.end, 500));
    return p;
  }

  /** Ends the process and everything it started; `session/close` first when the session is done with. */
  async function end(p: Proc, closeSession: boolean): Promise<void> {
    const pid = p.child.pid;
    if (pid === undefined) return;
    const below = await descendantPids(pid);
    if (closeSession && p.ended === undefined) await within(p.client.close(AbortSignal.timeout(CLOSE_WAIT_MS)), CLOSE_WAIT_MS);
    p.child.stdin?.end();
    await within(p.exited, EXIT_WAIT_MS);
    await terminateTree(pid, KILL_GRACE_MS);
    if (process.platform !== "win32") await killGroupNow(pid);
    await Promise.all(below.filter(isPidAlive).map((child) => terminateTree(child, KILL_GRACE_MS)));
    groups.remove(pid);
  }

  async function discard(closeSession = false): Promise<void> {
    const p = proc;
    proc = undefined;
    if (p) await end(p, closeSession);
  }

  async function applyModel(p: Proc, model: string): Promise<void> {
    const option = p.client.configOptions.find((c) => c.category === "model" || c.id === "model");
    const lower = model.toLowerCase();
    const choice =
      option?.options.find((v) => v.value === model) ??
      option?.options.find((v) => v.value.toLowerCase() === lower || v.name.toLowerCase() === lower);
    if (!option || !choice) {
      const offered = option ? ` (it offers: ${option.options.map((v) => v.value).join(", ")})` : "";
      throw new Error(clean(`${o.label} does not offer the model "${model}"${offered}.`));
    }
    if (option.currentValue !== choice.value) await p.client.setConfigOption(option.id, choice.value, AbortSignal.timeout(CLOSE_WAIT_MS * 5));
  }

  function info(p: Proc): void {
    const model = p.client.configOptions.find((c) => c.category === "model" || c.id === "model")?.currentValue;
    const usage = p.client.usage;
    deliver({
      type: "engine_info",
      ...(model !== undefined ? { model } : {}),
      ...(usage !== undefined ? { contextWindow: usage.size, contextUsed: usage.used } : {}),
    });
  }

  /** Starts the agent and opens the session: resumed, loaded, or a new one. */
  async function start(signal: AbortSignal): Promise<Proc> {
    const p = spawnProc();
    proc = p;
    const timeout = AbortSignal.timeout(o.startTimeoutMs ?? START_TIMEOUT_MS);
    try {
      await open(p, AbortSignal.any([signal, timeout]));
    } catch (e) {
      throw timeout.aborted && !signal.aborted ? new StartTimeout() : e;
    }
    // A new conversation is logged before anything is sent to it.
    await running?.chain;
    return p;
  }

  async function open(p: Proc, limit: AbortSignal): Promise<void> {
    await p.client.initialize(limit);
    const auth = await p.client.authStatus(limit).catch((e) => {
      // A status the agent cannot tell is not a refusal: the prompt says so if it is one.
      if (e instanceof AcpAuthRequiredError) throw e;
      return undefined;
    });
    if (auth?.state === "unauthenticated") throw new NotLoggedIn();
    const opened = await p.client.openSession({
      cwd: o.cwd,
      mcpServers: o.mcpServers,
      ...(sessionId !== "" ? { sessionId } : {}),
      signal: limit,
    });
    p.opened = true;
    if (opened.skippedMcpServers.length > 0 && !saidNoMcp) {
      saidNoMcp = true;
      deliver({ type: "engine_notice", message: `${o.label} takes no HTTP MCP servers: Karsa's memory and MCP tools are not available to it.` });
    }
    if (opened.sessionId !== sessionId) {
      const lost = sessionId !== "";
      sessionId = opened.sessionId;
      deliver({ type: "engine_session", externalId: sessionId, reason: opened.rebound?.reason ?? "the agent assigned a new session id" });
      if (lost) {
        deliver({
          type: "engine_notice",
          message: `${o.label} could not continue its earlier conversation: it starts a new one that does not see the earlier turns.`,
        });
      }
    }
    if (wanted !== undefined) {
      try {
        await applyModel(p, wanted);
      } catch (e) {
        wanted = undefined;
        deliver({ type: "engine_notice", message: errorMessage(e) });
      }
    }
    info(p);
  }

  /** What to tell the user when the agent cannot be used. */
  async function failure(p: Proc, e: unknown): Promise<string> {
    if (e instanceof NotLoggedIn || e instanceof AcpAuthRequiredError) return login;
    if (e instanceof StartTimeout) return `${o.label} did not answer in time. A first \`npx\` download can take long: try again.`;
    if (p.spawnError?.code === "ENOENT") return `\`${o.command}\` was not found. Install it, or set [engine.acp] command in config.toml.`;
    // The end of its output and its exit are seen apart.
    if (/connection (is )?closed/i.test(errorMessage(e))) await within(p.exited, EXIT_WAIT_MS);
    if (p.ended !== undefined) {
      const tail = clean(p.stderr.text()).trim();
      return tail === "" ? `${o.label} stopped (${p.ended}).` : `${o.label} stopped (${p.ended}): ${tail}`;
    }
    return clean(errorMessage(e));
  }

  async function run(p: Proc, turn: EngineTurn, signal: AbortSignal): Promise<EngineTurnResult> {
    let grace: ReturnType<typeof setTimeout> | undefined;
    let giveUp: () => void = () => {};
    const gaveUp = new Promise<undefined>((resolve) => {
      giveUp = () => {
        p.stuck = true;
        resolve(undefined);
      };
    });
    const onAbort = (): void => {
      p.client.cancel();
      grace = setTimeout(giveUp, o.abortGraceMs ?? ABORT_GRACE_MS);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const answered = p.client.prompt(turn.content);
      const result = await Promise.race([answered, gaveUp]);
      // Left behind when given up on: its rejection is of no interest.
      answered.catch(() => {});
      if (!result) return CANCELLED;
      const usage = p.client.usage;
      const cost = usage?.cost?.currency === "USD" ? usage.cost.amount : undefined;
      info(p);
      return {
        stopReason: result.stopReason,
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
        ...(result.error !== undefined ? { error: await failure(p, new Error(result.error)) } : {}),
        subtype: result.stopReason,
        isError: result.stopReason === "error",
        ...(cost !== undefined ? { totalCostUsd: cost } : {}),
      };
    } finally {
      clearTimeout(grace);
      signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    async prompt(turn, signal) {
      const refuse = (error: string): EngineTurnResult => ({ stopReason: "error", error, subtype: "startup", isError: true });
      if (closed) return refuse("The session is closed.");
      if (signal.aborted) return CANCELLED;
      // The agent uses an API key whenever it is handed one, whatever else it is logged in with.
      if (o.requireApiAuth !== undefined && !o.env.ANTHROPIC_API_KEY && !o.env.ANTHROPIC_AUTH_TOKEN) {
        return refuse(`${o.requireApiAuth} Set ANTHROPIC_API_KEY (use_api_key = true hands it to ${o.label}).`);
      }
      if (proc?.ended !== undefined) await discard();
      const current: Running = { emit: turn.emit, chain: Promise.resolve() };
      running = current;
      let result: EngineTurnResult;
      let p = proc;
      try {
        if (!p) p = await start(signal);
        result = signal.aborted ? CANCELLED : await run(p, turn, signal);
      } catch (e) {
        const failed = proc ?? p;
        result = signal.aborted ? CANCELLED : refuse(failed ? await failure(failed, e) : clean(errorMessage(e)));
      }
      try {
        const agent = proc?.client.agent?.capabilities;
        // After a cancel the process is ended like the CLI's, unless its conversation would be lost with it.
        const resumable = agent?.resumeSession === true || agent?.loadSession === true;
        const ending = signal.aborted
          ? resumable || proc?.stuck === true || proc?.opened !== true
          : proc?.ended !== undefined || (result.isError && (proc?.opened !== true || result.error === login));
        if (ending) await discard();
        await current.chain;
      } finally {
        running = undefined;
      }
      return current.failed !== undefined ? { ...result, stopReason: "error", error: current.failed, subtype: "driver_error", isError: true } : result;
    },
    async setModel(model) {
      if (proc?.opened && proc.ended === undefined) await applyModel(proc, model);
      wanted = model;
    },
    async close() {
      closed = true;
      await discard(true);
    },
  };
}
