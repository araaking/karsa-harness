// The ACP client: Karsa drives an external agent (for example the Claude adapter) over JSON-RPC lines.
// Protocol only: it spawns nothing, reads no environment and writes only to the sink it is given. The
// wiring layer owns the process, and wraps this client in its engine driver.
//
//   const client = createAcpClient({ lines, write, clientInfo, onEvent, ask, ... });
//   await client.initialize();          // the agent's capabilities; another protocol version is refused
//   await client.authStatus();          // undefined when the agent does not offer auth/status
//   await client.openSession({ cwd, mcpServers, sessionId });  // resume, else load (muted), else new
//   await client.prompt(textOrParts);   // events on onEvent; the result is core's PromptResult
//   client.cancel();                    // session/cancel; open questions are answered "cancelled"
//   await client.setConfigOption(configId, value);   // only what `configOptions` offers
//   await client.close();               // session/close when offered; the driver then ends the process
//
// Callbacks:
//   onEvent(event)          core `AgentEvent`s, synchronously and in stream order: agent_start, the user
//                           message, turns (see client-updates.ts), agent_end. Queue for async listeners.
//   ask(request, signal)    the permission question; `estop(call)` denies without asking
//   onDecision(decision)    every answered question, shaped like the log's `permission/decision`
//   onFeedback(note, call)  the note typed with a rejection
//   onPlan, onCommands, onConfigOptions   the agent's state changed
//   onNoise(line)           output lines that are not protocol (`npx` messages); never answered
//   onDiagnostic(message)   protocol problems
//
// Errors: `AcpAuthRequiredError` (-32000) is thrown by openSession, prompt and the other requests (the
// user has to sign in). prompt() returns every other failure as `{ stopReason: "error" }`. `closed`
// resolves when the agent's output ends. Initialize, openSession and close take an AbortSignal: there
// are no built-in timeouts.
//
// Never sent: a system prompt, `_meta`, a login request. No fs, terminal or elicitation is offered,
// and the agent's requests for them get MethodNotFound.

import { isAbsolute } from "node:path";
import type { AgentEvent, Content, PromptResult, StopReason } from "../core";
import { errorMessage } from "../shared/errors";
import { isRecord } from "../shared/is-record";
import { createPermissionResponder, type AcpPermissionHooks } from "./client-permission";
import { AcpUpdateTranslator, type AcpUpdateHandlers } from "./client-updates";
import { createConnection, ErrorCode, RpcError, type RequestOptions } from "./jsonrpc";
import type { McpServerSpec } from "./params";
import {
  PROTOCOL_VERSION,
  type AcpAgentCapabilities,
  type AcpAgentInfo,
  type AcpAuthStatus,
  type AcpConfigOption,
  type AcpContextUsage,
  type AvailableCommand,
} from "./types";

export interface AcpClientOptions extends AcpPermissionHooks, AcpUpdateHandlers {
  /** The agent's output, one line at a time. */
  lines: AsyncIterable<string>;
  /** Writes one line to the agent (the sink adds the line terminator). */
  write(line: string): void | Promise<void>;
  clientInfo: { name: string; title: string; version: string };
  onEvent(event: AgentEvent): void;
  onNoise?(line: string): void;
  onDiagnostic?(message: string): void;
}

export interface AcpOpenParams {
  /** Absolute. */
  cwd: string;
  mcpServers?: McpServerSpec[];
  /** A stored session of the agent to continue. */
  sessionId?: string;
  signal?: AbortSignal;
}

export interface AcpOpenedSession {
  sessionId: string;
  via: "new" | "resume" | "load";
  /** The stored session could not be continued: `sessionId` is a new, empty one. */
  rebound?: { from: string; reason: string };
  /** HTTP and SSE servers the agent cannot use. */
  skippedMcpServers: string[];
}

export interface AcpClient {
  initialize(signal?: AbortSignal): Promise<AcpAgentInfo>;
  authStatus(signal?: AbortSignal): Promise<AcpAuthStatus | undefined>;
  openSession(params: AcpOpenParams): Promise<AcpOpenedSession>;
  prompt(input: string | Content[]): Promise<PromptResult>;
  cancel(): void;
  setConfigOption(configId: string, value: string, signal?: AbortSignal): Promise<readonly AcpConfigOption[]>;
  close(signal?: AbortSignal): Promise<void>;
  readonly agent: AcpAgentInfo | undefined;
  readonly sessionId: string | undefined;
  readonly configOptions: readonly AcpConfigOption[];
  readonly commands: readonly AvailableCommand[];
  readonly usage: AcpContextUsage | undefined;
  readonly closed: Promise<void>;
}

