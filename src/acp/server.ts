// The ACP agent: the methods of Agent Client Protocol v1 that Karsa implements, on top of a
// `SessionHost` supplied by the wiring layer (cli), which owns the real Karsa sessions.
//
// Implemented: initialize, authenticate, session/new, session/load, session/resume, session/list,
// session/close, session/delete, session/set_mode, session/set_model, session/set_config_option,
// session/prompt, session/cancel. Everything else is "method not found" (-32601).
// The client's fs and terminal (when advertised) are used through requests WE send
// (fs/read_text_file, terminal/create, …); incoming calls to those methods are not ours to answer.

import type { AgentListener, AskPermission, AskUser, Content, ConversationItem, GateDecision, PromptResult, Tool, ToolCallInfo, Usage } from "../core";
import { partsToText, promptToParts } from "./content";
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
  optAbsolutePaths,
  optString,
  parseMcpServers,
  reqString,
  type McpServerSpec,
} from "./params";
import { createAsk } from "./permission";
import { conversationToUpdates, replayPlanEntries } from "./replay";
import { TurnTranslator, type PlanEntry } from "./updates";

/** Session mode ids, in display order (mirrors the wiring layer's mode names). */
export const MODE_IDS = ["minimal", "standard", "parallel"] as const;
const MODE_NAMES: Record<string, string> = { minimal: "Minimal (read-only)", standard: "Standard", parallel: "Parallel" };

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PAGE_SIZE = 50;

/** The part of `Agent` the server drives. */
export interface SessionAgent {
  prompt(text: string): Promise<PromptResult>;
  /** Rich prompt (text + images); falls back to `prompt(text)` when absent. */
  promptContent?(parts: Content[]): Promise<PromptResult>;
  abort(): void;
  subscribe(listener: AgentListener): () => void;
  readonly cost: number | undefined;
  readonly lastCallUsage: Usage | undefined;
}

export interface PlanEntryUpdate {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

/** The client's file system, when it advertised it in `initialize` (`fs/readTextFile` etc.). */
export interface ClientFs {
  /** The client advertised `readTextFile`. */
  canRead: boolean;
  /** The client advertised `writeTextFile`. */
  canWrite: boolean;
  readTextFile(path: string, signal?: AbortSignal): Promise<string>;
  writeTextFile(path: string, content: string, signal?: AbortSignal): Promise<void>;
}

export interface TerminalExitStatus {
  exitCode?: number | null;
  signal?: string | null;
}

/** The client's terminal, when it advertised it in `initialize` (`terminal: true`). */
export interface ClientTerminal {
  create(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string>;
  output(terminalId: string, signal?: AbortSignal): Promise<{ output: string; exitStatus?: TerminalExitStatus | null; truncated?: boolean }>;
  waitForExit(terminalId: string, signal?: AbortSignal): Promise<TerminalExitStatus | null>;
  kill(terminalId: string, signal?: AbortSignal): Promise<void>;
  release(terminalId: string, signal?: AbortSignal): Promise<void>;
}

export interface AcpModel {
  modelId: string;
  name?: string;
}

export interface ConfigOptionDef {
  id: string;
  name: string;
  type: "enum";
  currentValue: string;
  options: { value: string; name: string }[];
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string };
}

/** One open Karsa session, as the server sees it. */
export interface HostSession {
  id: string;
  agent: SessionAgent;
  tools: readonly Tool[];
  contextWindow: number | undefined;
  /** Forward thinking deltas as `agent_thought_chunk` updates. */
  showThinking?: boolean;
  /** Current session mode id (`minimal` | `standard` | `parallel`). */
  mode?: string;
  /** Current model id. */
  model?: string;
  /** Existing session title, if any. */
  title?: string;
  /** Models `session/set_model` may pick from. */
  availableModels?: readonly AcpModel[];
  /** Slash commands advertised via `available_commands_update`. */
  availableCommands?: readonly AvailableCommand[];
  setMode?(mode: string): void | Promise<void>;
  setModel?(modelId: string): void | Promise<void>;
  setShowThinking?(on: boolean): void | Promise<void>;
  setTitle?(title: string): void | Promise<void>;
  expandCommand?(name: string, args: string): Promise<{ handled: boolean; prompt?: string; output?: string }>;
  /** Deletes this session's stored log (called after the session was closed). */
  deleteStored?(): Promise<void>;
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
  /** Structured question callback (`elicitation/create` when supported, else `request_permission`). */
  askUser?: AskUser;
  /** Called after the gate decided a call (before it runs); lets the server report `in_progress`. */
  onGateDecision(call: ToolCallInfo, decision: GateDecision): Promise<void>;
  /** The client's fs, when advertised; the host delegates read/write tools to it. */
  clientFs?: ClientFs | null;
  /** The client's terminal, when advertised; the host delegates the bash tool to it. */
  clientTerminal?: ClientTerminal | null;
  /** Extra folders the session may read in (`additionalDirectories`). */
  additionalDirectories?: string[];
  /** Client-supplied system prompt (unstable ACP field); replaces the static one. */
  systemPrompt?: string;
  /** Plan updates to forward as `plan` / `plan_update` notifications. */
  onPlan?(entries: PlanEntryUpdate[], planId?: string): void | Promise<void>;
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
  /** Deletes a stored session's log by id (for `session/delete` of a session that is not open). */
  delete?(sessionId: string): Promise<void>;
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
  /** Largest accepted prompt image in bytes (the wiring layer knows the provider). Default: the strictest limit. */
  maxImageBytes?: number;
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
  additionalDirectories?: string[];
  session: HostSession;
  translator: TurnTranslator;
  unsubscribe(): void;
  running: boolean;
  cancelled: boolean;
  closing: boolean;
  hasTitle: boolean;
  settled: Promise<void> | undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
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
  /** Close operations in flight per session id, so `session/delete` can await a close it did not start. */
  const pendingClose = new Map<string, Promise<void>>();
  /** `deleteStored` of a just-closed session, kept so a following delete can still remove its log. */
  const closedDeleteStored = new Map<string, () => Promise<void>>();
  let initialized = false;
  let clientCapabilities: Record<string, unknown> | undefined;

