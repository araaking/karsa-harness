// The HTTP routes of the web UI: the page and the small JSON + event-stream API.

import type { IncomingMessage, ServerResponse } from "node:http";
import pkg from "../../../../package.json";
import { EFFORTS, modeNames, PERMISSION_MODES } from "../../../config";
import type { AskUserAnswer, AskUserOption, PromptResult, StopReason } from "../../../core";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import { explainStop } from "../../ui/render";
import { listStoredSessions } from "../../store/session-list";
import { offerable } from "../../session/model-catalog";
import { sessionDefaults } from "../../session/session-modes";
import type { Timers } from "../../timers";
import { authorized, contentTypeAllowed, json, newToken, pageCsp, readJson, setSecurityHeaders, targetAllowed } from "./web-guard";
import { DEFAULT_HISTORY_ITEMS, readSessionHistory } from "./web-history";
import type { SseHub } from "./web-hub";
import { renderPage } from "./web-page";
import type { SessionRegistry, WebSession } from "./web-sessions";
import { setupRoute } from "./web-setup";
import type { WebState } from "./web-state";

const PING_MS = 15_000;
const EFFORT_CHOICES = [...EFFORTS, "off"] as const;

export interface RouteContext {
  state: WebState;
  /** `--allow-setup`. */
  allowSetup: boolean;
  timers: Timers;
  token: string;
  bindHost: string;
  deps: CliDeps;
  warn(message: string): void;
}

/** How a model turn ended: the answer to a request that waits for it, or the `turn_result` event. */
function turnResult(ws: WebSession, result: PromptResult): { stopReason: StopReason; explanation?: string } {
  const { maxCostUsd } = ws.source.loaded.config.limits;
  const { maxTurns } = ws.host.session.agent;
  const explanation = explainStop(result.stopReason, {
    ...(result.detail !== undefined ? { detail: result.detail } : {}),
    ...(result.error !== undefined ? { error: result.error } : {}),
    maxTurns,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
  });
  return { stopReason: result.stopReason, ...(explanation ? { explanation } : {}) };
}

/**
 * Starts a turn that no request waits for (`wait: false`). The session stays working until it ends, and
 * its stream gets exactly one `turn_result`: from the turn, or from the closing of the session if that
 * comes first. A prompt that throws ends it too.
 */
function startTurn(ctx: RouteContext, sessions: SessionRegistry, ws: WebSession, line: string): void {
  const { agent } = ws.host.session;
  // What the agent said the end was: the session can be closed while a finished turn is still being kept.
  let ended: PromptResult = { stopReason: "cancelled" };
  const off = agent.subscribe((event) => {
    if (event.type !== "agent_end") return;
    ended = event;
    off();
  });
  const tell = (result: PromptResult) => {
    delete ws.endTurn;
    off();
    ws.hub.send("turn_result", turnResult(ws, result));
  };
  ws.endTurn = () => tell(ended);
  // Called at once, so a cancel that follows the 202 finds the turn running; a throw becomes a rejection.
  void (async () => agent.prompt(line))()
    .catch((e: unknown): PromptResult => {
      ctx.warn(errorMessage(e));
      return { stopReason: "error", error: errorMessage(e) };
    })
    .then((result) => {
      if (ws.endTurn !== undefined) tell(result);
    })
    .finally(() => {
      ws.busy = false;
      ws.active--;
      sessions.sync(ws);
    })
    // Nobody awaits this chain: a throw left in it would end the engine.
    .catch((e: unknown) => ctx.warn(errorMessage(e)));
}

/** A session that still finishes its turn on the replaced config takes nothing more. */
function refuseStale(res: ServerResponse): void {
  json(res, 409, {
    error: "the settings changed: this session closes when its current turn ends; send that again then",
    code: "config_changed",
  });
}

async function prompt(
  ctx: RouteContext,
  sessions: SessionRegistry,
  found: WebSession,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const body = await readJson(req);
  const text = typeof body.text === "string" ? body.text : "";
  if (text.trim() === "") return json(res, 400, { error: "text is required" });
  // The config may have changed while the body came in.
  const ws = await sessions.revive(found.id);
  if (ws === undefined) return json(res, 404, { error: `no such web session: ${found.id}` });
  await deliver(ctx, sessions, ws, text, body.wait !== false, res);
}