export class AcpAuthRequiredError extends Error {
  constructor(
    message: string,
    /** What the agent advertised. For display only: Karsa never signs in through ACP. */
    readonly authMethods: { id: string; name: string }[],
  ) {
    super(message);
    this.name = "AcpAuthRequiredError";
  }
}

/** Updates that describe the session now: kept while a loaded history is replayed. */
const STATE_UPDATES: ReadonlySet<unknown> = new Set(["available_commands_update", "config_option_update", "usage_update"]);
const STOP_REASONS: readonly unknown[] = ["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"];
const AUTH_STATES: readonly unknown[] = ["authenticated", "unauthenticated", "not_required", "unknown"];

const record = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});

function isProtocolLine(line: string): boolean {
  if (!line.startsWith("{")) return false;
  try {
    return record(JSON.parse(line)).jsonrpc === "2.0";
  } catch {
    return false;
  }
}

function agentInfoOf(result: Record<string, unknown>): AcpAgentInfo {
  const caps = record(result.agentCapabilities);
  const session = record(caps.sessionCapabilities);
  const mcp = record(caps.mcpCapabilities);
  const info = record(result.agentInfo);
  const capabilities: AcpAgentCapabilities = {
    loadSession: caps.loadSession === true,
    resumeSession: isRecord(session.resume),
    closeSession: isRecord(session.close),
    authStatus: isRecord(record(caps.auth).status),
    mcpHttp: mcp.http === true,
    mcpSse: mcp.sse === true,
    promptImage: record(caps.promptCapabilities).image === true,
  };
  return {
    protocolVersion: PROTOCOL_VERSION,
    ...(typeof info.name === "string" ? { name: info.name } : {}),
    ...(typeof info.title === "string" ? { title: info.title } : {}),
    ...(typeof info.version === "string" ? { version: info.version } : {}),
    capabilities,
    authMethods: (Array.isArray(result.authMethods) ? result.authMethods : []).flatMap((m) =>
      isRecord(m) && typeof m.id === "string" ? [{ id: m.id, name: typeof m.name === "string" ? m.name : m.id }] : [],
    ),
  };
}

const pairs = (values: Record<string, string>): { name: string; value: string }[] =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

function wireServers(specs: McpServerSpec[], caps: AcpAgentCapabilities): { servers: unknown[]; skipped: string[] } {
  const servers: unknown[] = [];
  const skipped: string[] = [];
  for (const s of specs) {
    if (s.kind === "stdio") servers.push({ name: s.name, command: s.command, args: s.args, env: pairs(s.env) });
    else if ((s.kind === "http" && caps.mcpHttp) || (s.kind === "sse" && caps.mcpSse)) {
      servers.push({ type: s.kind, name: s.name, url: s.url, headers: pairs(s.headers) });
    } else skipped.push(s.name);
  }
  return { servers, skipped };
}

function promptBlocks(parts: Content[], images: boolean): unknown[] {
  return parts.flatMap((p): unknown[] => {
    if (p.type === "text") return [{ type: "text", text: p.text }];
    if (p.type !== "image") return [];
    if (!images) throw new Error("The ACP agent does not accept images.");
    return [{ type: "image", data: p.data, mimeType: p.mediaType }];
  });
}

function promptResult(response: unknown, error: unknown, cancelled: boolean): PromptResult {
  if (error !== undefined) {
    if (cancelled) return { stopReason: "cancelled" };
    const auth = error instanceof RpcError && error.code === ErrorCode.AuthRequired;
    return { stopReason: "error", error: errorMessage(error), ...(auth ? { detail: "auth_required" } : {}) };
  }
  const stop = record(response).stopReason;
  if (STOP_REASONS.includes(stop)) return { stopReason: stop as StopReason };
  return { stopReason: "error", error: `The ACP agent returned an unknown stop reason: ${String(stop)}` };
}

