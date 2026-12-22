// The ACP agent: the methods of Agent Client Protocol v1 that Karsa implements, on top of a
// `SessionHost` supplied by the wiring layer (cli), which owns the real Karsa sessions.
//
// Implemented: initialize, authenticate, session/new, session/load, session/resume, session/list,
// session/close, session/delete, session/set_mode, session/set_model, session/set_config_option,
// session/prompt, session/cancel. Everything else is "method not found" (-32601).
// The client's fs and terminal (when advertised) are used through requests WE send
// (fs/read_text_file, terminal/create, …); incoming calls to those methods are not ours to answer.

import type { ConversationItem } from "../core";
import { errorMessage } from "../shared/errors";
import { clientFeatures, type ClientLink } from "./client-adapters";
import { promptToParts } from "./content";
import { cancel, type Entry, type Slot } from "./entry";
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
import { openParams } from "./open-params";
import { absolutePath, asParams, decodeCursor, encodeCursor, optAbsolutePaths, optString, parseMcpServers, reqString } from "./params";
import { emitTitleUpdate, runPrompt } from "./prompt";
import { conversationToUpdates, replayPlanEntries } from "./replay";
import { applyConfigOption, applyMode, applyModel, configOptionsOf, sessionExtras } from "./session-config";
import { DEFAULT_PAGE_SIZE, PROTOCOL_VERSION, type AcpServer, type AcpServerOptions, type HostSession } from "./types";
import { TurnTranslator } from "./updates";

export type { HostSession };

