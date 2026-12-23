// Persistent emergency stop store (F2-09). Fail-closed: a corrupt or unreadable file engages full stop.

import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { estopPath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";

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

export function writeEstopState(home: string, state: EstopState): void {
  atomicWriteFileSync(estopPath(home), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, forceMode: true, dirMode: 0o700 });
}

export function clearEstopState(home: string): void {
  const path = estopPath(home);
  if (existsSync(path)) unlinkSync(path);
}

/** Returns a denial reason when emergency stop blocks `toolName` (or `action`), else `undefined`. */
export function estopReasonFor(home: string, toolName: string, action?: string): string | undefined {
  const st = readEstopState(home);
  if (st.all) {
    return `Emergency stop is active (${st.reason ?? "all actions halted"}). Run \`karsa estop resume\` in a terminal to clear it.`;
  }
  if (st.network && (action === "web" || toolName === "web_fetch" || toolName === "web_search")) {
    return "Emergency stop (network) is active. Run `karsa estop resume` in a terminal to clear it.";
  }
  if (st.tools.includes(toolName)) {
    return `Emergency stop has frozen tool "${toolName}". Run \`karsa estop resume\` in a terminal to clear it.`;
  }
  return undefined;
}