/** Runs a typed line in the session, which was just looked up. */
async function deliver(
  ctx: RouteContext,
  sessions: SessionRegistry,
  ws: WebSession,
  text: string,
  wait: boolean,
  res: ServerResponse,
): Promise<void> {
  if (sessions.stale(ws)) return refuseStale(res);
  const steer = (line: string) => {
    // Steered text is sent with the turn's next model call.
    if (sessions.stale(ws)) return refuseStale(res);
    ws.host.steer(line);
    json(res, 202, { mode: "steer" });
  };
  // While a turn runs a slash line is still a command: only plain text steers it.
  const midTurn = async () => {
    const next = await ws.host.dispatchMidTurn(text);
    if (next.kind === "unknown") return steer(text);
    if (next.kind === "prompt") return steer(next.text);
    json(res, 200, { handled: true, output: next.output });
  };
  if (ws.busy) return midTurn();
  // A command (`/compact`) can hold the agent without a turn that steering could join.
  if (ws.host.session.agent.running) return json(res, 409, { error: "the session is busy with a command; try again when it is done" });
  ws.active++;
  sessions.sync(ws);
  let handedOver = false;
  let moved = false;
  try {
    const next = await ws.host.dispatchLine(text);
    if (next.kind === "output" || next.kind === "exit") return json(res, 200, { handled: true, output: next.output });
    // The config changed meanwhile: no turn starts here.
    if (sessions.stale(ws)) moved = true;
    else if (ws.busy) return await midTurn();
    else {
      ws.busy = true;
      const line = next.kind === "prompt" ? next.text : text;
      if (!wait) {
        startTurn(ctx, sessions, ws, line);
        handedOver = true;
        return json(res, 202, { mode: "started" });
      }
      try {
        json(res, 200, turnResult(ws, await ws.host.session.agent.prompt(line)));
      } finally {
        ws.busy = false;
      }
    }
  } finally {
    // A turn nobody waits for holds the session until it ends.
    if (!handedOver) {
      ws.active--;
      sessions.sync(ws);
    }
  }
  if (!moved) return;
  const fresh = await sessions.revive(ws.id);
  if (fresh === undefined) return json(res, 404, { error: `no such web session: ${ws.id}` });
  await deliver(ctx, sessions, fresh, text, wait, res);
}

async function answerPermission(ws: WebSession, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  const id = typeof body.id === "string" ? body.id : "";
  const optionId = typeof body.optionId === "string" ? body.optionId : "";
  const question = ws.questions.get("permission", id);
  if (question === undefined) return json(res, 404, { error: `no pending permission request: ${id}` });
  const options = question.payload.options as { id: string }[];
  if (!options.some((o) => o.id === optionId)) return json(res, 400, { error: `unknown optionId: ${optionId}` });
  const feedback = typeof body.feedback === "string" && body.feedback.trim() !== "" ? body.feedback.trim() : undefined;
  question.settle({ outcome: "selected", optionId, ...(feedback !== undefined ? { feedback } : {}) });
  json(res, 200, { ok: true });
}

async function answerQuestion(ws: WebSession, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  const id = typeof body.id === "string" ? body.id : "";
  const question = ws.questions.get("ask_user", id);
  if (question === undefined) return json(res, 404, { error: `no pending question: ${id}` });
  const options = (question.payload.options ?? []) as AskUserOption[];
  let answer: AskUserAnswer = { kind: "cancelled" };
  if (body.cancelled !== true && typeof body.optionId === "string" && body.optionId !== "") {
    if (!options.some((o) => o.id === body.optionId)) return json(res, 400, { error: `unknown optionId: ${body.optionId}` });
    answer = { kind: "option", id: body.optionId };
  } else if (body.cancelled !== true && typeof body.text === "string" && body.text.trim() !== "") {
    if (options.length > 0 && question.payload.allowFreeText === false) {
      return json(res, 400, { error: "this question takes one of its options only" });
    }
    answer = { kind: "text", text: body.text.trim() };
  }
  question.settle(answer);
  json(res, 200, { ok: true });
}

/** The ping timer of each hub that has streams: `ping` reaches all of them, so one is enough. */
const pings = new WeakMap<SseHub, { streams: number; stop: () => void }>();

/** Keeps the streams of `hub` alive until the returned function has been called for each of them. */
function keepAlive(ctx: RouteContext, hub: SseHub): () => void {
  const entry = pings.get(hub) ?? { streams: 0, stop: ctx.timers.every(PING_MS, () => hub.ping()) };
  entry.streams++;
  pings.set(hub, entry);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    if (--entry.streams > 0) return;
    entry.stop();
    pings.delete(hub);
  };
}

/** An event stream of `hub` on `res`, kept alive with pings; see `SseHub.add` for `replay`, `after` and `slim`. */
function stream(
  ctx: RouteContext,
  hub: SseHub,
  replay: Parameters<SseHub["add"]>[1],
  req: IncomingMessage,
  res: ServerResponse,
  after?: string,
  slim?: boolean,
): void {
  res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
  const remove = hub.add(res, replay, after, slim);
  const stopPing = keepAlive(ctx, hub);
  const done = () => {
    stopPing();
    remove();
  };
  req.on("close", done);
  res.on("close", done);
}

