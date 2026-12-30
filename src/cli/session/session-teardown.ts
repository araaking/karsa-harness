// How a session closes: children first, then the shell, the MCP servers, memory, the agent and its
// log, and last the checkpoints, the spend ledger and the spill files.

import type { Agent } from "../../core";
import type { MemorySession } from "../../memory";
import { errorMessage } from "../deps";
import type { ChildPool } from "./child-pool";
import type { CheckpointController } from "./session-checkpoints";
import type { SessionShell } from "./session-shell";

const POOL_WAIT_MS = 2_000;

export interface SessionStopInputs {
  lifecycle: { stopped: boolean };
  pool: ChildPool | undefined;
  shell: SessionShell | undefined;
  stopMcp: () => Promise<void>;
  memory: MemorySession;
  agent: Agent;
  checkpoints: CheckpointController | undefined;
  flushSpend: () => Promise<void>;
  /** Stops passing on warnings about failed native kernels. */
  ignoreKernels: () => void;
  capSpill: () => void;
  onWarning: (message: string) => void;
}

/** `Session.stop`: safe to call more than once; never throws. */
export function createSessionStop(i: SessionStopInputs): () => Promise<void> {
  return async () => {
    if (i.lifecycle.stopped) return;
    i.lifecycle.stopped = true;
    if (i.pool) {
      i.pool.stopAll();
      let poolTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        i.pool.wait().catch(() => {}),
        new Promise<void>((r) => {
          poolTimer = setTimeout(r, POOL_WAIT_MS);
          (poolTimer as { unref?: () => void }).unref?.();
        }),
      ]);
      clearTimeout(poolTimer);
    }
    await i.shell?.close();
    await i.stopMcp();
    try {
      await i.memory.stop();
    } catch (e) {
      i.onWarning(`memory stop failed: ${errorMessage(e)}`);
    }
    await i.agent.close();
    await i.checkpoints?.settle();
    await i.flushSpend();
    i.capSpill();
    i.ignoreKernels();
  };
}
