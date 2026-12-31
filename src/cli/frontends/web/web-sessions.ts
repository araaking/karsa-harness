// The live sessions of the web UI: opening (one at a time per stored session), the cap on how many
// run at once, closing the ones nobody uses or the config has moved past, and closing all of them with
// the server.

import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { modeNames, sessionLogPath, type EngineKind, type PermissionMode, type SessionModeName } from "../../../config";
import type { Agent, AgentEvent, AskPermission, AskUser, AskUserAnswer, PermissionOutcome } from "../../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import type { LoadedConfig } from "../../session/session";
import { createSessionHost, type SessionHost } from "../../session/session-host";
import { sessionDefaults } from "../../session/session-modes";
import { findSessionForChat, loadSessionForChat, looksLikePath, readStoredSession } from "../../store/session-store";
import type { Timers } from "../../timers";
import type { McpServerPool } from "../../../mcp";
import { createSseHub, type SseHub } from "./web-hub";
import { paced } from "./web-pacing";
import { createQuestions, type Questions } from "./web-questions";

/** A session with no browser and no running prompt is closed after this long. */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
export const MAX_LIVE_SESSIONS = 8;

/** What a session is made from. A reload of the config replaces it. */
export interface SessionSource {
  deps: CliDeps;
  loaded: LoadedConfig;
}

/** `waiting`: a question is open. `working`: a prompt or command is running. */
export type SessionState = "idle" | "working" | "waiting";

/** What the server-level stream says about one live session (event `session`). */
export interface SessionReport {
  sessionId: string;
  cwd: string;
  state: SessionState;
}

export interface WebSession {
  id: string;
  cwd: string;
  host: SessionHost;
  /** What the session was made from. */
  source: SessionSource;
  hub: SseHub;
  questions: Questions;
  /** A model prompt is running: further text steers it. */
  busy: boolean;
  /** Requests that are working on the session (prompts and commands), and a turn no request waits for. */
  active: number;
  /** Set while such a turn runs: sends its `turn_result` to the session's stream, the first time only. */
  endTurn?: () => void;
  lastUsed: number;
  stopIdleTimer?: () => void;
  /** The state last sent to the server-level stream. */
  reported?: SessionState;
  /** Notices said while the session opened, when nobody could listen: for its first subscriber. */
  unread: string[];
}

/** The switches of a session that restrict the model or were chosen for it. Its log restores none of them. */
interface Settings {
  mode: SessionModeName;
  permissionMode: PermissionMode;
  planMode: boolean;
  /** Only a chosen one, for the model it was chosen on: a configured one is the config's to change. */
  effort: Agent["effort"];
  model: string;
  /** The session wrote into `.git`, so git is asked about: a new gate would not know. */
  repoConfigTouched: boolean;
}

/** What is kept of a session closed because the config changed, for when it is opened again. */
interface Retired {
  cwd: string;
  /** A session never prompted has not written it, and so cannot be resumed from it. */
  log: string;
  /** Karsa's own engine only: an external one decides itself what may run. */
  settings?: Settings;
}

function retiredOf({ cwd, host: { session } }: WebSession): Retired {
  const log = sessionLogPath(session.dir);
  const { native, mode, permissionMode, planMode } = session;
  if (native === undefined) return { cwd, log };
  const repoConfigTouched = session.repoConfigTouched === true;
  const { chosenEffort: effort, model } = native;
  return { cwd, log, settings: { mode, permissionMode, planMode, effort, model, repoConfigTouched } };
}

export interface SessionRegistryOptions {
  /** Read at every open: a reload replaces it, and sessions made from an older one are closed. */
  source(): SessionSource;
  timers: Timers;
  askTimeoutMs: number;
  idleTimeoutMs: number;
  maxSessions: number;
  warn(message: string): void;
  /** `--engine`, for new sessions (a resumed one keeps its own). */
  engine?: EngineKind;
  /** Why this server is shared (a non-loopback address). */
  shared?: string;
  /** The MCP servers its sessions use together. */
  mcpPool: McpServerPool;
  /** `--full-diffs`: questions carry the whole change, up to {@link FULL_DETAIL_CHARS}. */
  fullDiffs?: boolean;
  /** The server-level stream: each live session's state, and its removal, go there. */
  events: SseHub;
}

