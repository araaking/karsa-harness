// `karsa serve`: a small web UI over node:http. Sessions are real Karsa sessions; agent events
// stream to the browser over Server-Sent Events, and permission and `ask_user` questions are pushed
// the same way and answered with a POST. Binds loopback by default; the API always needs a token
// (flag, KARSA_WEB_TOKEN, or a random one made at start).

import { createServer, type Server } from "node:http";
import { parseArgs } from "node:util";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import type { EngineKind } from "../../../config";
import { loadCliConfig } from "../../session/config-loader";
import { assertSharedUseAllowed, engineKindFor, parseEngineFlag } from "../../session/engine-select";
import type { LoadedConfig } from "../../session/session";
import { realTimers, type Timers } from "../../timers";
import { isLoopbackHost, json, newToken } from "./web-guard";
import { route, type RouteContext } from "./web-routes";
import { createSessionRegistry, DEFAULT_IDLE_TIMEOUT_MS, MAX_LIVE_SESSIONS } from "./web-sessions";

export const SERVE_HELP = `Usage: karsa serve [options]

Starts a small web UI for Karsa (sessions, chat, permission questions in the browser).

Options:
      --host <addr>   Address to bind (default 127.0.0.1; a non-loopback address REQUIREs --token)
      --port <n>      Port to bind (default 8787; 0 picks a free one)
      --engine <e>    Who does the work of new sessions: karsa (default), claude-cli or acp. On a
                      non-loopback address an external engine needs an API key (use_api_key = true)
      --token <t>     The token the API needs (x-karsa-token header; the page reads it from ?token= and
                      keeps it for the tab). Default: the KARSA_WEB_TOKEN environment variable; without
                      one, a random token is made and printed in the URL
  -h, --help          Show this help

Ctrl+C stops the server and closes its sessions.
`;

const SERVE_OPTIONS = {
  host: { type: "string" },
  port: { type: "string" },
  token: { type: "string" },
  engine: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

/** A question nobody is connected to answer is cancelled after this long (ms). */
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;

export interface WebServer {
  /** The token every API request needs. */
  token: string;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export interface CreateWebServerOptions {
  deps: CliDeps;
  loaded: LoadedConfig;
  /** Empty or omitted: a random token is made. */
  token?: string;
  /** Bind address. Default 127.0.0.1. */
  host?: string;
  /** Bind port (0 = ephemeral). Default 8787. */
  port?: number;
  onWarning?: (m: string) => void;
  /**
   * How long a question may wait with NO event-stream subscriber (browser tab closed) before it is
   * cancelled. Default {@link DEFAULT_ASK_TIMEOUT_MS}; 0 disables.
   */
  askTimeoutMs?: number;
  /** A session with no subscriber and no running prompt is closed after this long; 0 disables. */
  idleTimeoutMs?: number;
  maxSessions?: number;
  timers?: Timers;
  /** `--engine`, for new sessions. */
  engine?: EngineKind;
}

export function createWebServer(opts: CreateWebServerOptions): WebServer {
  const { deps, loaded } = opts;
  const bindHost = opts.host ?? "127.0.0.1";
  // A non-loopback bind must be a deliberate choice with a token the owner picked.
  if (!isLoopbackHost(bindHost) && !opts.token) {
    throw new CliError(
      `Refusing to bind the web UI to ${bindHost} without a token: pass --token <t> (or set KARSA_WEB_TOKEN). The UI can run commands, so it must never be open to the network unauthenticated.`,
      2,
    );
  }
  // Anyone who reaches a non-loopback address would spend the owner's Claude login.
  const shared = isLoopbackHost(bindHost) ? undefined : `the web UI listens on ${bindHost}`;
  assertSharedUseAllowed(loaded.config, engineKindFor({ flag: opts.engine, config: loaded.config }), shared);
  const warn = opts.onWarning ?? ((m: string) => void deps.stderr.write(`warning: ${m}\n`));
  const timers = opts.timers ?? realTimers;
  const sessions = createSessionRegistry({
    deps,
    loaded,
    timers,
    askTimeoutMs: opts.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
    idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
    maxSessions: opts.maxSessions ?? MAX_LIVE_SESSIONS,
    warn,
    ...(opts.engine !== undefined ? { engine: opts.engine } : {}),
    ...(shared !== undefined ? { shared } : {}),
  });
  const ctx: RouteContext = { loaded, sessions, timers, bindHost, token: opts.token || newToken() };

  const server: Server = createServer(async (req, res) => {
    try {
      await route(ctx, req, res);
    } catch (e) {
      const status = e instanceof CliError ? (e.exitCode >= 400 ? e.exitCode : 400) : 500;
      if (status >= 500) warn(errorMessage(e));
      if (res.headersSent) res.end();
      else json(res, status, { error: errorMessage(e) });
    }
  });

  return {
    token: ctx.token,
    async listen() {
      return await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port ?? 8787, bindHost, () => {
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
      await sessions.closeAll();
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
  const token = values.token || deps.env.KARSA_WEB_TOKEN || undefined;
  const host = values.host ?? "127.0.0.1";
  const engine = parseEngineFlag(values.engine);
  const web = createWebServer({
    deps,
    loaded,
    ...(engine !== undefined ? { engine } : {}),
    ...(token !== undefined ? { token } : {}),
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
    const shown = host.includes(":") ? `[${host}]` : host;
    // A token the owner configured is not echoed; a generated one is the only way in.
    const query = token === undefined ? `?token=${web.token}` : "";
    deps.stdout.write(`Karsa web UI at http://${shown}:${actual}/${query} (Ctrl+C to stop)\n`);
    await done;
    return 130;
  } finally {
    off?.();
    await web.close();
  }
}
