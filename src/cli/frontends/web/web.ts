// `karsa serve`: a small web UI over node:http. Sessions are real Karsa sessions; agent events
// stream to the browser over Server-Sent Events, and permission and `ask_user` questions are pushed
// the same way and answered with a POST. Binds loopback by default; the API always needs a token
// (flag, KARSA_WEB_TOKEN, or a random one made at start).

import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../../../../package.json";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import { loadCliConfig } from "../../session/config-loader";
import { assertSharedUseAllowed, engineKindFor, parseEngineFlag } from "../../session/engine-select";
import type { LoadedConfig } from "../../session/session";
import { realTimers } from "../../timers";
import { isLoopbackHost, json, newToken } from "./web-guard";
import { watchStdinClose, writeReadyFile } from "./web-lifecycle";
import { route, type RouteContext } from "./web-routes";
import { FolderForbiddenError } from "./web-sessions";
import { createWebState, type WebStateOptions } from "./web-state";

export { DEFAULT_ASK_TIMEOUT_MS } from "./web-state";

/** Characters a token needs on an address other computers can reach. */
const MIN_NETWORK_TOKEN = 16;

export const SERVE_HELP = `Usage: karsa serve [options]

Starts a small web UI for Karsa (sessions, chat, permission questions in the browser).

Options:
      --host <addr>   Address to bind (default 127.0.0.1; a non-loopback address REQUIREs --token)
      --port <n>      Port to bind (default 8787; 0 picks a free one)
      --engine <e>    Who does the work of new sessions: karsa (default), claude-cli or acp. On a
                      non-loopback address an external engine needs an API key (use_api_key = true)
      --token <t>     The token the API needs (x-karsa-token header; the page reads it from ?token= and
                      keeps it for the tab). Default: the KARSA_WEB_TOKEN environment variable, which
                      other users of this computer cannot see; without one, a random token is made and
                      printed in the URL. At least 16 characters for a non-loopback address
      --ready-file <path>
                      Once listening, write { api, port, pid, version } to this file (mode 0600);
                      it is removed when the server stops
      --exit-on-stdin-close
                      Stop, as with Ctrl+C, when stdin closes (the program that started karsa is gone)
      --full-diffs    A permission question carries the whole change (up to 20,000 lines), not the
                      preview of [permissions] diff_preview_lines
      --allow-setup   Start also when the config is missing or invalid: GET /api/state says what is
                      wrong, the session routes answer 409, and /api/setup writes the provider,
                      model and API key (loopback address only)
  -h, --help          Show this help

Ctrl+C stops the server and closes its sessions.
`;