  const diag = (m: string): void => {
    try {
      options.onDiagnostic?.(m);
    } catch {
      // never break the protocol over a log line
    }
  };

  /** Builds the client-fs delegate when the client advertised it in `initialize`. */
  function clientFsFor(slot: Slot): ClientFs | null {
    const fs = asRecord(clientCapabilities?.fs);
    const canRead = fs?.readTextFile === true;
    const canWrite = fs?.writeTextFile === true;
    if (!canRead && !canWrite) return null;
    const obj = (v: unknown, method: string): Record<string, unknown> => {
      const r = asRecord(v);
      if (r === undefined) throw new Error(`${method} returned an unexpected result from the client.`);
      return r;
    };
    return {
      canRead,
      canWrite,
      async readTextFile(path, signal) {
        const r = obj(
          await conn.request("fs/read_text_file", { sessionId: slot.id ?? "", path }, signal !== undefined ? { signal } : undefined),
          "fs/read_text_file",
        );
        if (typeof r.content !== "string") throw new Error("fs/read_text_file returned no content.");
        return r.content;
      },
      async writeTextFile(path, content, signal) {
        await conn.request(
          "fs/write_text_file",
          { sessionId: slot.id ?? "", path, content },
          signal !== undefined ? { signal } : undefined,
        );
      },
    };
  }

  /** Builds the client-terminal delegate when the client advertised it in `initialize`. */
  function clientTerminalFor(slot: Slot): ClientTerminal | null {
    if (clientCapabilities?.terminal !== true) return null;
    const obj = (v: unknown, method: string): Record<string, unknown> => {
      const r = asRecord(v);
      if (r === undefined) throw new Error(`${method} returned an unexpected result from the client.`);
      return r;
    };
    const exitOf = (r: Record<string, unknown>): TerminalExitStatus | null => {
      const e = asRecord(r.exitStatus);
      if (e === undefined) return null;
      return {
        ...(typeof e.exitCode === "number" || e.exitCode === null ? { exitCode: e.exitCode as number | null } : {}),
        ...(typeof e.signal === "string" || e.signal === null ? { signal: e.signal as string | null } : {}),
      };
    };
    const req = (method: string, params: unknown, signal?: AbortSignal): Promise<unknown> =>
      conn.request(method, params, signal !== undefined ? { signal } : undefined);
    return {
      async create(command, args, cwd, signal) {
        const r = obj(
          await req("terminal/create", { sessionId: slot.id ?? "", command, args, cwd }, signal),
          "terminal/create",
        );
        if (typeof r.terminalId !== "string") throw new Error("terminal/create returned no terminalId.");
        return r.terminalId;
      },
      async output(terminalId, signal) {
        const r = obj(await req("terminal/output", { sessionId: slot.id ?? "", terminalId }, signal), "terminal/output");
        return {
          output: typeof r.output === "string" ? r.output : "",
          exitStatus: exitOf(r),
          truncated: r.truncated === true,
        };
      },
      async waitForExit(terminalId, signal) {
        const r = obj(
          await req("terminal/wait_for_exit", { sessionId: slot.id ?? "", terminalId }, signal),
          "terminal/wait_for_exit",
        );
        return exitOf(r);
      },
      async kill(terminalId, signal) {
        await req("terminal/kill", { sessionId: slot.id ?? "", terminalId }, signal);
      },
      async release(terminalId, signal) {
        await req("terminal/release", { sessionId: slot.id ?? "", terminalId }, signal);
      },
    };
  }

