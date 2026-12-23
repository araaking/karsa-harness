// Session registry and lifecycle handlers for the ACP server.

import type { ConversationItem } from "../core";
import { errorMessage } from "../shared/errors";
import { isRecord } from "../shared/is-record";
import { clientFeatures, type ClientLink } from "./client-adapters";
import { cancel, type Entry, type Slot } from "./entry";
import { ErrorCode, invalidParams, invalidRequest, RpcError, sessionNotFound, type Connection, type RequestContext } from "./jsonrpc";
import { openParams } from "./open-params";
import { absolutePath, asParams, decodeCursor, encodeCursor, optAbsolutePaths, optString, parseMcpServers, reqString } from "./params";
import { conversationToUpdates, replayPlanEntries } from "./replay";
import { sessionExtras } from "./session-config";
import type { AcpServerOptions, HostSession } from "./types";
import { TurnTranslator } from "./updates";

export interface AcpServerState {
  host: AcpServerOptions["host"];
  link: ClientLink;
  readonly conn: Connection;
  pageSize: number;
  redact(text: string): string;
  diag(message: string): void;
  capabilities(): Record<string, unknown> | undefined;
  entries: Map<string, Entry>;
  opening: Set<string>;
  closers: Set<Promise<void>>;
  /** Close operations in flight per session id, so `session/delete` can await a close it did not start. */
  pendingClose: Map<string, Promise<void>>;
  /** `deleteStored` of a just-closed session, kept so a following delete can still remove its log. */
  closedDeleteStored: Map<string, () => Promise<void>>;
}

