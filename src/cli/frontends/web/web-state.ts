// What the web UI serves from: the config and the sessions made with it. Plain `karsa serve` has the
// config before the server exists. With `--allow-setup` there may be none yet, and `reload` reads it.

import { homedir } from "node:os";
import { ConfigNotFoundError, resolveHome, type EngineKind } from "../../../config";
import type { McpServerPool } from "../../../mcp";
import { createMcpPool } from "../../../mcp/pool";
import { errorMessage, type CliDeps } from "../../deps";
import { loadCliConfig } from "../../session/config-loader";
import type { LoadedConfig } from "../../session/session";
import { mergeHomeEnv } from "../../store/env-file";
import { realTimers, type Timers } from "../../timers";
import { createSseHub, type SseHub } from "./web-hub";
import {
  createSessionRegistry,
  DEFAULT_IDLE_TIMEOUT_MS,
  MAX_LIVE_SESSIONS,
  type SessionRegistry,
  type SessionSource,
} from "./web-sessions";

/** A question nobody is connected to answer is cancelled after this long (ms). */
export const DEFAULT_ASK_TIMEOUT_MS = 5 * 60_000;

export interface WebState {
  /** `undefined` while there is no usable config. */
  current(): { loaded: LoadedConfig; sessions: SessionRegistry } | undefined;
  /**
   * Reads the config and `<home>/.env` again, then makes the registry when there is none yet. Sessions
   * opened from now on use what was read, and those made before are closed as soon as they are idle.
   * Never throws: a failure keeps what there was, see `problem`.
   */
  reload(): Promise<void>;
  /** Why the last `reload` failed; `undefined` also when there is no config file yet. */
  problem(): string | undefined;
  /**
   * The server-level event stream (`/api/events`). It is there before the config is, so a client that
   * connects early hears of the sessions made later. `undefined` once the server is closing.
   */
  events(): SseHub | undefined;
}

export interface WebStateOptions {
  deps: CliDeps;
  /** An already loaded config. Without one there is nothing until `reload`. */
  loaded?: LoadedConfig;
  /**
   * How long a question may wait with NO event-stream subscriber, of its session or of the server
   * (browser tab or app closed), before it is cancelled. Default {@link DEFAULT_ASK_TIMEOUT_MS}; 0 disables.
   */
  askTimeoutMs?: number;
  /** A session with no subscriber and no running prompt is closed after this long; 0 disables. */
  idleTimeoutMs?: number;
  maxSessions?: number;
  timers?: Timers;
  /** `--engine`, for new sessions. */
  engine?: EngineKind;
  /** Why this server is shared (a non-loopback address). */
  shared?: string;
  /** `--full-diffs`. */
  fullDiffs?: boolean;
  onWarning?: (m: string) => void;
  /** Test seam: read the config. Default {@link loadCliConfig}. */
  load?: (deps: CliDeps) => Promise<LoadedConfig>;
}

export function createWebState(opts: WebStateOptions): WebState & { close(): Promise<void> } {
  const warn = opts.onWarning ?? ((m: string) => void opts.deps.stderr.write(`warning: ${m}\n`));
  let ready: { source: SessionSource; sessions: SessionRegistry } | undefined;
  let problem: string | undefined;
  let closed = false;
  const events = createSseHub(() => ready?.sessions.watchersChanged());
  const mcpPool: McpServerPool = createMcpPool({ after: (opts.timers ?? realTimers).after, onWarning: warn });

  function use(source: SessionSource): void {
    if (ready !== undefined) {
      ready.source = source;
      ready.sessions.sourceChanged();
      return;
    }
    const sessions = createSessionRegistry({
      source: () => ready!.source,
      timers: opts.timers ?? realTimers,
      askTimeoutMs: opts.askTimeoutMs ?? DEFAULT_ASK_TIMEOUT_MS,
      idleTimeoutMs: opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      maxSessions: opts.maxSessions ?? MAX_LIVE_SESSIONS,
      warn,
      events,
      mcpPool,
      ...(opts.engine !== undefined ? { engine: opts.engine } : {}),
      ...(opts.shared !== undefined ? { shared: opts.shared } : {}),
      ...(opts.fullDiffs ? { fullDiffs: true } : {}),
    });
    ready = { source, sessions };
  }

  if (opts.loaded !== undefined) use({ deps: opts.deps, loaded: opts.loaded });

  /** Never throws. */
  async function read(): Promise<void> {
    try {
      // From the shell's own environment: a variable merged earlier must not shadow its new value.
      const shellEnv = opts.deps.shellEnv ?? opts.deps.env;
      const env = await mergeHomeEnv(resolveHome(shellEnv, opts.deps.homedir ?? homedir()), shellEnv);
      const deps = { ...opts.deps, env, shellEnv };
      const loaded = await (opts.load ?? loadCliConfig)(deps);
      // A server that is closing must not get sessions that nothing would close.
      if (closed) return;
      use({ deps, loaded });
      problem = undefined;
    } catch (e) {
      // No config yet is a first run, not a config that cannot be used.
      problem = e instanceof Error && e.cause instanceof ConfigNotFoundError ? undefined : errorMessage(e);
    }
  }
  let reading = Promise.resolve();

  return {
    current: () => ready && { loaded: ready.source.loaded, sessions: ready.sessions },
    // One after another: an earlier, slower read must not replace what a later one found.
    reload: () => (reading = reading.then(read)),
    problem: () => problem,
    // A stream opened while closing would never be ended, and would hold the server open.
    events: () => (closed ? undefined : events),
    async close() {
      closed = true;
      await ready?.sessions.closeAll();
      await mcpPool.closeAll();
      // Last: its watchers hear that each session is gone.
      events.closeAll();
    },
  };
}