export function createAcpClient(options: AcpClientOptions): AcpClient {
  const translator = new AcpUpdateTranslator(options);
  const respond = createPermissionResponder(options);
  let agent: AcpAgentInfo | undefined;
  let sessionId: string | undefined;
  /** A `session/load` is replaying its history. */
  let replaying = false;
  let prompting = false;
  /** Aborted by `cancel()`; every prompt gets a new one. */
  let turn = new AbortController();

  const emit = (events: AgentEvent[]): void => {
    for (const event of events) {
      try {
        options.onEvent(event);
      } catch (err) {
        options.onDiagnostic?.(`handling a ${event.type} event failed: ${errorMessage(err)}`);
      }
    }
  };

  async function* protocolLines(): AsyncGenerator<string> {
    for await (const raw of options.lines) {
      const line = raw.trim();
      if (line === "") continue;
      if (isProtocolLine(line)) yield line;
      else options.onNoise?.(raw);
    }
  }

  const conn = createConnection({
    lines: protocolLines(),
    write: (line) => options.write(line),
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
    onNotification(method, params) {
      if (method !== "session/update" || !isRecord(params) || !isRecord(params.update)) return;
      if (sessionId !== undefined && params.sessionId !== sessionId) return;
      if (replaying && !STATE_UPDATES.has(params.update.sessionUpdate)) return;
      emit(translator.apply(params.update));
    },
    async onRequest(method, params, ctx) {
      if (method !== "session/request_permission") {
        throw new RpcError(ErrorCode.MethodNotFound, `Method not found: ${method}`);
      }
      if (!isRecord(params) || (sessionId !== undefined && params.sessionId !== sessionId)) {
        return { outcome: { outcome: "cancelled" } };
      }
      const signal = AbortSignal.any([turn.signal, ctx.signal]);
      // The call is announced (or completed with what the question adds) before anyone is asked.
      if (!signal.aborted && isRecord(params.toolCall)) {
        const { status: _status, content, title, ...fields } = params.toolCall;
        const diffs = Array.isArray(content) ? content.filter((c) => isRecord(c) && c.type === "diff") : [];
        const unknown = translator.toolCall(String(fields.toolCallId)) === undefined;
        emit(
          translator.apply({
            ...fields,
            sessionUpdate: "tool_call_update",
            ...(unknown ? { title } : {}),
            ...(diffs.length > 0 ? { content: diffs } : {}),
          }),
        );
      }
      return respond(params, signal, (id) => translator.toolCall(id));
    },
  });
  const closed = conn.run();

  async function send(method: string, params: unknown, opts?: RequestOptions): Promise<unknown> {
    try {
      return await conn.request(method, params, opts);
    } catch (err) {
      if (err instanceof RpcError && err.code === ErrorCode.AuthRequired) {
        throw new AcpAuthRequiredError(err.message, agent?.authMethods ?? []);
      }
      throw err;
    }
  }

  const initialized = (): AcpAgentInfo => {
    if (!agent) throw new Error("Call initialize first.");
    return agent;
  };

  /** `session/new`, `resume` or `load`; returns the id of the open session. */
  async function open(method: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<string> {
    sessionId = undefined;
    translator.reset();
    replaying = method === "session/load";
    let opened: string | undefined;
    try {
      await send(method, params, {
        ...(signal ? { signal } : {}),
        // Here, not after the await: the next line may already be an update of this session.
        onResponse(result, error) {
          replaying = false;
          if (error !== undefined) return;
          const id = method === "session/new" ? record(result).sessionId : params.sessionId;
          if (typeof id !== "string" || id === "") return;
          sessionId = opened = id;
          const configOptions = record(result).configOptions;
          if (Array.isArray(configOptions)) translator.setConfigOptions(configOptions);
        },
      });
    } finally {
      replaying = false;
    }
    if (opened === undefined) throw new Error("The ACP agent returned no session id.");
    return opened;
  }

  function cancel(): void {
    if (!prompting || turn.signal.aborted || sessionId === undefined) return;
    // Written before the answers to the open questions, so the agent knows why they were cancelled.
    void conn.notify("session/cancel", { sessionId });
    turn.abort();
  }

  return {
    async initialize(signal) {
      const result = record(
        await send(
          "initialize",
          {
            protocolVersion: PROTOCOL_VERSION,
            clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            clientInfo: options.clientInfo,
          },
          signal ? { signal } : undefined,
        ),
      );
      if (result.protocolVersion !== PROTOCOL_VERSION) {
        throw new Error(
          `The ACP agent speaks protocol version ${String(result.protocolVersion)}; Karsa supports version ${PROTOCOL_VERSION}.`,
        );
      }
      agent = agentInfoOf(result);
      return agent;
    },

    async authStatus(signal) {
      if (!initialized().capabilities.authStatus) return undefined;
      const result = record(await send("auth/status", {}, signal ? { signal } : undefined));
      return {
        state: AUTH_STATES.includes(result.state) ? (result.state as AcpAuthStatus["state"]) : "unknown",
        accounts: (Array.isArray(result.accounts) ? result.accounts : []).flatMap((a) =>
          isRecord(a) && typeof a.label === "string"
            ? [{ label: a.label, ...(typeof a.active === "boolean" ? { active: a.active } : {}) }]
            : [],
        ),
      };
    },

    async openSession({ cwd, mcpServers, sessionId: stored, signal }) {
      const { capabilities } = initialized();
      if (!isAbsolute(cwd)) throw new Error(`The session folder must be an absolute path (got "${cwd}").`);
      if (prompting) throw new Error("A prompt is already running in this ACP session.");
      const { servers, skipped } = wireServers(mcpServers ?? [], capabilities);
      const base = { cwd, mcpServers: servers };
      let rebound: AcpOpenedSession["rebound"];
      if (stored !== undefined) {
        const via = capabilities.resumeSession ? "resume" : capabilities.loadSession ? "load" : undefined;
        if (via === undefined) rebound = { from: stored, reason: "the agent can neither resume nor load sessions" };
        else {
          try {
            await open(`session/${via}`, { sessionId: stored, ...base }, signal);
            return { sessionId: stored, via, skippedMcpServers: skipped };
          } catch (err) {
            // Only "no such session" starts over: any other failure must not drop the conversation.
            if (!(err instanceof RpcError && err.code === ErrorCode.ResourceNotFound)) throw err;
            rebound = { from: stored, reason: err.message };
          }
        }
      }
      const id = await open("session/new", base, signal);
      return { sessionId: id, via: "new", ...(rebound ? { rebound } : {}), skippedMcpServers: skipped };
    },

    async prompt(input) {
      if (sessionId === undefined) throw new Error("No ACP session is open.");
      if (prompting) throw new Error("A prompt is already running in this ACP session.");
      const parts: Content[] = typeof input === "string" ? [{ type: "text", text: input }] : input;
      const current = new AbortController();
      turn = current;
      prompting = true;
      let result: PromptResult | undefined;
      const finish = (value: PromptResult): PromptResult => {
        result = value;
        emit(translator.end(value));
        return value;
      };
      try {
        emit(translator.start(parts));
        // A listener may have cancelled before anything was sent.
        if (current.signal.aborted) return finish({ stopReason: "cancelled" });
        const prompt = promptBlocks(parts, initialized().capabilities.promptImage);
        await send(
          "session/prompt",
          { sessionId, prompt },
          { onResponse: (response, error) => void finish(promptResult(response, error, current.signal.aborted)) },
        );
      } catch (err) {
        if (result === undefined) finish(promptResult(undefined, err, current.signal.aborted));
        if (err instanceof AcpAuthRequiredError) throw err;
      } finally {
        prompting = false;
      }
      return result!;
    },

    cancel,

    async setConfigOption(configId, value, signal) {
      const option = translator.configOptions.find((o) => o.id === configId);
      if (sessionId === undefined || !option?.options.some((o) => o.value === value)) {
        throw new Error(`The ACP agent does not offer ${configId}=${value}.`);
      }
      await send(
        "session/set_config_option",
        { sessionId, configId, value },
        {
          ...(signal ? { signal } : {}),
          onResponse(result) {
            const configOptions = record(result).configOptions;
            if (Array.isArray(configOptions)) translator.setConfigOptions(configOptions);
          },
        },
      );
      return translator.configOptions;
    },

    async close(signal) {
      cancel();
      // Also outside a prompt: whatever is still asked is answered "cancelled".
      turn.abort();
      const id = sessionId;
      sessionId = undefined;
      if (id === undefined || !agent?.capabilities.closeSession || conn.closed) return;
      try {
        await send("session/close", { sessionId: id }, signal ? { signal } : undefined);
      } catch (err) {
        if (!(err instanceof RpcError && err.code === ErrorCode.ResourceNotFound)) {
          options.onDiagnostic?.(`session/close failed: ${errorMessage(err)}`);
        }
      }
    },

    get agent() {
      return agent;
    },
    get sessionId() {
      return sessionId;
    },
    get configOptions() {
      return translator.configOptions;
    },
    get commands() {
      return translator.commands;
    },
    get usage() {
      return translator.usage;
    },
    closed,
  };
}