export function registerSession(
  state: AcpServerState,
  session: HostSession,
  cwd: string,
  slot: Slot,
  additionalDirectories?: string[],
): Entry {
  const clientCapabilities = state.capabilities();
  const features = clientFeatures(clientCapabilities);
  const translator = new TurnTranslator({
    tools: session.tools,
    cwd,
    contextWindow: session.contextWindow,
    usage: () => ({ lastCall: session.agent.lastCallUsage, cost: session.agent.cost }),
    send: (update) => state.conn.notify("session/update", { sessionId: session.id, update }),
    ...(session.showThinking !== undefined ? { showThinking: session.showThinking } : {}),
    clientAdvertisesCompaction: features.compaction,
    clientAdvertisesNotices: features.notices,
    // ACP: supplying `plan` (e.g. `{}`) or `true` in clientCapabilities enables plan_update/plan_removed;
    // `{ plan: false }` explicitly disables it.
    ...(clientCapabilities?.plan === true || isRecord(clientCapabilities?.plan) ? { clientAdvertisesPlan: true } : {}),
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
  state.entries.set(session.id, entry);
  return entry;
}

/** Sends the warnings collected while the session opened, and from now on each one as it comes. */
export function deliverWarnings(state: AcpServerState, entry: Entry, slot: Slot): void {
  const deliver = (message: string): void => {
    if (entry.closing) return; // the session is gone for the client
    void entry.translator.notice(state.redact(message)).catch((err) => state.diag(`sending a notice failed: ${errorMessage(err)}`));
  };
  for (const message of slot.warnings?.splice(0) ?? []) deliver(message);
  slot.warn = deliver;
}

export async function closeEntry(state: AcpServerState, entry: Entry): Promise<void> {
  entry.closing = true;
  cancel(entry);
  await entry.settled;
  entry.unsubscribe();
  try {
    await entry.session.close();
  } catch (err) {
    state.diag(`closing session ${entry.id} failed: ${errorMessage(err)}`);
  }
}

export function needSession(state: AcpServerState, id: string): Entry {
  const entry = state.entries.get(id);
  if (!entry || entry.closing) throw sessionNotFound(id);
  return entry;
}

async function sendAvailableCommands(state: AcpServerState, entry: Entry): Promise<void> {
  const cmds = entry.session.availableCommands;
  if (!cmds || cmds.length === 0) return;
  await state.conn.notify("session/update", {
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

async function sendReplay(state: AcpServerState, entry: Entry, items: readonly ConversationItem[]): Promise<void> {
  for (const update of conversationToUpdates(items, entry.session.tools, entry.cwd)) {
    await state.conn.notify("session/update", { sessionId: entry.id, update });
  }
  const plan = replayPlanEntries(items);
  if (plan !== undefined) await entry.translator.planUpdate(plan, "karsa-todo");
  await entry.translator.reportUsage();
}

export async function handleNewSession(state: AcpServerState, params: unknown, ctx: RequestContext): Promise<unknown> {
  const p = asParams(params);
  const cwd = absolutePath(reqString(p, "cwd"), "cwd");
  const mcpServers = parseMcpServers(p.mcpServers);
  const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
  const systemPrompt = optString(p, "systemPrompt");
  const slot: Slot = {};
  const session = await state.host.create(
    openParams(state.link, cwd, mcpServers, slot, {
      ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    }),
  );
  const entry = registerSession(state, session, cwd, slot, additionalDirectories);
  await sendAvailableCommands(state, entry);
  // A new session's id reaches the client with the response, so its notices follow it.
  ctx.afterResponse(() => deliverWarnings(state, entry, slot));
  return { sessionId: session.id, ...sessionExtras(entry) };
}

export async function handleOpenStored(state: AcpServerState, params: unknown, replay: boolean): Promise<unknown> {
  const p = asParams(params);
  const sessionId = reqString(p, "sessionId");
  const cwd = absolutePath(reqString(p, "cwd"), "cwd");
  const mcpServers = parseMcpServers(p.mcpServers);
  const additionalDirectories = optAbsolutePaths(p, "additionalDirectories");
  const systemPrompt = optString(p, "systemPrompt");

  // A close answers at once and finishes later: the log is not free until then.
  const closing = state.pendingClose.get(sessionId);
  if (closing !== undefined) await closing;

  const existing = state.entries.get(sessionId);
  if (existing && !existing.closing) {
    // Already open in this process: reuse it (it keeps its own MCP servers and folders).
    if (existing.cwd !== cwd) throw invalidParams(`Session ${sessionId} is open with a different cwd (${existing.cwd}).`);
    if (existing.running) throw invalidRequest(`Session ${sessionId} is busy with a prompt.`);
    if (replay) {
      const items = await state.host.readConversation(sessionId, cwd);
      await sendReplay(state, existing, items);
    }
    return sessionExtras(existing);
  }
  if (state.opening.has(sessionId)) throw invalidRequest(`Session ${sessionId} is already being opened.`);
  state.opening.add(sessionId);
  try {
    const slot: Slot = { id: sessionId };
    const { session, conversation } = await state.host.open(
      sessionId,
      openParams(state.link, cwd, mcpServers, slot, {
        ...(additionalDirectories !== undefined ? { additionalDirectories } : {}),
        ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      }),
    );
    const entry = registerSession(state, session, cwd, slot, additionalDirectories);
    if (replay) await sendReplay(state, entry, conversation);
    deliverWarnings(state, entry, slot);
    await sendAvailableCommands(state, entry);
    return sessionExtras(entry);
  } finally {
    state.opening.delete(sessionId);
  }
}

export async function handleListSessions(state: AcpServerState, params: unknown): Promise<unknown> {
  const p = asParams(params);
  const cwdParam = optString(p, "cwd");
  const cwd = cwdParam === undefined ? undefined : absolutePath(cwdParam, "cwd");
  const cursor = optString(p, "cursor");
  const offset = cursor === undefined ? 0 : decodeCursor(cursor);
  const page = await state.host.list({ ...(cwd !== undefined ? { cwd } : {}), offset, limit: state.pageSize });
  return {
    sessions: page.sessions,
    ...(page.hasMore ? { nextCursor: encodeCursor(offset + state.pageSize) } : {}),
  };
}

export async function handleCloseSession(state: AcpServerState, params: unknown): Promise<unknown> {
  const p = asParams(params);
  const id = reqString(p, "sessionId");
  const entry = state.entries.get(id);
  if (!entry) return {}; // closing is idempotent
  state.entries.delete(id);
  if (state.host.delete === undefined && entry.session.deleteStored !== undefined) {
    state.closedDeleteStored.set(id, () => entry.session.deleteStored!());
  }
  // The answer does not wait: the review and the cleanup run in the background.
  const done = closeEntry(state, entry);
  state.closers.add(done);
  state.pendingClose.set(id, done);
  void done.finally(() => {
    state.closers.delete(done);
    if (state.pendingClose.get(id) === done) state.pendingClose.delete(id);
  });
  return {};
}

/** `session/delete`: close the session if open, then remove its stored log. */
export async function handleDeleteSession(state: AcpServerState, params: unknown): Promise<unknown> {
  const p = asParams(params);
  const id = reqString(p, "sessionId");
  const entry = state.entries.get(id);
  const finishing = state.pendingClose.get(id);
  if (state.host.delete === undefined && entry?.session.deleteStored === undefined && finishing === undefined) {
    throw new RpcError(ErrorCode.MethodNotFound, "session/delete is not supported by this agent.");
  }
  // Claim the id for the whole operation: a concurrent load must not resurrect the session
  // from the log this delete is about to remove (and the log must not be removed from under a
  // session that a load just registered).
  state.opening.add(id);
  try {
    // A close started earlier (session/close answers without waiting) must FINISH first:
    // the log goes away only after the exit review and the session's own cleanup are done.
    if (finishing !== undefined) await finishing;
    else if (entry) {
      state.entries.delete(id);
      const done = closeEntry(state, entry);
      state.pendingClose.set(id, done);
      try {
        await done;
      } finally {
        if (state.pendingClose.get(id) === done) state.pendingClose.delete(id);
      }
    }
    if (state.host.delete !== undefined) await state.host.delete(id);
    else if (entry?.session.deleteStored !== undefined) await entry.session.deleteStored();
    else if (state.closedDeleteStored.has(id)) await state.closedDeleteStored.get(id)!();
    else throw sessionNotFound(id);
    state.closedDeleteStored.delete(id);
  } finally {
    state.opening.delete(id);
  }
  return {};
}
