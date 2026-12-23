// The live sessions of the web UI: opening (one at a time per stored session), the cap on how many
// run at once, closing the ones nobody uses, and closing all of them with the server.

import { stat } from "node:fs/promises";
import { modeNames, type EngineKind, type SessionModeName } from "../../../config";
import type { AgentEvent, AskPermission, AskUser, AskUserAnswer, PermissionOutcome } from "../../../core";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../../shared/terminal-text";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import type { LoadedConfig } from "../../session/session";
import { createSessionHost, type SessionHost } from "../../session/session-host";
import { loadSessionForChat, looksLikePath } from "../../store/session-store";
import type { Timers } from "../../timers";
import { createSseHub, type SseHub } from "./web-hub";
import { createQuestions, type Questions } from "./web-questions";

/** A session with no browser and no running prompt is closed after this long. */
export const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
export const MAX_LIVE_SESSIONS = 8;

export interface WebSession {
  id: string;
  host: SessionHost;
  hub: SseHub;
  questions: Questions;
  /** A model prompt is running: further text steers it. */
  busy: boolean;
  /** Requests that are working on the session (prompts and commands). */
  active: number;
  lastUsed: number;
  stopIdleTimer?: () => void;
}

export interface SessionRegistryOptions {
  deps: CliDeps;
  loaded: LoadedConfig;
  timers: Timers;
  askTimeoutMs: number;
  idleTimeoutMs: number;
  maxSessions: number;
  warn(message: string): void;
  /** `--engine`, for new sessions (a resumed one keeps its own). */
  engine?: EngineKind;
  /** Why this server is shared (a non-loopback address). */
  shared?: string;
}

export interface SessionRegistry {
  open(body: { cwd?: unknown; resumeId?: unknown; mode?: unknown }): Promise<WebSession>;
  get(id: string): WebSession | undefined;
  /** Call after anything that changes whether the session is idle. */
  sync(ws: WebSession): void;
  close(ws: WebSession): Promise<void>;
  closeAll(): Promise<void>;
}

function parseMode(value: unknown, modes: LoadedConfig["config"]["modes"]): SessionModeName | undefined {
  if (typeof value !== "string" || value === "") return undefined;
  const names = modeNames(modes);
  if (names.includes(value)) return value;
  throw new CliError(`mode must be one of: ${names.join(", ")} (got "${value}").`, 400);
}

async function requireFolder(cwd: string): Promise<void> {
  const isDir = await stat(cwd).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!isDir) throw new CliError(`cwd is not an existing folder: ${cwd}`, 400);
}

export function createSessionRegistry(opts: SessionRegistryOptions): SessionRegistry {
  const { deps, loaded, timers, warn } = opts;
  const live = new Map<string, WebSession>();
  const starting = new Set<Promise<WebSession>>();
  const resuming = new Map<string, Promise<WebSession>>();
  const closing = new Map<string, Promise<void>>();
  const shutdown = new AbortController();
  let uses = 0;

  function sync(ws: WebSession): void {
    ws.questions.sync();
    const idle = live.get(ws.id) === ws && ws.active === 0 && ws.hub.size === 0;
    if (!idle) {
      ws.stopIdleTimer?.();
      delete ws.stopIdleTimer;
    } else if (ws.stopIdleTimer === undefined && opts.idleTimeoutMs > 0) {
      ws.stopIdleTimer = timers.after(opts.idleTimeoutMs, () => void retire(ws));
    }
  }

  function retire(ws: WebSession, skipReview = false): Promise<void> {
    if (live.get(ws.id) !== ws) return closing.get(ws.id) ?? Promise.resolve();
    live.delete(ws.id);
    ws.stopIdleTimer?.();
    // Stop a running prompt first: cancelling the questions alone would let its tools keep running.
    ws.host.session.agent.abort();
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

  async function start(
    cwd: string,
    mode: SessionModeName | undefined,
    resume: Awaited<ReturnType<typeof loadSessionForChat>> | undefined,
  ): Promise<WebSession> {
    let ws: WebSession | undefined;
    const hub = createSseHub(() => {
      if (ws) sync(ws);
    });
    const questions = createQuestions({
      timeoutMs: opts.askTimeoutMs,
      timers,
      connected: () => hub.size > 0,
      send: (event, data) => hub.send(event, data),
      warn,
    });
    const ask: AskPermission = (req, signal) =>
      questions.ask<PermissionOutcome>(
        "permission",
        {
          ...req,
          summary: stripTerminalControls(req.summary),
          ...(req.detail !== undefined ? { detail: stripTerminalControlsMultiline(req.detail) } : {}),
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
      deps,
      loaded,
      session: {
        surface: "web",
        mode: "interactive",
        allow: [],
        allowAll: false,
        ...(mode !== undefined ? { sessionMode: mode } : {}),
        ...(resume !== undefined ? { resume } : opts.engine !== undefined ? { engine: opts.engine } : {}),
        ...(opts.shared !== undefined ? { shared: opts.shared } : {}),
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
    ws = { id: host.session.sessionId, host, hub, questions, busy: false, active: 0, lastUsed: ++uses };
    live.set(ws.id, ws);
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

  async function resumeSession(ref: string, mode: SessionModeName | undefined): Promise<WebSession> {
    const running = live.get(ref) ?? resuming.get(ref);
    if (running !== undefined) return running;
    const peek = await loadSessionForChat(loaded.home, deps.cwd, ref, (m) => void deps.stderr.write(`${m}\n`));
    const id = peek.replay.header.id;
    const found = live.get(id) ?? resuming.get(id);
    if (found !== undefined) return found;
    reserveSlot();
    const opening = track(
      (async () => {
        await closing.get(id);
        // Read again: a session that was closing wrote to its log after the first read.
        const resume = await loadSessionForChat(loaded.home, deps.cwd, ref);
        const cwd = resume.replay.header.cwd || deps.cwd;
        await requireFolder(cwd);
        return start(cwd, mode, resume);
      })(),
    );
    resuming.set(id, opening);
    const done = () => resuming.delete(id);
    void opening.then(done, done);
    return opening;
  }

  return {
    async open(body) {
      if (shutdown.signal.aborted) throw new CliError("the server is shutting down", 503);
      const mode = parseMode(body.mode, loaded.config.modes);
      if (typeof body.resumeId === "string" && body.resumeId !== "") {
        // Ids only: a browser must not be able to point the server at an arbitrary file or folder.
        if (looksLikePath(body.resumeId)) throw new CliError("resumeId must be a session id (or \"last\"), not a path.", 400);
        return resumeSession(body.resumeId, mode);
      }
      const cwd = typeof body.cwd === "string" && body.cwd !== "" ? body.cwd : deps.cwd;
      if (cwd !== deps.cwd) await requireFolder(cwd);
      reserveSlot();
      return track(start(cwd, mode, undefined));
    },
    get(id) {
      const ws = live.get(id);
      if (ws === undefined) return undefined;
      ws.lastUsed = ++uses;
      // A request restarts the idle clock.
      ws.stopIdleTimer?.();
      delete ws.stopIdleTimer;
      sync(ws);
      return ws;
    },
    sync,
    close: (ws) => retire(ws),
    async closeAll() {
      // Shutdown skips exit reviews (Ctrl+C semantics) and closes in parallel.
      shutdown.abort();
      await Promise.allSettled([...starting]);
      await Promise.all([...live.values()].map((ws) => retire(ws, true)));
      await Promise.all([...closing.values()]);
    },
  };
}