const SERVE_OPTIONS = {
  host: { type: "string" },
  port: { type: "string" },
  token: { type: "string" },
  engine: { type: "string" },
  "ready-file": { type: "string" },
  "exit-on-stdin-close": { type: "boolean" },
  "allow-setup": { type: "boolean" },
  "full-diffs": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export interface WebServer {
  /** The token every API request needs. */
  token: string;
  listen(): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

export interface CreateWebServerOptions extends Omit<WebStateOptions, "shared"> {
  /** Omit only with `allowSetup`: `listen()` then reads the config, and also starts without one. */
  loaded?: LoadedConfig;
  /** `--allow-setup`. Loopback only. */
  allowSetup?: boolean;
  /** Empty or omitted: a random token is made. */
  token?: string;
  /** Bind address. Default 127.0.0.1. */
  host?: string;
  /** Bind port (0 = ephemeral). Default 8787. */
  port?: number;
}

export function createWebServer(opts: CreateWebServerOptions): WebServer {
  const { deps, loaded } = opts;
  const bindHost = opts.host ?? "127.0.0.1";
  const allowSetup = opts.allowSetup === true;
  if (allowSetup && !isLoopbackHost(bindHost)) {
    throw new CliError(`--allow-setup works on a loopback address only, not ${bindHost}: setting up writes API keys.`, 2);
  }
  // A non-loopback bind must be a deliberate choice with a token the owner picked.
  if (!isLoopbackHost(bindHost) && !opts.token) {
    throw new CliError(
      `Refusing to bind the web UI to ${bindHost} without a token: pass --token <t> (or set KARSA_WEB_TOKEN). The UI can run commands, so it must never be open to the network unauthenticated.`,
      2,
    );
  }
  if (!isLoopbackHost(bindHost) && (opts.token ?? "").length < MIN_NETWORK_TOKEN) {
    throw new CliError(
      `The token for ${bindHost} is too short: use at least ${MIN_NETWORK_TOKEN} characters (e.g. \`openssl rand -hex 16\`). Whoever guesses it can run commands on this computer.`,
      2,
    );
  }
  // Anyone who reaches a non-loopback address would spend the owner's Claude login.
  const shared = isLoopbackHost(bindHost) ? undefined : `the web UI listens on ${bindHost}`;
  if (loaded !== undefined) {
    assertSharedUseAllowed(loaded.config, engineKindFor({ flag: opts.engine, config: loaded.config }), shared);
  }
  const warn = opts.onWarning ?? ((m: string) => void deps.stderr.write(`warning: ${m}\n`));
  const timers = opts.timers ?? realTimers;
  const state = createWebState({ ...opts, timers, onWarning: warn, ...(shared !== undefined ? { shared } : {}) });
  const ctx: RouteContext = { state, allowSetup, timers, bindHost, deps, warn, token: opts.token || newToken() };

  const server: Server = createServer(async (req, res) => {
    try {
      await route(ctx, req, res);
    } catch (e) {
      const status = e instanceof CliError ? (e.exitCode >= 400 ? e.exitCode : 400) : 500;
      if (status >= 500) warn(errorMessage(e));
      if (res.headersSent) res.end();
      else json(res, status, { error: errorMessage(e), ...(e instanceof FolderForbiddenError ? { code: e.code } : {}) });
    }
  });

  return {
    token: ctx.token,
    async listen() {
      // Before the first request: with `allowSetup` the config has not been read yet.
      if (state.current() === undefined) await state.reload();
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
      await state.close();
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
  const allowSetup = values["allow-setup"] === true;
  // With --allow-setup the server reads the config itself, and starts without one.
  const loaded = allowSetup ? undefined : await loadCliConfig(deps);
  const token = values.token || deps.env.KARSA_WEB_TOKEN || undefined;
  const host = values.host ?? "127.0.0.1";
  if (values.token) {
    deps.stderr.write("warning: other users of this computer can read --token in the process list; set KARSA_WEB_TOKEN instead\n");
  }
  if (!isLoopbackHost(host)) {
    deps.stderr.write(`warning: the web UI on ${host} is plain HTTP: the token can be read on the network. Prefer an SSH tunnel or a TLS proxy\n`);
  }
  const engine = parseEngineFlag(values.engine);
  const web = createWebServer({
    deps,
    ...(loaded !== undefined ? { loaded } : { allowSetup }),
    ...(engine !== undefined ? { engine } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(values["full-diffs"] === true ? { fullDiffs: true } : {}),
    host,
    port,
    onWarning: (m) => void deps.stderr.write(`warning: ${m}\n`),
  });
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const off = deps.interrupts?.(() => finish());
  const parent = values["exit-on-stdin-close"] ? watchStdinClose(deps.stdin, () => finish()) : undefined;
  const readyFile = values["ready-file"] !== undefined ? resolve(deps.cwd, values["ready-file"]) : undefined;
  let removeReadyFile: (() => Promise<void>) | undefined;
  try {
    const { port: actual } = await web.listen().catch((e: unknown) => {
      throw new CliError(`could not start the web server: ${errorMessage(e)}`);
    });
    if (readyFile !== undefined) {
      removeReadyFile = await writeReadyFile(readyFile, actual, pkg.version).catch((e: unknown) => {
        throw new CliError(`could not write the ready file: ${errorMessage(e)}`);
      });
    }
    const shown = host.includes(":") ? `[${host}]` : host;
    // A token the owner configured is not echoed; a generated one is the only way in.
    const query = token === undefined ? `?token=${web.token}` : "";
    deps.stdout.write(`Karsa web UI at http://${shown}:${actual}/${query} (Ctrl+C to stop)\n`);
    await done;
    return 130;
  } finally {
    off?.();
    // First: a server that is closing is not one to connect to.
    await removeReadyFile?.();
    await web.close();
    await parent?.finish();
  }
}