export interface SessionRegistry {
  open(body: { cwd?: unknown; resumeId?: unknown; mode?: unknown }): Promise<WebSession>;
  get(id: string): WebSession | undefined;
  /** As {@link get}, but a session closed because the config changed is started again, under its id. */
  revive(id: string): Promise<WebSession | undefined>;
  /** Whether the session still runs on a config that was replaced: it takes no new turn. */
  stale(ws: WebSession): boolean;
  /** Call after the source is replaced: idle sessions close now, the others once they are idle. */
  sourceChanged(): void;
  /** Call after anything that changes whether the session is idle. */
  sync(ws: WebSession): void;
  /** The state of a live session, without counting as a use of it; `undefined` when it is not live. */
  state(id: string): SessionState | undefined;
  /** Every live session, for a new subscriber of the server-level stream. */
  reports(): SessionReport[];
  /** A server-level subscriber came or went: a waiting question needs its deny timer, or no longer does. */
  watchersChanged(): void;
  close(ws: WebSession): Promise<void>;
  /** Closes for good a session a config change closed; false when there is none under `id`. */
  forget(id: string): Promise<boolean>;
  closeAll(): Promise<void>;
}

/**
 * The most one question's text holds with `--full-diffs`. As UTF-8 JSON that is under the 4 MB a slow
 * subscriber may have waiting (`MAX_BACKLOG_BYTES`), so one question never gets its reader dropped.
 */
const FULL_DETAIL_CHARS = 1_200_000;

/**
 * The `detail` of a question. Cut short (only with `--full-diffs`), its start is between two lines
 * that say how much is missing, and `detailCut` says so to a client that words it itself.
 */
function detailOf(text: string, full: boolean): { detail: string; detailCut?: true } {
  if (!full || text.length <= FULL_DETAIL_CHARS) return { detail: text };
  // Never split a surrogate pair.
  const code = text.charCodeAt(FULL_DETAIL_CHARS - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? FULL_DETAIL_CHARS - 1 : FULL_DETAIL_CHARS;
  const said = `… ${text.length - end} more characters not shown`;
  return { detail: `${said} at the end: the change is too large to send\n${text.slice(0, end)}\n${said}: the change is too large to send`, detailCut: true };
}

function parseMode(value: unknown, modes: LoadedConfig["config"]["modes"]): SessionModeName | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const names = modeNames(modes);
  if (names.includes(value)) return value;
  throw new CliError(`mode must be one of: ${names.join(", ")} (got "${value}").`, 400);
}

/** A folder that is there and may not be read. The app tells the user how to allow it, so it has a code. */
export class FolderForbiddenError extends CliError {
  readonly code = "folder_forbidden";
  constructor(cwd: string) {
    super(`Karsa is not allowed to read this folder: ${cwd}`, 403);
    this.name = "FolderForbiddenError";
  }
}

/** macOS answers EPERM for a folder permission the user denied, file modes answer EACCES. */
function refuseForbidden(error: NodeJS.ErrnoException, cwd: string): void {
  if (error.code === "EPERM" || error.code === "EACCES") throw new FolderForbiddenError(cwd);
}

async function requireFolder(cwd: string): Promise<void> {
  const isDir = await stat(cwd).then(
    (s) => s.isDirectory(),
    (e: NodeJS.ErrnoException) => {
      refuseForbidden(e, cwd);
      return false;
    },
  );
  if (!isDir) throw new CliError(`cwd is not an existing folder: ${cwd}`, 400);
  // macOS still lets a denied folder be looked at, only not listed: so list it.
  await readdir(cwd).catch((e: NodeJS.ErrnoException) => refuseForbidden(e, cwd));
}

function stateOf(ws: WebSession): SessionState {
  if (ws.questions.open().length > 0) return "waiting";
  return ws.busy || ws.active > 0 ? "working" : "idle";
}

const reportOf = (ws: WebSession): SessionReport => ({ sessionId: ws.id, cwd: ws.cwd, state: stateOf(ws) });

