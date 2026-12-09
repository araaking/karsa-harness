// The ACP agent: the methods of Agent Client Protocol v1 that Karsa implements, on top of a
// `SessionHost` supplied by the wiring layer (cli), which owns the real Karsa sessions.
//
// Implemented: initialize, session/new, session/load, session/resume, session/list, session/close,
// session/prompt, session/cancel. Everything else is "method not found" (-32601).

import type { AgentListener, AskPermission, ConversationItem, GateDecision, PromptResult, Tool, ToolCallInfo, Usage } from "../core";
import { promptToText } from "./content";
import {
  createConnection,
  ErrorCode,
  invalidParams,
  invalidRequest,
  RpcError,
  sessionNotFound,
  type Connection,
  type RequestContext,
} from "./jsonrpc";
import {
  absolutePath,
  asParams,
  decodeCursor,
  encodeCursor,
  optString,
  parseMcpServers,
  reqString,
  type McpServerSpec,
} from "./params";
import { createAsk } from "./permission";
import { conversationToUpdates } from "./replay";
import { TurnTranslator } from "./updates";

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PAGE_SIZE = 50;

/** The part of `Agent` the server drives. */
export interface SessionAgent {
  prompt(text: string): Promise<PromptResult>;
  abort(): void;
  subscribe(listener: AgentListener): () => void;
  readonly cost: number | undefined;
  readonly lastCallUsage: Usage | undefined;
}

/** One open Karsa session, as the server sees it. */
export interface HostSession {
  id: string;
  agent: SessionAgent;
  tools: readonly Tool[];
  contextWindow: number | undefined;
  /**
   * Ends the session: runs the post-session review (bounded), stops the session's MCP servers and
   * memory. Resolves when all of that is done; never throws.
   */
  close(): Promise<void>;
}

/** What the host needs to build a session whose permission questions go to the ACP client. */
export interface OpenParams {
  cwd: string;
  mcpServers: McpServerSpec[];
  /** The gate's way of asking (`session/request_permission`). */
  ask: AskPermission;
  /** Called after the gate decided a call (before it runs); lets the server report `in_progress`. */
  onGateDecision(call: ToolCallInfo, decision: GateDecision): Promise<void>;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  /** ISO 8601. */
  updatedAt?: string;
}

export interface SessionHost {
  /** Opens a new session. */
  create(params: OpenParams): Promise<HostSession>;
  /** Opens a stored session and continues it in the same log. Throws `sessionNotFound` for an unknown id. */
  open(sessionId: string, params: OpenParams): Promise<{ session: HostSession; conversation: ConversationItem[] }>;
  /** The conversation of a stored session, read from disk (for a session that is already open). */
  readConversation(sessionId: string, cwd: string): Promise<ConversationItem[]>;
  /** Newest first. `hasMore` says whether a further page exists. */
  list(params: { cwd?: string; offset: number; limit: number }): Promise<{ sessions: SessionSummary[]; hasMore: boolean }>;
}

export interface AcpServerOptions {
  lines: AsyncIterable<string>;
  write(line: string): void | Promise<void>;
  host: SessionHost;
  agentInfo: { name: string; title: string; version: string };
  pageSize?: number;
  /** Removes secrets from an error text before it goes to the client. */
  redact?(text: string): string;
  onDiagnostic?(message: string): void;
}

export interface AcpServer {
  /** Serves until the input ends, then cleans up (cancels prompts, closes every session in parallel). */
  run(): Promise<void>;
  readonly connection: Connection;
  /** What the client said it supports in `initialize` (`undefined` before that). */
  readonly clientCapabilities: Record<string, unknown> | undefined;
}

interface Slot {
  id?: string;
  translator?: TurnTranslator;
}

