// The sub-agent tools and pool of a session. They exist before the gate (so they are known tools);
// the runner is wired after the gate and the system prompt exist.

import type { SubagentConfig } from "../../config";
import type { Agent, Tool } from "../../core";
import { errorMessage } from "../deps";
import { loadAgentProfiles } from "./agent-profiles";
import { createChildPool, createSubagentStatusTool, type ChildPool, type PoolRunResult } from "./child-pool";
import { createSubagentTool, type RunSubagent } from "./subagent";

export interface DelegationInputs {
  config: SubagentConfig;
  /** Where agent profiles are read from, to know whether `agent` is worth offering. */
  profiles: { home: string; cwd: string; trusted: boolean };
  /** The main agent, once built: a finished background child wakes it. */
  agent: () => Agent | undefined;
  /** True once the session is closing: nothing is woken then. */
  stopped: () => boolean;
  onWarning: (message: string) => void;
}

export interface SessionDelegation {
  pool: ChildPool | undefined;
  subagentTool: Tool | undefined;
  statusTools: Tool[];
  wire(run: RunSubagent): void;
}

export function createSessionDelegation(i: DelegationInputs): SessionDelegation {
  const { config, onWarning } = i;
  let runSubagentImpl: RunSubagent | undefined;
  const pool: ChildPool | undefined = config.enabled
    ? createChildPool({
        ...(config.maxRunning !== undefined ? { maxRunning: config.maxRunning } : {}),
        ...(config.maxQueued !== undefined ? { maxQueued: config.maxQueued } : {}),
        ...(config.maxWakes !== undefined ? { maxWakes: config.maxWakes } : {}),
        runTask: async (job): Promise<PoolRunResult> => {
          if (!runSubagentImpl) throw new Error("the subagent runner is not wired yet");
          const out = await runSubagentImpl(job.prompt, job.signal, {
            ...(job.kind !== undefined ? { kind: job.kind } : {}),
            ...(job.agent !== undefined ? { agent: job.agent } : {}),
            ...(job.background ? { background: true } : {}),
            ...(job.onSteer ? { onSteer: job.onSteer } : {}),
          });
          return {
            text: out.text,
            stopReason: out.stopReason,
            ...(out.costUsd !== undefined ? { costUsd: out.costUsd } : {}),
            ...(out.resumeId !== undefined ? { resumeId: out.resumeId } : {}),
          };
        },
        onWake(summary) {
          if (i.stopped()) return;
          const a = i.agent();
          if (!a) return;
          void a
            .followUp(`[subagent mailbox] ${summary}\nUse subagent_status (action="wait") to read the result.`)
            .catch((e) => onWarning(`background subagent wake failed: ${errorMessage(e)}`));
        },
      })
    : undefined;
  const hasProfiles = config.enabled && [...loadAgentProfiles(i.profiles).values()].some((p) => p.error === undefined);
  const subagentTool = config.enabled
    ? createSubagentTool(
        (prompt, signal, callOpts) =>
          runSubagentImpl
            ? runSubagentImpl(prompt, signal, callOpts)
            : Promise.reject(new Error("the subagent runner is not wired yet")),
        {
          ...(pool ? { pool } : {}),
          allowBatch: config.batch === true,
          allowBackground: config.background === true,
          allowResume: config.persist !== false,
          allowAgent: hasProfiles,
          allowIsolation: config.worktree === true,
        },
      )
    : undefined;
  const statusTools: Tool[] = pool && config.background === true ? [createSubagentStatusTool(pool)] : [];
  return {
    pool,
    subagentTool,
    statusTools,
    wire(run) {
      runSubagentImpl = run;
    },
  };
}