export function createAcpServer(options: AcpServerOptions): AcpServer {
  const { host } = options;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const redact = options.redact ?? ((s: string) => s);
  const entries = new Map<string, Entry>();
  const opening = new Set<string>();
  const closers = new Set<Promise<void>>();
  /** Close operations in flight per session id, so `session/delete` can await a close it did not start. */
  const pendingClose = new Map<string, Promise<void>>();
  /** `deleteStored` of a just-closed session, kept so a following delete can still remove its log. */
  const closedDeleteStored = new Map<string, () => Promise<void>>();
  let initialized = false;
  let clientCapabilities: Record<string, unknown> | undefined;

  // `conn` is created below; nothing uses it before the first request arrives.
  const link: ClientLink = {
    get conn() {
      return conn;
    },
    capabilities: () => clientCapabilities,
  };

  const diag = (m: string): void => {
    try {
      options.onDiagnostic?.(m);
    } catch {
      // never break the protocol over a log line
    }
  };

  function register(session: HostSession, cwd: string, slot: Slot, additionalDirectories?: string[]): Entry {
    const features = clientFeatures(clientCapabilities);
    const translator = new TurnTranslator({
      tools: session.tools,
      cwd,
      contextWindow: session.contextWindow,
      usage: () => ({ lastCall: session.agent.lastCallUsage, cost: session.agent.cost }),
      send: (update) => conn.notify("session/update", { sessionId: session.id, update }),
      ...(session.showThinking !== undefined ? { showThinking: session.showThinking } : {}),
      clientAdvertisesCompaction: features.compaction,
      clientAdvertisesNotices: features.notices,
      // ACP: supplying `plan` (e.g. `{}`) or `true` in clientCapabilities enables plan_update/plan_removed;
      // `{ plan: false }` explicitly disables it.
      ...(clientCapabilities?.plan === true ||
      (typeof clientCapabilities?.plan === "object" &&
        clientCapabilities.plan !== null &&
        !Array.isArray(clientCapabilities.plan))
        ? { clientAdvertisesPlan: true }
        : {}),
    });
    slot.id = session.id;
    slot.translator = translator;
    const entry: Entry = {
      id: session.id,
      cwd,
      ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
      session,
      ...(session.model !== undefined ? { openedModel: session.model } : {}),
      translator,
      unsubscribe: session.agent.subscribe(translator.listener),
      running: false,
      cancelled: false,
      closing: false,
      hasTitle: session.title !== undefined && session.title.trim() !== "",
      settled: undefined,
    };
    entries.set(session.id, entry);
    return entry;
  }

  /** Sends the warnings collected while the session opened, and from now on each one as it comes. */
  function deliverWarnings(entry: Entry, slot: Slot): void {
    const deliver = (message: string): void => {
      if (entry.closing) return; // the session is gone for the client
      void entry.translator.notice(redact(message)).catch((err) => diag(`sending a notice failed: ${errorMessage(err)}`));
    };
    for (const message of slot.warnings?.splice(0) ?? []) deliver(message);
    slot.warn = deliver;
  }

  async function closeEntry(entry: Entry): Promise<void> {
    entry.closing = true;
    cancel(entry);
    await entry.settled;
    entry.unsubscribe();
    try {
      await entry.session.close();
    } catch (err) {
      diag(`closing session ${entry.id} failed: ${errorMessage(err)}`);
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
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
        mcpCapabilities: { http: true, sse: true },
        sessionCapabilities: { list: {}, resume: {}, close: {}, delete: {}, title: {} },
      },
      agentInfo: options.agentInfo,
      authMethods: [],
    };
  }

  async function newSession(params: unknown, ctx: RequestContext): Promise<unknown> {
    const p = asParams(params);
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);
    const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
    const systemPrompt = optString(p, "systemPrompt");
    const slot: Slot = {};
    const session = await host.create(
      openParams(link, cwd, mcpServers, slot, {
        ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      }),
    );
    const entry = register(session, cwd, slot, additionalDirectories);
    await sendAvailableCommands(entry);
    // A new session's id reaches the client with the response, so its notices follow it.
    ctx.afterResponse(() => deliverWarnings(entry, slot));
    return { sessionId: session.id, ...sessionExtras(entry) };
  }

  async function openStored(params: unknown, replay: boolean): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);
    const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
    const systemPrompt = optString(p, "systemPrompt");

    // A close answers at once and finishes later: the log is not free until then.
    const closing = pendingClose.get(sessionId);
    if (closing !== undefined) await closing;

    const existing = entries.get(sessionId);
    if (existing && !existing.closing) {
      // Already open in this process: reuse it (it keeps its own MCP servers and folders).
      if (existing.cwd !== cwd) throw invalidParams(`Session ${sessionId} is open with a different cwd (${existing.cwd}).`);
      if (existing.running) throw invalidRequest(`Session ${sessionId} is busy with a prompt.`);
      if (replay) {
        const items = await host.readConversation(sessionId, cwd);
        await sendReplay(existing, items);
      }
      return sessionExtras(existing);
    }
    if (opening.has(sessionId)) throw invalidRequest(`Session ${sessionId} is already being opened.`);
    opening.add(sessionId);
    try {
      const slot: Slot = { id: sessionId };
      const { session, conversation } = await host.open(
        sessionId,
        openParams(link, cwd, mcpServers, slot, {
          ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        }),
      );
      const entry = register(session, cwd, slot, additionalDirectories);
      if (replay) await sendReplay(entry, conversation);
      deliverWarnings(entry, slot);
      await sendAvailableCommands(entry);
      return sessionExtras(entry);
    } finally {
      opening.delete(sessionId);
    }
  }

  async function sendReplay(entry: Entry, items: readonly ConversationItem[]): Promise<void> {
    for (const update of conversationToUpdates(items, entry.session.tools, entry.cwd)) {
      await conn.notify("session/update", { sessionId: entry.id, update });
    }
    const plan = replayPlanEntries(items);
    if (plan !== undefined) await entry.translator.planUpdate(plan, "karsa-todo");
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
      ...(page.hasMore ? { nextCursor: encodeCursor(offset + pageSize) } : {}),
    };
  }

  async function closeSession(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const id = reqString(p, "sessionId");
    const entry = entries.get(id);
    if (!entry) return {}; // closing is idempotent
    entries.delete(id);
    if (host.delete === undefined && entry.session.deleteStored !== undefined) {
      closedDeleteStored.set(id, () => entry.session.deleteStored!());
    }
    // The answer does not wait: the review and the cleanup run in the background.
    const done = closeEntry(entry);
    closers.add(done);
    pendingClose.set(id, done);
    void done.finally(() => {
      closers.delete(done);
      if (pendingClose.get(id) === done) pendingClose.delete(id);
    });
    return {};
  }

  /** `authenticate`: this agent advertises no auth methods, so there is nothing to do. */
  async function authenticate(params: unknown): Promise<unknown> {
    asParams(params);
    return {};
  }

  async function setMode(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    await applyMode(conn, entry, reqString(p, "modeId"));
    return {};
  }

  async function setModel(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    await applyModel(conn, entry, reqString(p, "modelId"));
    return {};
  }

  async function setConfigOption(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    const configId = reqString(p, "configId");
    const value = reqString(p, "value");
    await applyConfigOption(conn, entry, configId, value);
    return { configOptions: configOptionsOf(entry) };
  }

  /** `session/delete`: close the session if open, then remove its stored log. */
  async function deleteSession(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const id = reqString(p, "sessionId");
    const entry = entries.get(id);
    const finishing = pendingClose.get(id);
    if (host.delete === undefined && entry?.session.deleteStored === undefined && finishing === undefined) {
      throw new RpcError(ErrorCode.MethodNotFound, "session/delete is not supported by this agent.");
    }
    // Claim the id for the whole operation: a concurrent load must not resurrect the session
    // from the log this delete is about to remove (and the log must not be removed from under a
    // session that a load just registered).
    opening.add(id);
    try {
      // A close started earlier (session/close answers without waiting) must FINISH first:
      // the log goes away only after the exit review and the session's own cleanup are done.
      if (finishing !== undefined) await finishing;
      else if (entry) {
        entries.delete(id);
        const done = closeEntry(entry);
        pendingClose.set(id, done);
        try {
          await done;
        } finally {
          if (pendingClose.get(id) === done) pendingClose.delete(id);
        }
      }
      if (host.delete !== undefined) await host.delete(id);
      else if (entry?.session.deleteStored !== undefined) await entry.session.deleteStored();
      else if (closedDeleteStored.has(id)) await closedDeleteStored.get(id)!();
      else throw sessionNotFound(id);
      closedDeleteStored.delete(id);
    } finally {
      opening.delete(id);
    }
    return {};
  }

  async function sendAvailableCommands(entry: Entry): Promise<void> {
    const cmds = entry.session.availableCommands;
    if (!cmds || cmds.length === 0) return;
    await conn.notify("session/update", {
      sessionId: entry.id,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: cmds.map((c) => ({
          name: c.name,
          description: c.description,
          ...(c.input ? { input: c.input } : {}),
        })),
      },
    });
  }

  async function setTitle(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const rawTitle = reqString(p, "title");
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
    if (title === "") throw invalidParams("title must not be empty.");
    const entry = need(sessionId);
    await emitTitleUpdate(conn, entry, title);
    return { title };
  }

  /** `session/prompt`. */
  async function prompt(params: unknown, ctx: RequestContext): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const parts = promptToParts(p.prompt, options.maxImageBytes !== undefined ? { maxImageBytes: options.maxImageBytes } : {});
    const entry = need(sessionId);
    if (entry.running) throw invalidRequest(`Session ${sessionId} is already running a prompt.`);
    return runPrompt({ conn, redact }, entry, parts, ctx);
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
    authenticate: (p) => authenticate(p),
    "session/new": (p, ctx) => newSession(p, ctx),
    "session/load": (p) => openStored(p, true),
    "session/resume": (p) => openStored(p, false),
    "session/list": (p) => list(p),
    "session/close": (p) => closeSession(p),
    "session/delete": (p) => deleteSession(p),
    "session/set_mode": (p) => setMode(p),
    "session/set_model": (p) => setModel(p),
    "session/set_config_option": (p) => setConfigOption(p),
    "session/set_title": (p) => setTitle(p),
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