interface Entry {
  id: string;
  cwd: string;
  session: HostSession;
  translator: TurnTranslator;
  unsubscribe(): void;
  running: boolean;
  cancelled: boolean;
  closing: boolean;
  settled: Promise<void> | undefined;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAcpServer(options: AcpServerOptions): AcpServer {
  const { host } = options;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const redact = options.redact ?? ((s: string) => s);
  const entries = new Map<string, Entry>();
  const opening = new Set<string>();
  const closers = new Set<Promise<void>>();
  let initialized = false;
  let clientCapabilities: Record<string, unknown> | undefined;

  const diag = (m: string): void => {
    try {
      options.onDiagnostic?.(m);
    } catch {
      // never break the protocol over a log line
    }
  };

  function openParams(cwd: string, mcpServers: McpServerSpec[], slot: Slot): OpenParams {
    return {
      cwd,
      mcpServers,
      ask: createAsk({
        conn: { request: (m, p, o) => conn.request(m, p, o) },
        sessionId: () => slot.id ?? "",
        snapshot: (req) =>
          slot.translator?.snapshot(req.toolCallId, req.summary) ?? {
            toolCallId: req.toolCallId,
            title: req.summary,
            kind: "other",
          },
      }),
      async onGateDecision(call, decision) {
        if (decision.decision === "allow") await slot.translator?.executionApproved(call.id);
      },
    };
  }

  function register(session: HostSession, cwd: string, slot: Slot): Entry {
    const translator = new TurnTranslator({
      tools: session.tools,
      cwd,
      contextWindow: session.contextWindow,
      usage: () => ({ lastCall: session.agent.lastCallUsage, cost: session.agent.cost }),
      send: (update) => conn.notify("session/update", { sessionId: session.id, update }),
    });
    slot.id = session.id;
    slot.translator = translator;
    const entry: Entry = {
      id: session.id,
      cwd,
      session,
      translator,
      unsubscribe: session.agent.subscribe(translator.listener),
      running: false,
      cancelled: false,
      closing: false,
      settled: undefined,
    };
    entries.set(session.id, entry);
    return entry;
  }

  /** Aborts the running prompt of a session (no-op when idle). The prompt then ends as `cancelled`. */
  function cancel(entry: Entry): void {
    if (!entry.running || entry.cancelled) return; // one abort per prompt is enough
    entry.cancelled = true;
    entry.session.agent.abort();
  }

  async function closeEntry(entry: Entry): Promise<void> {
    entry.closing = true;
    cancel(entry);
    await entry.settled;
    entry.unsubscribe();
    try {
      await entry.session.close();
    } catch (err) {
      diag(`closing session ${entry.id} failed: ${messageOf(err)}`);
    }
  }

  const need = (id: string): Entry => {
    const entry = entries.get(id);
    if (!entry || entry.closing) throw sessionNotFound(id);
    return entry;
  };

  // ---- methods ----

  async function initialize(params: unknown): Promise<unknown> {
    const p = asParams(params);
    if (typeof p.protocolVersion !== "number" || !Number.isInteger(p.protocolVersion)) {
      throw invalidParams("protocolVersion is required and must be an integer.");
    }
    const caps = p.clientCapabilities;
    clientCapabilities = typeof caps === "object" && caps !== null && !Array.isArray(caps) ? (caps as Record<string, unknown>) : {};
    initialized = true;
    // Only version 1 exists. Whatever the client asked for, this is the version we speak.
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
        mcpCapabilities: { http: false, sse: false },
        sessionCapabilities: { list: {}, resume: {}, close: {} },
      },
      agentInfo: options.agentInfo,
      authMethods: [],
    };
  }

  async function newSession(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);
    const slot: Slot = {};
    const session = await host.create(openParams(cwd, mcpServers, slot));
    register(session, cwd, slot);
    return { sessionId: session.id };
  }

  async function openStored(params: unknown, replay: boolean): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);

    const existing = entries.get(sessionId);
    if (existing && !existing.closing) {
      // Already open in this process: reuse it (it keeps its own MCP servers).
      if (existing.cwd !== cwd) throw invalidParams(`Session ${sessionId} is open with a different cwd (${existing.cwd}).`);
      if (existing.running) throw invalidRequest(`Session ${sessionId} is busy with a prompt.`);
      if (replay) {
        const items = await host.readConversation(sessionId, cwd);
        await sendReplay(existing, items);
      }
      return {};
    }
    if (opening.has(sessionId)) throw invalidRequest(`Session ${sessionId} is already being opened.`);
    opening.add(sessionId);
    try {
      const slot: Slot = { id: sessionId };
      const { session, conversation } = await host.open(sessionId, openParams(cwd, mcpServers, slot));
      const entry = register(session, cwd, slot);
      if (replay) await sendReplay(entry, conversation);
      return {};
    } finally {
      opening.delete(sessionId);
    }
  }

  async function sendReplay(entry: Entry, items: readonly ConversationItem[]): Promise<void> {
    for (const update of conversationToUpdates(items, entry.session.tools, entry.cwd)) {
      await conn.notify("session/update", { sessionId: entry.id, update });
    }
    await entry.translator.reportUsage();
  }

  async function list(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const cwdParam = optString(p, "cwd");
    const cwd = cwdParam === undefined ? undefined : absolutePath(cwdParam, "cwd");
    const cursor = optString(p, "cursor");
    const offset = cursor === undefined ? 0 : decodeCursor(cursor);
    const page = await host.list({ ...(cwd !== undefined ? { cwd } : {}), offset, limit: pageSize });
    return {
      sessions: page.sessions,
      ...(page.hasMore ? { nextCursor: encodeCursor(offset + page.sessions.length) } : {}),
    };
  }

  async function closeSession(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const id = reqString(p, "sessionId");
    const entry = entries.get(id);
    if (!entry) return {}; // closing is idempotent
    entries.delete(id);
    // The answer does not wait: the review and the cleanup run in the background.
    const done = closeEntry(entry);
    closers.add(done);
    void done.finally(() => closers.delete(done));
    return {};
  }

  /** `session/prompt`. The agent's `prompt` is called before the first await, so a cancel that follows finds it running. */
  async function prompt(params: unknown, ctx: RequestContext): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const text = promptToText(p.prompt);
    const entry = need(sessionId);
    if (entry.running) throw invalidRequest(`Session ${sessionId} is already running a prompt.`);

    entry.running = true;
    entry.cancelled = false;
    let release!: () => void;
    entry.settled = new Promise<void>((r) => (release = r));
    const onCancelRequest = (): void => cancel(entry);
    ctx.signal.addEventListener("abort", onCancelRequest, { once: true });
    try {
      let result: PromptResult;
      try {
        result = await entry.session.agent.prompt(text);
      } catch (err) {
        if (entry.cancelled) result = { stopReason: "cancelled" };
        else throw new RpcError(ErrorCode.InternalError, redact(messageOf(err)));
      }
      await entry.translator.finish();
      if (result.stopReason === "error") {
        // A failure caused by the abort is a cancellation, not an error.
        if (entry.cancelled) return { stopReason: "cancelled" };
        throw new RpcError(ErrorCode.InternalError, redact(result.error ?? "The model call failed."));
      }
      return { stopReason: result.stopReason };
    } finally {
      ctx.signal.removeEventListener("abort", onCancelRequest);
      entry.running = false;
      release();
    }
  }

  function cancelNotification(params: unknown): void {
    const p = params;
    const id = typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>).sessionId : undefined;
    if (typeof id !== "string") {
      diag("session/cancel without a sessionId was ignored");
      return;
    }
    const entry = entries.get(id);
    if (entry) cancel(entry);
  }

  type Handler = (params: unknown, ctx: RequestContext) => Promise<unknown>;
  const handlers: Record<string, Handler> = {
    initialize: (p) => initialize(p),
    "session/new": (p) => newSession(p),
    "session/load": (p) => openStored(p, true),
    "session/resume": (p) => openStored(p, false),
    "session/list": (p) => list(p),
    "session/close": (p) => closeSession(p),
    "session/prompt": (p, ctx) => prompt(p, ctx),
    // `session/cancel` is a notification; answered here only if a client sends it as a request.
    "session/cancel": async (p) => {
      cancelNotification(p);
      return {};
    },
  };

  const conn: Connection = createConnection({
    lines: options.lines,
    write: options.write,
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
    async onRequest(method, params, ctx) {
      if (method !== "initialize" && !initialized) {
        throw invalidRequest("The connection is not initialized: send initialize first.");
      }
      const handler = Object.hasOwn(handlers, method) ? handlers[method] : undefined;
      if (!handler) throw new RpcError(ErrorCode.MethodNotFound, `Method not found: ${method}`);
      return handler(params, ctx);
    },
    onNotification(method, params) {
      if (method === "session/cancel") cancelNotification(params);
      // Anything else (including extension notifications) is ignored.
    },
  });

  return {
    connection: conn,
    get clientCapabilities() {
      return clientCapabilities;
    },
    async run() {
      await conn.run();
      // The input ended: stop whatever is running, let the answers go out, then close every session at once.
      for (const entry of entries.values()) cancel(entry);
      await conn.idle();
      await Promise.all([...[...entries.values()].filter((e) => !e.closing).map(closeEntry), ...closers]);
      entries.clear();
    },
  };
}