  function openParams(
    cwd: string,
    mcpServers: McpServerSpec[],
    slot: Slot,
    extra?: { additionalDirectories?: string[]; systemPrompt?: string },
  ): OpenParams {
    return {
      cwd,
      mcpServers,
      ...(extra?.additionalDirectories !== undefined ? { additionalDirectories: extra.additionalDirectories } : {}),
      ...(extra?.systemPrompt !== undefined ? { systemPrompt: extra.systemPrompt } : {}),
      clientFs: clientFsFor(slot),
      clientTerminal: clientTerminalFor(slot),
      async onPlan(entries: PlanEntryUpdate[], planId?: string) {
        const plan: PlanEntry[] = entries.map((e) => ({
          content: e.content,
          status: e.status,
          ...(e.priority !== undefined ? { priority: e.priority } : {}),
        }));
        await slot.translator?.planUpdate(plan, planId);
      },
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
      askUser: async (req, signal) => {
        const opts = req.options ?? [];
        const hasElicitation =
          clientCapabilities?.elicitation === true ||
          (typeof clientCapabilities?.elicitation === "object" && clientCapabilities.elicitation !== null);
        if (hasElicitation) {
          const requestedSchema =
            opts.length > 0
              ? {
                  type: "object",
                  properties: {
                    choice: {
                      type: "string",
                      enum: opts.map((o) => o.id),
                    },
                    ...(req.allowFreeText !== false ? { text: { type: "string" } } : {}),
                  },
                }
              : {
                  type: "object",
                  properties: { text: { type: "string" } },
                };
          try {
            const raw = asRecord(
              await conn.request(
                "elicitation/create",
                { sessionId: slot.id ?? "", message: req.question, requestedSchema },
                { signal },
              ),
            );
            if (raw?.action !== "accept") return { kind: "cancelled" };
            const content = asRecord(raw.content);
            if (typeof content?.choice === "string" && content.choice !== "") {
              return { kind: "option", id: content.choice };
            }
            if (typeof content?.text === "string" && content.text.trim() !== "") {
              return { kind: "text", text: content.text.trim() };
            }
            return { kind: "cancelled" };
          } catch {
            return { kind: "cancelled" };
          }
        }
        // Fallback when client does not advertise elicitation: request_permission with the question options.
        const fallbackOptions =
          opts.length > 0
            ? [
                ...opts.map((o) => ({ optionId: o.id, name: o.label, kind: "allow_once" })),
                { optionId: "__cancel__", name: "Cancel", kind: "reject_once" },
              ]
            : [
                { optionId: "__yes__", name: "Yes", kind: "allow_once" },
                { optionId: "__cancel__", name: "Cancel", kind: "reject_once" },
              ];
        try {
          const res = asRecord(
            await conn.request(
              "session/request_permission",
              {
                sessionId: slot.id ?? "",
                toolCall: { toolCallId: `ask_${Date.now()}`, title: req.question, kind: "other" },
                options: fallbackOptions,
              },
              { signal },
            ),
          );
          const outcome = asRecord(res?.outcome);
          const selected = outcome?.outcome === "selected" && typeof outcome.optionId === "string" ? outcome.optionId : undefined;
          if (!selected || selected === "__cancel__") return { kind: "cancelled" };
          if (selected === "__yes__") return { kind: "text", text: "yes" };
          return { kind: "option", id: selected };
        } catch {
          return { kind: "cancelled" };
        }
      },
      async onGateDecision(call, decision) {
        if (decision.decision === "allow") await slot.translator?.executionApproved(call.id);
      },
    };
  }

