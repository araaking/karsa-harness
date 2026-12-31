// Persistent emergency stop store (F2-09). Fail-closed: a corrupt or unreadable file engages full stop.

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { estopPath } from "../../config";
import { isMcpTool } from "../../permissions";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import type { Timers } from "../timers";

export interface EstopState {
  all: boolean;
  network: boolean;
  tools: string[];
  reason?: string;
  updatedAt: number;
}

const EMPTY_STATE: EstopState = { all: false, network: false, tools: [], updatedAt: 0 };

export function readEstopState(home: string): EstopState {
  const path = estopPath(home);
  if (!existsSync(path)) return { ...EMPTY_STATE, tools: [] };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { all: true, network: true, tools: [], reason: "estop state file is corrupt", updatedAt: Date.now() };
    }
    const r = raw as Record<string, unknown>;
    return {
      all: r.all === true,
      network: r.network === true,
      tools: Array.isArray(r.tools) ? r.tools.filter((t): t is string => typeof t === "string") : [],
      ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
      updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : 0,
    };
  } catch {
    // Fail-closed: corrupt/unreadable estop file blocks everything until cleared by a human.
    return { all: true, network: true, tools: [], reason: "estop state file is unreadable or corrupt", updatedAt: Date.now() };
  }
}

/** How often a running session looks for a stop. */
export const ESTOP_WATCH_MS = 500;

type EstopListener = (state: EstopState) => void;

/** One timer and one read for each state file, however many sessions of this process watch it. */
const watches = new Map<string, { listeners: Set<EstopListener>; stop: () => void }>();

/** As `realTimers`, of which this folder may take only the type. */
const unrefTimers: Pick<Timers, "every"> = {
  every(ms, fn) {
    const t = setInterval(fn, ms);
    t.unref?.();
    return () => clearInterval(t);
  },
};

/**
 * Hands `listener` the state of `home` every `ESTOP_WATCH_MS` until the returned function is called; the
 * last one to go stops the timer. The first look is the caller's own.
 */
export function watchEstop(home: string, listener: EstopListener, timers: Pick<Timers, "every"> = unrefTimers): () => void {
  const path = estopPath(home);
  let watch = watches.get(path);
  if (watch === undefined) {
    const listeners = new Set<EstopListener>();
    const stop = timers.every(ESTOP_WATCH_MS, () => {
      const state = readEstopState(home);
      for (const each of listeners) {
        try {
          each(state);
        } catch {
          // The others still have to see the stop.
        }
      }
    });
    watch = { listeners, stop };
    watches.set(path, watch);
  }
  const { listeners, stop } = watch;
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener) || listeners.size > 0) return;
    stop();
    watches.delete(path);
  };
}

export function writeEstopState(home: string, state: EstopState): void {
  atomicWriteFileSync(estopPath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, forceMode: true, dirMode: 0o700 });
}

export function clearEstopState(home: string): void {
  const path = estopPath(home);
  if (existsSync(path)) unlinkSync(path);
}

const RESUME = "Run `karsa estop resume` in your own terminal to clear it.";

export interface EstopCall {
  args?: unknown;
  /** Something cuts bash off from the network here (an OS sandbox). Without it a network stop refuses bash. */
  bashCut?: boolean;
  /** Tools answered by a server whose names do not say so (the memory server's). */
  serverTools?: ReadonlySet<string>;
}

/** What a network stop denies, and why. It fails closed: whatever may reach the network and cannot be cut off. */
function networkDenial(toolName: string, action: string | undefined, call: EstopCall): string | undefined {
  if (action === "web" || toolName === "web_fetch" || toolName === "web_search") {
    return `Emergency stop (network) is active. ${RESUME}`;
  }
  if (isMcpTool(toolName) || call.serverTools?.has(toolName)) {
    return `Emergency stop (network) is active: MCP tool calls are denied, since a server can reach the network. ${RESUME}`;
  }
  if (toolName === "skill_manage" && (call.args as { action?: unknown } | null | undefined)?.action === "import_url") {
    return `Emergency stop (network) is active: a skill is not imported from a URL. ${RESUME}`;
  }
  if ((toolName === "bash" || action === "bash") && call.bashCut !== true) {
    return `Emergency stop (network) is active and bash cannot be cut off from the network (there is no OS sandbox such as bubblewrap / sandbox-exec, or the shell runs on the client), so bash is refused. ${RESUME}`;
  }
  return undefined;
}

/** Returns a denial reason when emergency stop blocks `toolName` (or `action`), else `undefined`. */
export function estopReasonFor(home: string, toolName: string, action?: string, call: EstopCall = {}): string | undefined {
  const st = readEstopState(home);
  if (st.all) {
    return `Emergency stop is active (${st.reason ?? "all actions halted"}). Run \`karsa estop resume\` in a terminal to clear it.`;
  }
  const offline = st.network ? networkDenial(toolName, action, call) : undefined;
  if (offline !== undefined) return offline;
  if (st.tools.includes(toolName)) {
    return `Emergency stop has frozen tool "${toolName}". Run \`karsa estop resume\` in a terminal to clear it.`;
  }
  return undefined;
}
