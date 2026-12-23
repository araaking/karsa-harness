// The ACP agent: the methods of Agent Client Protocol v1 that Karsa implements, on top of a
// `SessionHost` supplied by the wiring layer (cli), which owns the real Karsa sessions.
//
// Implemented: initialize, authenticate, session/new, session/load, session/resume, session/list,
// session/close, session/delete, session/set_mode, session/set_model, session/set_config_option,
// session/prompt, session/cancel. Everything else is "method not found" (-32601).
// The client's fs and terminal (when advertised) are used through requests WE send
// (fs/read_text_file, terminal/create, …); incoming calls to those methods are not ours to answer.

import { isRecord } from "../shared/is-record";
import type { ClientLink } from "./client-adapters";
import { promptToParts } from "./content";
import { cancel, type Entry } from "./entry";
import { createConnection, ErrorCode, invalidParams, invalidRequest, RpcError, type Connection, type RequestContext } from "./jsonrpc";
import { asParams, reqString } from "./params";
import { emitTitleUpdate, runPrompt } from "./prompt";
import {
  closeEntry,
  handleCloseSession,
  handleDeleteSession,
  handleListSessions,
  handleNewSession,
  handleOpenStored,
  needSession,
  type AcpServerState,
} from "./server-sessions";
import { applyConfigOption, applyMode, applyModel, configOptionsOf } from "./session-config";
import { DEFAULT_PAGE_SIZE, PROTOCOL_VERSION, type AcpServer, type AcpServerOptions, type HostSession } from "./types";

export type { HostSession };

export function createAcpServer(options: AcpServerOptions): AcpServer {
  const { host } = options;
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const redact = options.redact ?? ((s: string) => s);
  const entries = new Map<string, Entry>();
  const closers = new Set<Promise<void>>();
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

  const state: AcpServerState = {
    host,
    link,
    get conn() {
      return conn;
    },
    pageSize,
    redact,
    diag,
    capabilities: () => clientCapabilities,
    entries,
    opening: new Set<string>(),
    closers,
    pendingClose: new Map<string, Promise<void>>(),
    closedDeleteStored: new Map<string, () => Promise<void>>(),
  };

  // ---- methods ----

  async function initialize(params: unknown): Promise<unknown> {
    const p = asParams(params);
    if (typeof p.protocolVersion !== "number" || !Number.isInteger(p.protocolVersion)) {
      throw invalidParams("protocolVersion is required and must be an integer.");
    }
    clientCapabilities = isRecord(p.clientCapabilities) ? p.clientCapabilities : {};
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

  /** `authenticate`: this agent advertises no auth methods, so there is nothing to do. */
  async function authenticate(params: unknown): Promise<unknown> {
    asParams(params);
    return {};
  }

  async function setMode(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = needSession(state, reqString(p, "sessionId"));
    await applyMode(conn, entry, reqString(p, "modeId"));
    return {};
  }

  async function setModel(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = needSession(state, reqString(p, "sessionId"));
    await applyModel(conn, entry, reqString(p, "modelId"));
    return {};
  }

  async function setConfigOption(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = needSession(state, reqString(p, "sessionId"));
    const configId = reqString(p, "configId");
    const value = reqString(p, "value");
    await applyConfigOption(conn, entry, configId, value);
    return { configOptions: configOptionsOf(entry) };
  }

  async function setTitle(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const rawTitle = reqString(p, "title");
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
    if (title === "") throw invalidParams("title must not be empty.");
    const entry = needSession(state, sessionId);
    await emitTitleUpdate(conn, entry, title);
    return { title };
  }

  /** `session/prompt`. */
  async function prompt(params: unknown, ctx: RequestContext): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const parts = promptToParts(p.prompt, options.maxImageBytes !== undefined ? { maxImageBytes: options.maxImageBytes } : {});
    const entry = needSession(state, sessionId);
    if (entry.running) throw invalidRequest(`Session ${sessionId} is already running a prompt.`);
    return runPrompt({ conn, redact }, entry, parts, ctx);
  }

  function cancelNotification(params: unknown): void {
    const id = isRecord(params) ? params.sessionId : undefined;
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
    "session/new": (p, ctx) => handleNewSession(state, p, ctx),
    "session/load": (p) => handleOpenStored(state, p, true),
    "session/resume": (p) => handleOpenStored(state, p, false),
    "session/list": (p) => handleListSessions(state, p),
    "session/close": (p) => handleCloseSession(state, p),
    "session/delete": (p) => handleDeleteSession(state, p),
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
      await Promise.all([...[...entries.values()].filter((e) => !e.closing).map((e) => closeEntry(state, e)), ...closers]);
      entries.clear();
    },
  };
}