  function register(session: HostSession, cwd: string, slot: Slot, additionalDirectories?: string[]): Entry {
    const translator = new TurnTranslator({
      tools: session.tools,
      cwd,
      contextWindow: session.contextWindow,
      usage: () => ({ lastCall: session.agent.lastCallUsage, cost: session.agent.cost }),
      send: (update) => conn.notify("session/update", { sessionId: session.id, update }),
      ...(session.showThinking !== undefined ? { showThinking: session.showThinking } : {}),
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

  function modesBlock(session: HostSession): unknown {
    // Advertised only when the session can actually switch: advertising modes that
    // `session/set_mode` then refuses (-32601) would be a broken promise in the response.
    if (session.setMode === undefined) return undefined;
    return {
      availableModes: MODE_IDS.map((id) => ({ id, name: MODE_NAMES[id] ?? id })),
      currentModeId: session.mode ?? "standard",
    };
  }

  function modelsBlock(session: HostSession): unknown {
    if (session.setModel === undefined) return undefined;
    // An explicitly empty list means "nothing selectable here" — advertise nothing rather than
    // an empty availableModels array with a stray currentModelId.
    if (session.availableModels !== undefined && session.availableModels.length === 0) return undefined;
    const available = session.availableModels ?? (session.model !== undefined ? [{ modelId: session.model }] : []);
    if (available.length === 0) return undefined;
    return {
      availableModels: available.map((m) => ({ modelId: m.modelId, ...(m.name !== undefined ? { name: m.name } : {}) })),
      currentModelId: session.model ?? available[0]?.modelId,
    };
  }

  function configOptionsOf(entry: Entry): ConfigOptionDef[] {
    const out: ConfigOptionDef[] = [];
    const { session } = entry;
    if (session.setMode !== undefined) {
      out.push({
        id: "mode",
        name: "Mode",
        type: "enum",
        currentValue: session.mode ?? "standard",
        options: MODE_IDS.map((id) => ({ value: id, name: MODE_NAMES[id] ?? id })),
      });
    }
    if (session.setModel !== undefined && session.availableModels !== undefined && session.availableModels.length > 0) {
      out.push({
        id: "model",
        name: "Model",
        type: "enum",
        currentValue: session.model ?? session.availableModels[0]!.modelId,
        options: session.availableModels.map((m) => ({ value: m.modelId, name: m.name ?? m.modelId })),
      });
    }
    out.push({
      id: "thinking",
      name: "Show thinking",
      type: "enum",
      currentValue: entry.translator.showThinkingOn ? "on" : "off",
      options: [
        { value: "off", name: "Off" },
        { value: "on", name: "On" },
      ],
    });
    return out;
  }

  /** The modes/models/configOptions fields of a session/new|load|resume response. */
  function sessionExtras(entry: Entry): Record<string, unknown> {
    const models = modelsBlock(entry.session);
    const modes = modesBlock(entry.session);
    return {
      ...(modes !== undefined ? { modes } : {}),
      ...(models !== undefined ? { models } : {}),
      configOptions: configOptionsOf(entry),
    };
  }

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

  async function newSession(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);
    const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
    const systemPrompt = optString(p, "systemPrompt");
    const slot: Slot = {};
    const session = await host.create(
      openParams(cwd, mcpServers, slot, {
        ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      }),
    );
    const entry = register(session, cwd, slot, additionalDirectories);
    await sendAvailableCommands(entry);
    return { sessionId: session.id, ...sessionExtras(entry) };
  }

  async function openStored(params: unknown, replay: boolean): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const cwd = absolutePath(reqString(p, "cwd"), "cwd");
    const mcpServers = parseMcpServers(p.mcpServers);
    const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
    const systemPrompt = optString(p, "systemPrompt");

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
        openParams(cwd, mcpServers, slot, {
          ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        }),
      );
      const entry = register(session, cwd, slot, additionalDirectories);
      if (replay) await sendReplay(entry, conversation);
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
      ...(page.hasMore ? { nextCursor: encodeCursor(offset + page.sessions.length) } : {}),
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

  async function applyMode(entry: Entry, modeId: string): Promise<void> {
    if (!(MODE_IDS as readonly string[]).includes(modeId)) {
      throw invalidParams(`Unknown mode "${modeId}". Available modes: ${MODE_IDS.join(", ")}.`);
    }
    if (!entry.session.setMode) {
      throw new RpcError(ErrorCode.MethodNotFound, "session/set_mode is not supported by this session.");
    }
    await entry.session.setMode(modeId);
    await conn.notify("session/update", {
      sessionId: entry.id,
      update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
    });
  }

  async function applyModel(entry: Entry, modelId: string): Promise<void> {
    const available = entry.session.availableModels;
    // An explicitly provided list (even empty) bounds what may be picked; only an ABSENT list
    // leaves the choice to the host.
    if (available !== undefined && !available.some((m) => m.modelId === modelId)) {
      throw invalidParams(
        `Unknown model "${modelId}". Available models: ${available.map((m) => m.modelId).join(", ")}.`,
      );
    }
    if (!entry.session.setModel) {
      throw new RpcError(ErrorCode.MethodNotFound, "session/set_model is not supported by this session.");
    }
    await entry.session.setModel(modelId);
    await conn.notify("session/update", {
      sessionId: entry.id,
      update: { sessionUpdate: "current_model_update", currentModelId: modelId },
    });
  }

  async function setMode(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    await applyMode(entry, reqString(p, "modeId"));
    return {};
  }

  async function setModel(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    await applyModel(entry, reqString(p, "modelId"));
    return {};
  }

  async function setConfigOption(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const entry = need(reqString(p, "sessionId"));
    const configId = reqString(p, "configId");
    const value = reqString(p, "value");
    switch (configId) {
      case "mode":
        await applyMode(entry, value);
        break;
      case "model":
        await applyModel(entry, value);
        break;
      case "thinking": {
        if (value !== "on" && value !== "off") {
          throw invalidParams(`The thinking option takes "on" or "off" (got "${value}").`);
        }
        const on = value === "on";
        // Host first: if applying the option throws, the translator (and thus configOptionsOf)
        // must not already claim the new state.
        await entry.session.setShowThinking?.(on);
        entry.translator.setShowThinking(on);
        break;
      }
      default:
        throw invalidParams(`Unknown config option "${configId}". Known options: mode, model, thinking.`);
    }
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

  async function emitTitleUpdate(entry: Entry, title: string): Promise<void> {
    entry.hasTitle = true;
    await entry.session.setTitle?.(title);
    await conn.notify("session/update", {
      sessionId: entry.id,
      update: { sessionUpdate: "session_info_update", title, updatedAt: new Date().toISOString() },
    });
  }

  async function setTitle(params: unknown): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    const rawTitle = reqString(p, "title");
    const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
    if (title === "") throw invalidParams("title must not be empty.");
    const entry = need(sessionId);
    await emitTitleUpdate(entry, title);
    return { title };
  }

  /** `session/prompt`. The agent's `prompt` is called before the first await, so a cancel that follows finds it running. */
  async function prompt(params: unknown, ctx: RequestContext): Promise<unknown> {
    const p = asParams(params);
    const sessionId = reqString(p, "sessionId");
    let parts = promptToParts(p.prompt, options.maxImageBytes !== undefined ? { maxImageBytes: options.maxImageBytes } : {});
    const entry = need(sessionId);
    if (entry.running) throw invalidRequest(`Session ${sessionId} is already running a prompt.`);

    const rawText = partsToText(parts).trim();
    const slash = /^\/([A-Za-z0-9][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/.exec(rawText);
    if (slash && entry.session.expandCommand) {
      const cmdRes = await entry.session.expandCommand(slash[1]!.toLowerCase(), (slash[2] ?? "").trim());
      if (cmdRes.handled) {
        if (cmdRes.prompt !== undefined) {
          parts = [{ type: "text", text: cmdRes.prompt }];
        } else {
          if (cmdRes.output) {
            await conn.notify("session/update", {
              sessionId: entry.id,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: cmdRes.output } },
            });
          }
          return { stopReason: "end_turn" };
        }
      }
    }

    entry.running = true;
    entry.cancelled = false;
    let release!: () => void;
    entry.settled = new Promise<void>((r) => (release = r));
    const onCancelRequest = (): void => cancel(entry);
    ctx.signal.addEventListener("abort", onCancelRequest, { once: true });
    try {
      let result: PromptResult;
      try {
        result =
          entry.session.agent.promptContent !== undefined
            ? await entry.session.agent.promptContent(parts)
            : await entry.session.agent.prompt(partsToText(parts));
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
      if (!entry.hasTitle && result.stopReason !== "cancelled" && rawText !== "") {
        const flat = rawText.replace(/\s+/g, " ").trim();
        const candidate = flat.length > 80 ? `${flat.slice(0, 77)}...` : flat;
        if (candidate !== "") await emitTitleUpdate(entry, candidate);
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
    authenticate: (p) => authenticate(p),
    "session/new": (p) => newSession(p),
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
