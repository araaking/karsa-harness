// The stop gate of a session (F1-05, `[stop_gate]`): what keeps the model going when it says it is done.
// Off by default (K7). The loop itself decides when the gate may be asked at all.

import type { StopGateConfig } from "../../config";
import { createStopGateChain, type Hooks, type Message, type StopGateCheck } from "../../core";
import { todoEntriesFromMessages } from "../../tools";

export interface StopGateInputs {
  config: StopGateConfig | undefined;
  /** The main agent's history. */
  messages: () => readonly Message[];
  /** The verify check that last failed, if any (`VerifyHooks.lastFailure`). */
  verifyFailure?: (() => string | undefined) | undefined;
  /** The user's own `stop` hooks. */
  userStop?: StopGateCheck | undefined;
  isPlanMode: () => boolean;
}

function todoCheck(messages: StopGateInputs["messages"]): StopGateCheck {
  return async () => {
    const entries = todoEntriesFromMessages(messages()) ?? [];
    const open = entries.filter((e) => e.status === "pending" || e.status === "in_progress").length;
    if (open === 0) return undefined;
    return `[stop-gate: ${open} open todo item${open === 1 ? "" : "s"} remain; complete them or update todo status before finishing.]`;
  };
}

/** Only after tool calls: an answer that did no work is not a claim that the work is done. */
function verifyCheck(failure: () => string | undefined): StopGateCheck {
  return async ({ toolCallsSinceNudge }) => {
    const failed = toolCallsSinceNudge > 0 ? failure() : undefined;
    if (failed === undefined) return undefined;
    return `[stop-gate: the last verify run failed. Fix it before finishing, or say why it cannot be fixed.]\n${failed}`;
  };
}

export function buildStopGate(i: StopGateInputs): Hooks["beforeStop"] | undefined {
  const checks: StopGateCheck[] = [];
  if (i.config?.todos) checks.push(todoCheck(i.messages));
  if (i.config?.verify === "failed" && i.verifyFailure) checks.push(verifyCheck(i.verifyFailure));
  if (i.userStop) checks.push(i.userStop);
  if (checks.length === 0) return undefined;
  return createStopGateChain({ maxNudges: i.config?.maxNudges ?? 2, checks, isSkipped: i.isPlanMode });
}