/** `GET /api/events`: every live session's state now, then each change. Served also before setup. */
function serverEvents(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
  const hub = ctx.state.events();
  if (hub === undefined) return json(res, 503, { error: "the server is shutting down" });
  const reports = ctx.state.current()?.sessions.reports() ?? [];
  stream(ctx, hub, reports.map((data) => ({ event: "session", data })), req, res);
}

/** A whole number of at least `min` from the query string; `fallback` when it is not given. */
function queryNumber(url: URL, name: string, fallback: number, min: number): number {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return fallback;
  const value = Number(raw);
  if (Number.isSafeInteger(value) && value >= min) return value;
  throw new CliError(`${name} must be a whole number of at least ${min} (got "${raw}").`, 400);
}

/** What a live session runs with: the answer of `GET` and `PATCH /api/sessions/:id`. */
function sessionView(sessions: SessionRegistry, ws: WebSession) {
  const { session } = ws.host;
  return {
    sessionId: ws.id,
    cwd: ws.cwd,
    model: session.model,
    // Both are Karsa's own engine's: an external one has no configured provider and no effort here.
    provider: session.providers?.current().id ?? "",
    effort: session.native?.effort ?? "off",
    permissionMode: session.permissionMode,
    mode: session.mode,
    state: sessions.state(ws.id) ?? "idle",
  };
}

/** A model or provider id of a request body; `undefined` when it is not sent. */
function idField(body: Record<string, unknown>, name: string): string | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value === "string" && offerable(value)) return value;
  throw new CliError(`${name} must be an id: text without spaces.`, 400);
}

/** A field of a request body that takes one of `allowed`; `undefined` when it is not sent. */
function choiceField<T extends string>(body: Record<string, unknown>, name: string, allowed: readonly T[]): T | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  const found = allowed.find((a) => a === value);
  if (found !== undefined) return found;
  throw new CliError(`${name} must be one of: ${allowed.join(", ")}.`, 400);
}

/** `PATCH /api/sessions/:id`: everything is checked before anything changes. */
async function changeSettings(sessions: SessionRegistry, ws: WebSession, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  // Nothing below waits: no prompt can start between the checks and the changes.
  if (sessions.get(ws.id) !== ws) return json(res, 404, { error: `no such web session: ${ws.id}` });
  const model = idField(body, "model");
  const provider = idField(body, "provider");
  const effort = choiceField(body, "effort", EFFORT_CHOICES);
  const permissionMode = choiceField(body, "permissionMode", PERMISSION_MODES);
  if (provider !== undefined && model === undefined) throw new CliError("provider needs a model: send both.", 400);
  const { session } = ws.host;
  const { native } = session;
  if (native === undefined) {
    // The engine decides these itself: saying yes would only look like a change.
    if ((model ?? effort ?? permissionMode) !== undefined) {
      throw new CliError(`Not available with ${session.engine.label}: changing the model, effort or permission mode.`, 400);
    }
    return json(res, 200, sessionView(sessions, ws));
  }
  if (model !== undefined) {
    if (sessions.state(ws.id) !== "idle" || native.running) {
      return json(res, 409, { error: "the session is busy; change the model when it is done" });
    }
    // The only step that can still refuse, so it goes first. It also resets the effort to the model's own.
    try {
      session.setModel(model, provider);
    } catch (e) {
      throw new CliError(errorMessage(e), 400);
    }
  }
  if (effort !== undefined) native.setEffort(effort);
  if (permissionMode !== undefined) session.setPermissionMode(permissionMode);
  json(res, 200, sessionView(sessions, ws));
}

/** Routes under /api/sessions/:id. */
async function sessionRoute(
  ctx: RouteContext,
  sessions: SessionRegistry,
  ws: WebSession,
  sub: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method;
  if (sub === undefined && method === "GET") return json(res, 200, { ...sessionView(sessions, ws), busy: ws.busy });
  if (sub === undefined && method === "PATCH") return changeSettings(sessions, ws, req, res);
  if (sub === "models" && method === "GET") return json(res, 200, { models: await ws.host.modelEntries() });
  if (sub === undefined && method === "DELETE") {
    await sessions.close(ws);
    return json(res, 200, { ok: true });
  }
  if (sub === "events" && method === "GET") {
    // `after=` asks for numbered events; a client that comes back gives the last number it got. A browser
    // does so by itself, in the header. `slim=1` leaves out what the bundled clients do not read.
    const query = new URL(req.url ?? "/", "http://localhost").searchParams;
    const last = req.headers["last-event-id"] ?? query.get("after") ?? undefined;
    const after = Array.isArray(last) ? last[0] : last;
    const slim = query.get("slim") === "1";
    if (after !== undefined && ws.hub.canResume(after, slim)) return stream(ctx, ws.hub, [], req, res, after, slim);
    // What nobody could hear yet, then the open questions: a browser that connects late still sees them.
    const unread = ws.unread.splice(0).map((data) => ({ event: "notice", data }));
    return stream(ctx, ws.hub, [...unread, ...ws.questions.open()], req, res, after, slim);
  }
  if (sub === "commands" && method === "GET") return json(res, 200, { commands: ws.host.commands.list() });
  if (sub === "prompt" && method === "POST") return prompt(ctx, sessions, ws, req, res);
  if (sub === "cancel" && method === "POST") {
    ws.host.session.agent.abort();
    return json(res, 200, { ok: true });
  }
  if (sub === "permission" && method === "POST") return answerPermission(ws, req, res);
  if (sub === "ask_user" && method === "POST") return answerQuestion(ws, req, res);
  json(res, 404, { error: "not found" });
}

