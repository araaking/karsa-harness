// `karsa serve`: a small web UI over node:http. Sessions are real Karsa sessions; agent
// events stream to the browser over Server-Sent Events, and permission questions are pushed
// the same way and answered with a POST. Binds loopback by default; an optional token
// (flag or KARSA_WEB_TOKEN) guards the API.

import { timingSafeEqual } from "node:crypto";
import { stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { resolveHome } from "../config";
import type { AgentEvent, AskUser, AskUserAnswer, AskUserRequest, PermissionOutcome, PermissionRequest } from "../core";
import { parseSlashInput } from "./commands";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { explainStop } from "./render";
import { listStoredSessions } from "./acp-store";
import { loadCliConfig, type LoadedConfig, type Session } from "./session";
import { createSessionHost, type SessionHost } from "./session-host";
import { loadSessionForChat, looksLikePath } from "./session-store";

export const SERVE_HELP = `Usage: karsa serve [options]

Starts a small web UI for Karsa (sessions, chat, permission questions in the browser).

Options:
      --host <addr>   Address to bind (default 127.0.0.1; a non-loopback address REQUIREs --token)
      --port <n>      Port to bind (default 8787; 0 picks a free one)
      --token <t>     Require this token (x-karsa-token header; ?token= only for the page and the
                      event stream). Default: the KARSA_WEB_TOKEN environment variable, if set
  -h, --help          Show this help

Ctrl+C stops the server and closes its sessions.
`;

const SERVE_OPTIONS = {
  host: { type: "string" },
  port: { type: "string" },
  token: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

interface PendingAsk {
  resolve(outcome: PermissionOutcome): void;
  options: PermissionRequest["options"];
  /** The question as sent, re-sent to a subscriber that connects while it is still open. */
  request: PermissionRequest;
  /** Armed while nobody is connected to answer; fires a deny. */
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingAskUser {
  resolve(answer: AskUserAnswer): void;
  request: AskUserRequest & { id: string };
}

/** A permission question nobody is connected to answer is denied after this long (ms). */
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;

interface WebSession {
  id: string;
  host: SessionHost;
  session: Session;
  subscribers: Set<ServerResponse>;
  pending: Map<string, PendingAsk>;
  pendingAskUser: Map<string, PendingAskUser>;
  busy: boolean;
}

export interface WebServer {
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Karsa</title>
<style>
body{font:14px system-ui,sans-serif;margin:0;display:flex;height:100vh}
#side{width:280px;border-right:1px solid #ccc;padding:8px;overflow:auto}
#main{flex:1;display:flex;flex-direction:column}
#log{flex:1;overflow:auto;padding:10px;white-space:pre-wrap}
#bar{display:flex;gap:6px;padding:8px;border-top:1px solid #ccc}
button{cursor:pointer} .ev{color:#666} .err{color:#b00}
#perm{display:none;padding:8px;border-top:1px solid #c90;background:#fff8e6}
</style></head><body>
<div id="side"><h3>Sessions</h3><div id="list"></div>
<select id="mode"><option value="">mode: config default</option><option>minimal</option><option>standard</option><option>parallel</option></select>
<button id="newbtn">New session in server folder</button></div>
<div id="main"><div id="log"></div>
<div id="perm"></div>
<form id="bar"><input id="text" size="60" placeholder="Message the agent…">
<button id="cancel" type="button">Cancel</button><button type="submit">Send</button></form></div>
<script>
let current=null, es=null, token=new URLSearchParams(location.search).get("token")||"";
const $=id=>document.getElementById(id);
async function api(path,opts={}){const r=await fetch(path,{...opts,headers:{"content-type":"application/json",...(token?{"x-karsa-token":token}:{})}});if(!r.ok)throw new Error(await r.text());return r.json();}
function line(s,cls){const d=document.createElement("div");if(cls)d.className=cls;d.textContent=s;$("log").appendChild(d);$("log").scrollTop=1e9;}
async function refresh(){const d=await api("/api/sessions");$("list").innerHTML="";for(const s of d.sessions){const b=document.createElement("button");b.textContent=s.sessionId+" "+(s.title||"");b.onclick=()=>open(s);$("list").appendChild(b);}}
async function open(s,live){if(es){es.close();es=null;}let id=s.sessionId;if(!live){try{const d=await api("/api/sessions",{method:"POST",body:JSON.stringify({resumeId:id})});id=d.sessionId;}catch(e){line(String(e),"err");return;}}current=id;es=new EventSource("/api/sessions/"+encodeURIComponent(current)+"/events"+(token?"?token="+encodeURIComponent(token):""));
es.addEventListener("agent",e=>{const ev=JSON.parse(e.data);onEvent(ev);});
es.addEventListener("permission",e=>showPerm(JSON.parse(e.data)));
es.addEventListener("notice",e=>line(e.data,"ev"));}
function onEvent(ev){if(ev.type==="message_update"&&ev.delta&&ev.delta.type==="text_delta"){$("log").appendChild(document.createTextNode(ev.delta.text));$("log").scrollTop=1e9;}
else if(ev.type==="tool_execution_start")line("> "+ev.toolName,"ev");
else if(ev.type==="tool_execution_end")line(ev.isError?"  error":"  ok","ev");
else if(ev.type==="agent_end")line(ev.stopReason==="end_turn"?"":"["+ev.stopReason+"]","err");}
function showPerm(req){const p=$("perm");p.style.display="block";p.textContent="Permission needed: "+req.summary+" ";
for(const o of req.options){const b=document.createElement("button");b.textContent=o.name;b.onclick=async()=>{p.style.display="none";await api("/api/sessions/"+current+"/permission",{method:"POST",body:JSON.stringify({id:req.id,optionId:o.id})});};p.appendChild(b);}}
$("newbtn").onclick=async()=>{const m=$("mode").value;const d=await api("/api/sessions",{method:"POST",body:JSON.stringify(m?{mode:m}:{})});await refresh();open({sessionId:d.sessionId},true);};
$("cancel").onclick=async()=>{if(current)await api("/api/sessions/"+current+"/cancel",{method:"POST",body:"{}"});};
$("bar").onsubmit=async e=>{e.preventDefault();if(!current){line("open a session first","err");return;}const t=$("text").value;$("text").value="";line("\\n> "+t);try{const r=await api("/api/sessions/"+current+"/prompt",{method:"POST",body:JSON.stringify({text:t})});if(r.stopReason!=="end_turn")line("stopped: "+r.stopReason,"err");}catch(err){line(String(err),"err");}};
refresh().catch(e=>line(String(e),"err"));
</script></body></html>`;

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1_000_000) throw new CliError("request body too large", 413);
    chunks.push(c as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text === "") return {};
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new CliError("request body is not valid JSON", 400);
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new CliError("request body must be a JSON object", 400);
  return v as Record<string, unknown>;
}

export interface CreateWebServerOptions {
  deps: CliDeps;
  loaded: LoadedConfig;
  token?: string;
  /** Bind address. Default 127.0.0.1. */
  host?: string;
  /** Bind port (0 = ephemeral). Default 8787. */
  port?: number;
  onWarning?: (m: string) => void;
  /**
   * How long a permission question may wait with NO event-stream subscriber (browser tab closed)
   * before it is denied. Default 5 minutes ({@link DEFAULT_ASK_TIMEOUT_MS}); 0 disables.
   */
  askTimeoutMs?: number;
}

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "localhost" || h === "::1" || h === "[::1]" || h.startsWith("127.");
}

function tokenEquals(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function createWebServer(opts: CreateWebServerOptions): WebServer {
  const { deps, loaded } = opts;
  const home = loaded.home;
  const bindHost = opts.host ?? "127.0.0.1";
  // A non-loopback bind without a token would hand the machine to the network. Refuse it
  // outright instead of warning and carrying on: --token (or KARSA_WEB_TOKEN) is required there.
  if (!isLoopbackHost(bindHost) && (opts.token === undefined || opts.token === "")) {
    throw new CliError(
      `Refusing to bind the web UI to ${bindHost} without a token: pass --token <t> (or set KARSA_WEB_TOKEN). The UI can run commands, so it must never be open to the network unauthenticated.`,
      2,
    );
  }
  const sessions = new Map<string, WebSession>();
  const warn = opts.onWarning ?? ((m: string) => void deps.stderr.write(`warning: ${m}\n`));

  const askTimeoutMs = opts.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS;

  /** Arms (no subscriber) or disarms (someone is listening) the deny timer of every open question. */
  function syncAskTimers(ws: WebSession): void {
    for (const [id, p] of ws.pending) {
      if (ws.subscribers.size > 0) {
        if (p.timer !== undefined) clearTimeout(p.timer);
        delete p.timer;
      } else if (p.timer === undefined && askTimeoutMs > 0) {
        p.timer = setTimeout(() => {
          if (ws.pending.get(id) === p) {
            ws.pending.delete(id);
            warn(`permission question ${id} had no connected browser for ${Math.round(askTimeoutMs / 1000)}s: denied`);
            p.resolve({ outcome: "cancelled" });
          }
        }, askTimeoutMs);
        p.timer.unref?.();
      }
    }
  }

  function broadcast(ws: WebSession, event: string, data: unknown): void {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of [...ws.subscribers]) {
      try {
        res.write(frame);
      } catch {
        ws.subscribers.delete(res);
      }
    }
  }

  async function openWebSession(body: { cwd?: unknown; resumeId?: unknown; mode?: unknown }): Promise<WebSession> {
    const mode =
      typeof body.mode === "string" && body.mode !== ""
        ? body.mode === "minimal" || body.mode === "standard" || body.mode === "parallel"
          ? body.mode
          : undefined
        : undefined;
    if (typeof body.mode === "string" && body.mode !== "" && mode === undefined) {
      throw new CliError(`mode must be minimal, standard or parallel (got "${body.mode}").`, 400);
    }
    const resumeId = typeof body.resumeId === "string" && body.resumeId !== "" ? body.resumeId : undefined;
    let resume;
    let cwd = deps.cwd;
    if (resumeId !== undefined) {
      // Ids only: a browser must not be able to point the server at an arbitrary file or folder.
      if (looksLikePath(resumeId)) throw new CliError("resumeId must be a session id (or \"last\"), not a path.", 400);
      const live = sessions.get(resumeId);
      if (live !== undefined) return live;
      resume = await loadSessionForChat(home, deps.cwd, resumeId);
      const liveById = sessions.get(resume.replay.header.id);
      if (liveById !== undefined) return liveById;
      cwd = resume.replay.header.cwd || deps.cwd;
    } else if (typeof body.cwd === "string" && body.cwd !== "") {
      cwd = body.cwd;
    }
    if (cwd !== deps.cwd || resume !== undefined) {
      let isDir = false;
      try {
        isDir = (await stat(cwd)).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) throw new CliError(`cwd is not an existing folder: ${cwd}`, 400);
    }

    // The host is built before `ws` exists; its callbacks only run after `ws` is assigned.
    let ws: WebSession | undefined;
    const ask = async (req: PermissionRequest, signal: AbortSignal): Promise<PermissionOutcome> => {
      const target = ws;
      if (target === undefined) return { outcome: "cancelled" };
      const id = req.id;
      const promise = new Promise<PermissionOutcome>((resolve) => {
        const entry: PendingAsk = {
          resolve: (outcome) => {
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            resolve(outcome);
          },
          options: req.options,
          request: req,
        };
        target.pending.set(id, entry);
        const onAbort = () => {
          if (target.pending.delete(id)) entry.resolve({ outcome: "cancelled" });
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      broadcast(target, "permission", req);
      syncAskTimers(target);
      return promise;
    };

    const askUser: AskUser = async (req, signal) => {
      const target = ws;
      if (target === undefined) return { kind: "cancelled" };
      const id = `q_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const payload = { id, ...req };
      const promise = new Promise<AskUserAnswer>((resolve) => {
        const entry: PendingAskUser = { resolve, request: payload };
        target.pendingAskUser.set(id, entry);
        signal.addEventListener(
          "abort",
          () => {
            if (target.pendingAskUser.delete(id)) resolve({ kind: "cancelled" });
          },
          { once: true },
        );
      });
      broadcast(target, "ask_user", payload);
      return promise;
    };

    const showThinking = loaded.config.ui?.showThinking === true;
    const host = await createSessionHost({
      deps,
      loaded,
      session: {
        mode: "interactive",
        allow: [],
        allowAll: false,
        ...(mode !== undefined ? { sessionMode: mode } : {}),
        ...(resume !== undefined ? { resume, cwd } : { cwd }),
      },
      transport: {
        ask,
        askUser,
        notice: (line) => {
          if (ws) broadcast(ws, "notice", line);
        },
        warn,
        emit: (event: AgentEvent) => {
          // Thinking deltas are private by default: never stream them unless opted in.
          if (
            !showThinking &&
            event.type === "message_update" &&
            (event.delta.type === "thinking_delta" || event.delta.type === "thinking_end")
          ) {
            return;
          }
          if (ws) broadcast(ws, "agent", event);
        },
      },
      features: { checkpoints: false, review: true, steering: true },
    });
    const created: WebSession = {
      id: host.session.sessionId,
      host,
      session: host.session,
      subscribers: new Set(),
      pending: new Map(),
      pendingAskUser: new Map(),
      busy: false,
    };
    ws = created;
    sessions.set(created.id, created);
    return created;
  }

  async function closeWebSession(ws: WebSession, skipReview = false): Promise<void> {
    sessions.delete(ws.id);
    // Stop any running prompt first: resolving pendings alone would let its tools keep running
    // after this session already reported itself closed.
    ws.session.agent.abort();
    for (const res of ws.subscribers) res.end();
    ws.subscribers.clear();
    for (const pending of [...ws.pending.values()]) pending.resolve({ outcome: "cancelled" });
    ws.pending.clear();
    for (const q of [...ws.pendingAskUser.values()]) q.resolve({ kind: "cancelled" });
    ws.pendingAskUser.clear();
    await ws.host.close({ skipReview });
  }

  /**
   * Token check. The `?token=` query form is accepted ONLY where a browser cannot set a header:
   * the page bootstrap (`GET /`) and the SSE stream. Every API call needs the header, so a token
   * that leaks into a URL (history, proxy logs, Referer) buys an attacker nothing but the page.
   */
  function authorized(req: IncomingMessage, url: URL, allowQuery = false): boolean {
    if (opts.token === undefined || opts.token === "") return true;
    const header = req.headers["x-karsa-token"];
    if (typeof header === "string" && tokenEquals(header, opts.token)) return true;
    const query = url.searchParams.get("token");
    return allowQuery && query !== null && tokenEquals(query, opts.token);
  }

  function hostnameOf(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    try {
      return new URL(`http://${value}`).hostname.toLowerCase();
    } catch {
      return undefined;
    }
  }

  /**
   * DNS-rebinding / CSRF posture for a loopback bind: the Host header must name a loopback host
   * (a rebinding attacker's domain would not), and a state-changing request carrying an Origin
   * must come from a loopback origin (a drive-by page's form POST would not).
   */
  function requestTargetOk(req: IncomingMessage): boolean {
    if (!isLoopbackHost(bindHost)) return true; // token is the defense when bound wide
    const host = hostnameOf(req.headers.host);
    if (host !== undefined && !isLoopbackHost(host)) return false;
    const origin = req.headers.origin;
    if (origin !== undefined && (req.method === "POST" || req.method === "DELETE" || req.method === "PUT")) {
      let originHost: string;
      try {
        originHost = new URL(origin).hostname.toLowerCase();
      } catch {
        return false;
      }
      if (!isLoopbackHost(originHost)) return false;
    }
    return true;
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!requestTargetOk(req)) {
        json(res, 403, { error: "forbidden host or origin" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/") {
        if (!authorized(req, url, true)) {
          json(res, 401, { error: "unauthorized" });
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(PAGE);
        return;
      }
      if (!url.pathname.startsWith("/api/")) {
        json(res, 404, { error: "not found" });
        return;
      }
      const isEvents = req.method === "GET" && url.pathname.endsWith("/events");
      if (!authorized(req, url, isEvents)) {
        json(res, 401, { error: "unauthorized" });
        return;
      }
      const parts = url.pathname.split("/").filter((p) => p !== "");
      // /api/health, /api/sessions, /api/sessions/:id[/prompt|cancel|permission|events]
      if (parts[1] === "health") {
        json(res, 200, { ok: true });
        return;
      }
      if (parts[1] !== "sessions" || parts.length < 2) {
        json(res, 404, { error: "not found" });
        return;
      }
      if (parts.length === 2) {
        if (req.method === "GET") {
          const page = await listStoredSessions(home, { offset: 0, limit: 100 });
          json(res, 200, { sessions: page.sessions });
          return;
        }
        if (req.method === "POST") {
          const body = await readJson(req);
          const ws = await openWebSession(body);
          json(res, 200, { sessionId: ws.id, mode: ws.session.mode, model: ws.session.model });
          return;
        }
        json(res, 405, { error: "method not allowed" });
        return;
      }
      let id: string;
      try {
        id = decodeURIComponent(parts[2]!);
      } catch {
        json(res, 400, { error: "malformed session id in the URL" });
        return;
      }
      const ws = sessions.get(id);
      if (ws === undefined) {
        json(res, 404, { error: `no such web session: ${id}` });
        return;
      }
      const sub = parts[3];
      if (sub === undefined && req.method === "GET") {
        json(res, 200, { sessionId: ws.id, mode: ws.session.mode, model: ws.session.model, busy: ws.busy });
        return;
      }
      if (sub === undefined && req.method === "DELETE") {
        await closeWebSession(ws);
        json(res, 200, { ok: true });
        return;
      }
      if (sub === "events" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(": connected\n\n");
        ws.subscribers.add(res);
        // A question asked while nobody was connected is shown to the newcomer.
        for (const p of ws.pending.values()) {
          res.write(`event: permission\ndata: ${JSON.stringify(p.request)}\n\n`);
        }
        for (const q of ws.pendingAskUser.values()) {
          res.write(`event: ask_user\ndata: ${JSON.stringify(q.request)}\n\n`);
        }
        syncAskTimers(ws);
        const ping = setInterval(() => {
          try {
            res.write(": ping\n\n");
          } catch {
            // closed below
          }
        }, 15_000);
        req.on("close", () => {
          clearInterval(ping);
          ws.subscribers.delete(res);
          syncAskTimers(ws);
        });
        return;
      }
      if (sub === "commands" && req.method === "GET") {
        json(res, 200, { commands: ws.host.commands.list() });
        return;
      }
      if (sub === "prompt" && req.method === "POST") {
        const body = await readJson(req);
        const text = typeof body.text === "string" ? body.text : "";
        if (text.trim() === "") {
          json(res, 400, { error: "text is required" });
          return;
        }
        if (ws.busy) {
          ws.host.steer(text);
          json(res, 202, { mode: "steer" });
          return;
        }
        let promptText = text;
        const slash = parseSlashInput(text);
        if (slash !== undefined && ws.host.commands.has(slash.name)) {
          const cmdRes = await ws.host.runCommand(slash.name, slash.args);
          if (cmdRes.handled && cmdRes.prompt === undefined) {
            json(res, 200, { handled: true, output: cmdRes.output ?? "" });
            return;
          }
          if (cmdRes.prompt !== undefined) promptText = cmdRes.prompt;
        }
        ws.busy = true;
        try {
          const result = await ws.session.agent.prompt(promptText);
          const explanation = explainStop(result.stopReason, {
            ...(result.detail !== undefined ? { detail: result.detail } : {}),
            ...(result.error !== undefined ? { error: result.error } : {}),
            maxTurns: loaded.config.limits.maxTurns,
            ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
          });
          json(res, 200, { stopReason: result.stopReason, ...(explanation ? { explanation } : {}) });
        } finally {
          ws.busy = false;
        }
        return;
      }
      if (sub === "cancel" && req.method === "POST") {
        ws.session.agent.abort();
        json(res, 200, { ok: true });
        return;
      }
      if (sub === "permission" && req.method === "POST") {
        const body = await readJson(req);
        const askId = typeof body.id === "string" ? body.id : "";
        const optionId = typeof body.optionId === "string" ? body.optionId : "";
        const pending = ws.pending.get(askId);
        if (pending === undefined) {
          json(res, 404, { error: `no pending permission request: ${askId}` });
          return;
        }
        if (!pending.options.some((o) => o.id === optionId)) {
          json(res, 400, { error: `unknown optionId: ${optionId}` });
          return;
        }
        ws.pending.delete(askId);
        pending.resolve({ outcome: "selected", optionId });
        json(res, 200, { ok: true });
        return;
      }
      if (sub === "ask_user" && req.method === "POST") {
        const body = await readJson(req);
        const askId = typeof body.id === "string" ? body.id : "";
        const pending = ws.pendingAskUser.get(askId);
        if (pending === undefined) {
          json(res, 404, { error: `no pending question: ${askId}` });
          return;
        }
        ws.pendingAskUser.delete(askId);
        if (body.cancelled === true) {
          pending.resolve({ kind: "cancelled" });
        } else if (typeof body.optionId === "string" && body.optionId !== "") {
          pending.resolve({ kind: "option", id: body.optionId });
        } else if (typeof body.text === "string" && body.text.trim() !== "") {
          pending.resolve({ kind: "text", text: body.text.trim() });
        } else {
          pending.resolve({ kind: "cancelled" });
        }
        json(res, 200, { ok: true });
        return;
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      const status = e instanceof CliError ? (e.exitCode >= 400 ? e.exitCode : 400) : 500;
      if (status >= 500) warn(errorMessage(e));
      json(res, status, { error: errorMessage(e) });
    }
  });

  return {
    async listen() {
      return await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port ?? 8787, opts.host ?? "127.0.0.1", () => {
          const addr = server.address();
          if (addr === null || typeof addr === "string") {
            reject(new Error("the web server has no address"));
            return;
          }
          resolve({ host: addr.address, port: addr.port });
        });
      });
    },
    async close() {
      // Server shutdown skips exit reviews (Ctrl+C semantics) and closes sessions in parallel,
      // so stopping the server cannot stall for exit_timeout_s per open session.
      await Promise.all([...sessions.values()].map((ws) => closeWebSession(ws, true)));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function serveCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: SERVE_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(SERVE_HELP);
    return 0;
  }
  const port = values.port !== undefined ? Number(values.port) : 8787;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(`--port must be a whole number between 0 and 65535 (got "${values.port}").`, 2);
  }
  const loaded = await loadCliConfig(deps);
  const token = values.token ?? (deps.env.KARSA_WEB_TOKEN || undefined);
  const host = values.host ?? "127.0.0.1";
  const web = createWebServer({
    deps,
    loaded,
    token,
    host,
    port,
    onWarning: (m) => void deps.stderr.write(`warning: ${m}\n`),
  });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const off = deps.interrupts?.(() => finish());
  try {
    const { port: actual } = await web.listen().catch((e: unknown) => {
      throw new CliError(`could not start the web server: ${errorMessage(e)}`);
    });
    deps.stdout.write(`Karsa web UI at http://${host}:${actual}/ (Ctrl+C to stop)\n`);
    await done;
    return 130;
  } finally {
    off?.();
    await web.close();
  }
}