export function createSessionRegistry(opts: SessionRegistryOptions): SessionRegistry {
  const { timers, warn, events } = opts;
  const live = new Map<string, WebSession>();
  const starting = new Set<Promise<WebSession>>();
  const resuming = new Map<string, Promise<WebSession>>();
  const closing = new Map<string, Promise<void>>();
  /** Sessions closed because the config changed, until they are opened again. */
  const retired = new Map<string, Retired>();
  const shutdown = new AbortController();
  let uses = 0;

  /** Sends a live session's state to the server-level stream when it changed. */
  function publish(ws: WebSession): void {
    if (live.get(ws.id) !== ws) return;
    const report = reportOf(ws);
    if (report.state === ws.reported) return;
    ws.reported = report.state;
    events.send("session", report);
  }

  const stale = (ws: WebSession): boolean => ws.source !== opts.source();

  function sync(ws: WebSession): void {
    if (live.get(ws.id) === ws && stale(ws) && stateOf(ws) === "idle") return void retire(ws);
    ws.questions.sync();
    const idle = live.get(ws.id) === ws && ws.active === 0 && ws.hub.size === 0;
    if (!idle) {
      ws.stopIdleTimer?.();
      delete ws.stopIdleTimer;
    } else if (ws.stopIdleTimer === undefined && opts.idleTimeoutMs > 0) {
      ws.stopIdleTimer = timers.after(opts.idleTimeoutMs, () => void retire(ws));
    }
    publish(ws);
  }

  function retire(ws: WebSession, skipReview = false): Promise<void> {
    if (live.get(ws.id) !== ws) return closing.get(ws.id) ?? Promise.resolve();
    live.delete(ws.id);
    // However a stale one is closed, what it was allowed to do has to outlive it.
    if (stale(ws)) {
      retired.set(ws.id, retiredOf(ws));
      // No exit review: it would send the conversation with the old key to the old provider.
      skipReview = true;
    }
    ws.stopIdleTimer?.();
    events.send("removed", { sessionId: ws.id });
    // Stop a running prompt first: cancelling the questions alone would let its tools keep running.
    ws.host.session.agent.abort();
    // While the stream still has its subscribers: the turn itself ends after they are gone.
    ws.endTurn?.();
    ws.hub.send("closed", {});
    ws.hub.closeAll();
    ws.questions.cancelAll();
    const done = ws.host
      .close({ skipReview, skip: shutdown.signal })
      .catch((e) => warn(`closing session ${ws.id} failed: ${errorMessage(e)}`))
      .finally(() => closing.delete(ws.id));
    closing.set(ws.id, done);
    return done;
  }

  /** Makes room for one more session, closing the least recently used idle one if needed. */
  function reserveSlot(): void {
    if (live.size + starting.size < opts.maxSessions) return;
    const idle = [...live.values()]
      .filter((s) => s.active === 0)
      .sort((a, b) => Number(a.hub.size > 0) - Number(b.hub.size > 0) || a.lastUsed - b.lastUsed);
    if (idle[0] === undefined) {
      throw new CliError(`too many sessions are busy (limit ${opts.maxSessions}). Try again when one finishes.`, 429);
    }
    void retire(idle[0]);
  }

  /**
   * `load` reads the stored session to continue; without one the session is new, as `id` when given.
   * A config that changes while the session starts makes it start again.
   */
  async function start(
    source: SessionSource,
    cwd: string,
    mode: SessionModeName | undefined,
    load: (() => ReturnType<typeof loadSessionForChat>) | undefined,
    id?: string,
  ): Promise<WebSession> {
    const { deps, loaded } = source;
    const resume = await load?.();
    // Looked up by id, so that it applies however the session was asked for.
    const kept = retired.get(id ?? resume?.replay.header.id ?? "")?.settings;
    const wanted = mode ?? kept?.mode;
    // A mode the config no longer has opens as the most careful one, never as the default.
    const gone = wanted !== undefined && !modeNames(loaded.config.modes).includes(wanted) ? wanted : undefined;
    // A kept default is left unnamed, as it was when nothing was chosen: `[limits] parallel_tools` then applies.
    const keptMode = kept?.mode === sessionDefaults(loaded.config).mode ? undefined : kept?.mode;
    const sessionMode = gone !== undefined ? "minimal" : (mode ?? keptMode);
    let ws: WebSession | undefined;
    const hub = paced(
      createSseHub(() => {
        if (ws) sync(ws);
      }, { timers }),
      timers,
    );
    const questions = createQuestions({
      timeoutMs: opts.askTimeoutMs,
      timers,
      // A watcher of the server-level stream sees that this session waits, and can open it.
      connected: () => hub.size > 0 || events.size > 0,
      send: (event, data) => {
        hub.send(event, data);
        // A question and its answer both pass here, after the list of open ones changed.
        if (ws) publish(ws);
      },
      warn,
    });
    const ask: AskPermission = (req, signal) =>
      questions.ask<PermissionOutcome>(
        "permission",
        {
          ...req,
          summary: stripTerminalControls(req.summary),
          ...(req.detail !== undefined ? detailOf(stripTerminalControlsMultiline(req.detail), opts.fullDiffs === true) : {}),
        },
        signal,
        { outcome: "cancelled" },
      );
    const askUser: AskUser = (req, signal) =>
      questions.ask<AskUserAnswer>(
        "ask_user",
        {
          id: `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          question: stripTerminalControlsMultiline(req.question),
          ...(req.options !== undefined
            ? { options: req.options.map((o) => ({ id: o.id, label: stripTerminalControls(o.label) })) }
            : {}),
          ...(req.allowFreeText !== undefined ? { allowFreeText: req.allowFreeText } : {}),
        },
        signal,
        { kind: "cancelled" },
      );
    const showThinking = loaded.config.ui?.showThinking === true;
    const host = await createSessionHost({
      deps: id === undefined ? deps : { ...deps, newSessionId: () => id },
      loaded,
      session: {
        surface: "web",
        mode: "interactive",
        allow: [],
        allowAll: false,
        ...(sessionMode !== undefined ? { sessionMode } : {}),
        ...(kept?.repoConfigTouched ? { repoConfigTouched: true } : {}),
        ...(resume !== undefined ? { resume } : opts.engine !== undefined ? { engine: opts.engine } : {}),
        ...(opts.shared !== undefined ? { shared: opts.shared } : {}),
        mcpPool: opts.mcpPool,
        ...(opts.fullDiffs ? { fullDiffPreview: true } : {}),
        cwd,
      },
      transport: {
        ask,
        askUser,
        notice: (line) => hub.send("notice", line),
        warn,
        emit: (event: AgentEvent) => {
          if (event.type !== "message_update") {
            hub.send("agent", event);
            return;
          }
          // Thinking deltas are private by default: never stream them unless opted in.
          const thinking = event.delta.type === "thinking_delta" || event.delta.type === "thinking_end";
          if (showThinking || !thinking) hub.sendDelta(event.delta);
        },
      },
      features: { checkpoints: false, review: true, steering: true },
    });
    if (source !== opts.source() && !shutdown.signal.aborted) {
      await host.close({ skipReview: true });
      return start(opts.source(), cwd, mode, load, id);
    }
    const { session } = host;
    const { native } = session;
    if (kept !== undefined && native === undefined) {
      await host.close({ skipReview: true });
      throw new CliError(`This session's restrictions cannot be kept with ${session.engine.label}: start a new session.`, 409);
    }
    // Before the session is live: nothing may run on it with less than it had.
    if (kept !== undefined) {
      session.setPermissionMode(kept.permissionMode);
      session.setPlanMode(kept.planMode);
      if (kept.effort !== undefined && native?.model === kept.model) native.setEffort(kept.effort);
    }
    const unread: string[] = [];
    if (gone !== undefined && native !== undefined) {
      session.setPermissionMode("strict");
      unread.push(`The mode "${gone}" is not in the config any more: this session is open read-only (mode minimal, permission mode strict).`);
      unread.forEach(warn);
    }
    ws = { id: session.sessionId, cwd, host, source, hub, questions, busy: false, active: 0, lastUsed: ++uses, unread };
    live.set(ws.id, ws);
    retired.delete(ws.id);
    sync(ws);
    if (shutdown.signal.aborted) {
      await retire(ws, true);
      throw new CliError("the server is shutting down", 503);
    }
    return ws;
  }

  /** Registers a session that is being started, so it counts against the cap and close waits for it. */
  function track(promise: Promise<WebSession>): Promise<WebSession> {
    starting.add(promise);
    const done = () => starting.delete(promise);
    void promise.then(done, done);
    return promise;
  }

  /** One at a time per stored session: a second request for it gets the same one. */
  function openStored(id: string, run: () => Promise<WebSession>): Promise<WebSession> {
    reserveSlot();
    const opening = track(run());
    resuming.set(id, opening);
    const done = () => resuming.delete(id);
    void opening.then(done, done);
    return opening;
  }

  async function resumeSession(source: SessionSource, ref: string, mode: SessionModeName | undefined): Promise<WebSession> {
    const { deps, loaded } = source;
    const running = live.get(ref) ?? resuming.get(ref);
    if (running !== undefined) return running;
    const load = () => loadSessionForChat(loaded.home, deps.cwd, ref);
    const was = retired.get(ref);
    if (was !== undefined) {
      return openStored(ref, async () => {
        await closing.get(ref);
        await requireFolder(was.cwd);
        return existsSync(was.log) ? start(source, was.cwd, mode, load) : start(source, was.cwd, mode, undefined, ref);
      });
    }
    const stored = await findSessionForChat(loaded.home, deps.cwd, ref, (m) => void deps.stderr.write(`${m}\n`));
    const { id } = stored.header;
    const found = live.get(id) ?? resuming.get(id);
    if (found !== undefined) return found;
    return openStored(id, async () => {
      await closing.get(id);
      const cwd = stored.header.cwd || deps.cwd;
      await requireFolder(cwd);
      // The whole log is read once, by `start`: after a session that was closing has written the last of it.
      return start(source, cwd, mode, () => readStoredSession(stored.dir, stored.logPath));
    });
  }

  function get(id: string): WebSession | undefined {
    const ws = live.get(id);
    if (ws === undefined) return undefined;
    ws.lastUsed = ++uses;
    // A request restarts the idle clock.
    ws.stopIdleTimer?.();
    delete ws.stopIdleTimer;
    sync(ws);
    // `sync` closes one that the config has moved past.
    return live.get(id) === ws ? ws : undefined;
  }

  function close(ws: WebSession): Promise<void> {
    const done = retire(ws);
    // Closed by request: nothing of it is waiting to be reopened.
    retired.delete(ws.id);
    return done;
  }

  return {
    async open(body) {
      if (shutdown.signal.aborted) throw new CliError("the server is shutting down", 503);
      // One source for the whole open: the mode is checked against the config the session gets.
      const source = opts.source();
      const { deps, loaded } = source;
      const mode = parseMode(body.mode, loaded.config.modes);
      if (typeof body.resumeId === "string" && body.resumeId !== "") {
        // Ids only: a browser must not be able to point the server at an arbitrary file or folder.
        if (looksLikePath(body.resumeId)) throw new CliError("resumeId must be a session id (or \"last\"), not a path.", 400);
        return resumeSession(source, body.resumeId, mode);
      }
      const cwd = typeof body.cwd === "string" && body.cwd !== "" ? body.cwd : deps.cwd;
      if (cwd !== deps.cwd) await requireFolder(cwd);
      reserveSlot();
      return track(start(source, cwd, mode, undefined));
    },
    get,
    async revive(id) {
      const ws = get(id);
      if (ws !== undefined || !retired.has(id) || shutdown.signal.aborted) return ws;
      return resumeSession(opts.source(), id, undefined);
    },
    stale,
    sourceChanged() {
      for (const ws of [...live.values()]) sync(ws);
    },
    sync,
    state(id) {
      const ws = live.get(id);
      return ws && stateOf(ws);
    },
    reports: () => [...live.values()].map(reportOf),
    watchersChanged() {
      for (const ws of live.values()) ws.questions.sync();
    },
    close,
    async forget(id) {
      if (!retired.has(id)) return false;
      // Being opened again: closed once it is, so that it never opens without what it was restricted to.
      const ws = await resuming.get(id)?.catch(() => undefined);
      if (ws !== undefined) await close(ws);
      await closing.get(id);
      retired.delete(id);
      return true;
    },
    async closeAll() {
      // Shutdown skips exit reviews (Ctrl+C semantics) and closes in parallel.
      shutdown.abort();
      await Promise.allSettled([...starting]);
      await Promise.all([...live.values()].map((ws) => retire(ws, true)));
      await Promise.all([...closing.values()]);
    },
  };
}
