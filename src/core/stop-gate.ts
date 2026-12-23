// Stop-gate chain composer (F1-05): checks injected gates sequentially when the model stops normally.
// Core knows nothing about todos or verify commands; the wiring layer supplies the individual checks.

import type { Hooks } from "./hooks";

export interface StopGateInfo {
  nudges: number;
  toolCallsSinceNudge: number;
}

export type StopGateCheck = (info: StopGateInfo) => Promise<string | undefined>;

export interface StopGateChainOptions {
  maxNudges: number;
  checks: readonly StopGateCheck[];
  /** When true (e.g. plan mode), skips every stop gate. */
  isSkipped?: () => boolean;
}

/** Composes ordered stop gates into a single `Hooks.beforeStop` callback with a shared cap. */
export function createStopGateChain(opts: StopGateChainOptions): NonNullable<Hooks["beforeStop"]> {
  return async (info) => {
    if (opts.maxNudges <= 0 || opts.checks.length === 0) return undefined;
    if (info.nudges >= opts.maxNudges) return undefined;
    if (info.nudges > 0 && info.toolCallsSinceNudge === 0) return undefined;
    if (opts.isSkipped?.()) return undefined;
    for (const check of opts.checks) {
      const msg = await check(info);
      if (msg !== undefined && msg.trim() !== "") return msg;
    }
    return undefined;
  };
}
