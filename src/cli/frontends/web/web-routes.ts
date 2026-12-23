// The HTTP routes of the web UI: the page and the small JSON + event-stream API.

import type { IncomingMessage, ServerResponse } from "node:http";
import { modeNames } from "../../../config";
import type { AskUserAnswer, AskUserOption } from "../../../core";
import { CliError } from "../../deps";
import { explainStop } from "../../ui/render";
import { listStoredSessions } from "../../store/session-list";
import type { LoadedConfig } from "../../session/session";
import type { Timers } from "../../timers";
import { authorized, contentTypeAllowed, json, newToken, pageCsp, readJson, setSecurityHeaders, targetAllowed } from "./web-guard";
import { renderPage } from "./web-page";
import type { SessionRegistry, WebSession } from "./web-sessions";

const PING_MS = 15_000;

export interface RouteContext {
  loaded: LoadedConfig;
  sessions: SessionRegistry;
  timers: Timers;
  token: string;
  bindHost: string;
}

async function prompt(ctx: RouteContext, ws: WebSession, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  const text = typeof body.text === "string" ? body.text : "";
  if (text.trim() === "") return json(res, 400, { error: "text is required" });
  if (ctx.sessions.get(ws.id) !== ws) return json(res, 404, { error: `no such web session: ${ws.id}` });
  const steer = (line: string) => {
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
  ctx.sessions.sync(ws);
  try {
    const next = await ws.host.dispatchLine(text);
    if (next.kind === "output" || next.kind === "exit") return json(res, 200, { handled: true, output: next.output });
    if (ws.busy) return await midTurn();
    ws.busy = true;
    try {
      const result = await ws.host.session.agent.prompt(next.kind === "prompt" ? next.text : text);
      const { maxCostUsd } = ctx.loaded.config.limits;
      const { maxTurns } = ws.host.session.agent;
      const explanation = explainStop(result.stopReason, {
        ...(result.detail !== undefined ? { detail: result.detail } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
        maxTurns,
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      });
      json(res, 200, { stopReason: result.stopReason, ...(explanation ? { explanation } : {}) });
    } finally {
      ws.busy = false;
    }
  } finally {
    ws.active--;
    ctx.sessions.sync(ws);
  }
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

function events(ctx: RouteContext, ws: WebSession, req: IncomingMessage, res: ServerResponse): void {
  res.writeHead(200, { "content-type": "text/event-stream", connection: "keep-alive" });
  // Open questions go first, so a browser that connects late still sees them.
  const remove = ws.hub.add(res, ws.questions.open());
  const stopPing = ctx.timers.every(PING_MS, () => ws.hub.ping());
  const done = () => {
    stopPing();
    remove();
  };
  req.on("close", done);
  res.on("close", done);
}

/** Routes under /api/sessions/:id. */
async function sessionRoute(
  ctx: RouteContext,
  ws: WebSession,
  sub: string | undefined,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const method = req.method;
  if (sub === undefined && method === "GET") {
    const { mode, model } = ws.host.session;
    return json(res, 200, { sessionId: ws.id, mode, model, busy: ws.busy });
  }
  if (sub === undefined && method === "DELETE") {
    await ctx.sessions.close(ws);
    return json(res, 200, { ok: true });
  }
  if (sub === "events" && method === "GET") return events(ctx, ws, req, res);
  if (sub === "commands" && method === "GET") return json(res, 200, { commands: ws.host.commands.list() });
  if (sub === "prompt" && method === "POST") return prompt(ctx, ws, req, res);
  if (sub === "cancel" && method === "POST") {
    ws.host.session.agent.abort();
    return json(res, 200, { ok: true });
  }
  if (sub === "permission" && method === "POST") return answerPermission(ws, req, res);
  if (sub === "ask_user" && method === "POST") return answerQuestion(ws, req, res);
  json(res, 404, { error: "not found" });
}

export async function route(ctx: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  setSecurityHeaders(res);
  const url = new URL(req.url ?? "/", "http://localhost");
  if (!targetAllowed(req, ctx.bindHost)) return json(res, 403, { error: "forbidden host or origin" });
  if (req.method === "GET" && url.pathname === "/") {
    // Served without a token: it holds nothing but static markup, and every API call is checked.
    const nonce = newToken();
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-security-policy": pageCsp(nonce) });
    res.end(renderPage(nonce, modeNames(ctx.loaded.config.modes)));
    return;
  }
  if (!url.pathname.startsWith("/api/")) return json(res, 404, { error: "not found" });
  const isEvents = req.method === "GET" && url.pathname.endsWith("/events");
  if (!authorized(req, url, ctx.token, isEvents)) return json(res, 401, { error: "unauthorized: open the URL that karsa serve printed" });
  if (!contentTypeAllowed(req)) return json(res, 415, { error: "content-type must be application/json" });
  const parts = url.pathname.split("/").filter((p) => p !== "");
  if (parts[1] === "health") return json(res, 200, { ok: true });
  if (parts[1] !== "sessions") return json(res, 404, { error: "not found" });
  if (parts.length === 2) {
    if (req.method === "GET") {
      const page = await listStoredSessions(ctx.loaded.home, { offset: 0, limit: 100 });
      return json(res, 200, { sessions: page.sessions });
    }
    if (req.method === "POST") {
      const ws = await ctx.sessions.open(await readJson(req));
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
  const ws = ctx.sessions.get(id);
  if (ws === undefined) return json(res, 404, { error: `no such web session: ${id}` });
  return sessionRoute(ctx, ws, parts[3], req, res);
}