/** `GET /api/state`: whether there is a usable config, and what a new session starts with. */
function stateReport(ctx: RouteContext) {
  const config = ctx.state.current()?.loaded.config;
  const problem = ctx.state.problem();
  return {
    api: 1,
    version: pkg.version,
    configured: config !== undefined,
    ...(problem !== undefined ? { problem } : {}),
    setup: ctx.allowSetup,
    ...(config !== undefined ? { defaults: sessionDefaults(config) } : {}),
    modes: config !== undefined ? modeNames(config.modes) : [],
  };
}

export async function route(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  setSecurityHeaders(res);
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!targetAllowed(req, ctx.bindHost)) return json(res, 403, { error: "forbidden host or origin" });
  if (req.method === "GET" && url.pathname === "/") {
    // Served without a token: it holds nothing but static markup, and every API call is checked.
    const nonce = newToken();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": pageCsp(nonce) });
    const config = ctx.state.current()?.loaded.config;
    res.end(renderPage(nonce, config !== undefined ? modeNames(config.modes) : []));
    return;
  }
  if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
  const isEvents = req.method === "GET" && url.pathname.endsWith("/events");
  if (!authorized(req, url, ctx.token, isEvents)) return json(res, 401, { error: "unauthorized: open the URL that karsa serve printed" });
  if (!contentTypeAllowed(req)) return json(res, 415, { error: "content-type must be application/json" });
  const parts = url.pathname.split("/").filter((p) => p !== "");
  if (parts[1] === "health") return json(res, 200, { ok: true });
  if (parts[1] === "state" && parts.length === 2) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    return json(res, 200, stateReport(ctx));
  }
  // Before the config check: this is how a server without one gets it.
  if (parts[1] === "setup" && ctx.allowSetup) return setupRoute(ctx, parts.slice(2), req, res);
  // Also before it: the app connects at start-up, maybe before setup.
  if (parts[1] === "events" && parts.length === 2) return serverEvents(ctx, req, res);
  if (parts[1] !== "sessions") return json(res, 404, { error: "not found" });
  const current = ctx.state.current();
  if (current === undefined) {
    return json(res, 409, { error: "Karsa is not set up yet: there is no usable config.", code: "not_configured" });
  }
  const { loaded, sessions } = current;
  if (parts.length === 2) {
    if (req.method === "GET") {
      const page = await listStoredSessions(loaded.home, {
        offset: queryNumber(url, "offset", 0, 0),
        limit: queryNumber(url, "limit", 100, 1),
      });
      const listed = page.sessions.map((s) => ({ ...s, state: sessions.state(s.sessionId) ?? "idle" }));
      return json(res, 200, { sessions: listed, hasMore: page.hasMore });
    }
    if (req.method === "POST") {
      const ws = await sessions.open(await readJson(req));
      const { mode, model } = ws.host.session;
      return json(res, 200, { sessionId: ws.id, mode, model });
    }
    return json(res, 405, { error: "method not allowed" });
  }
  let id: string;
  try {
    id = decodeURIComponent(parts[2]!);
  } catch {
    throw new CliError("malformed session id in the URL", 400);
  }
  // Before the live lookup: it reads the log, so the session is neither started nor counted as used.
  if (parts[3] === "history" && parts.length === 4) {
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    const before = url.searchParams.has("before") ? queryNumber(url, "before", 0, 0) : undefined;
    return json(res, 200, await readSessionHistory(loaded.home, id, queryNumber(url, "limit", DEFAULT_HISTORY_ITEMS, 1), before));
  }
  // A prompt is not lost to a change of the config: its session starts again on the new one.
  const reopens = req.method === "POST" && parts[3] === "prompt";
  const ws = reopens ? await sessions.revive(id) : sessions.get(id);
  if (ws === undefined) {
    // One a save closed is still kept for its next prompt, until it is deleted.
    if (req.method === "DELETE" && parts.length === 3 && (await sessions.forget(id))) return json(res, 200, { ok: true });
    return json(res, 404, { error: `no such web session: ${id}` });
  }
  return sessionRoute(ctx, sessions, ws, parts[3], req, res);
}
