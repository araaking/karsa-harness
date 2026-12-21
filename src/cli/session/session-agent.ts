// Builds the main agent of a session from the parts the other session factories produced.

import type { Config, SessionModeName } from "../../config";
import { Agent, type ContextProvider, type Hooks, type SessionSink, type Tool } from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import type { MemorySession } from "../../memory";
import { errorMessage } from "../deps";
import type { CheckpointController } from "./session-checkpoints";
import type { CompactWith } from "./session-compaction";
import type { StoredSession } from "../store/session-store";

export interface MainAgentInputs {
  llm: LlmClient;
  model: string;
  system: string;
  compactWith?: CompactWith | undefined;
  tools: Tool[];
  sessionId: string;
  /** The session log. */
  sink: SessionSink;
  cwd: string;
  config: Config;
  contextWindow: number | undefined;
  mode: SessionModeName;
  /** True when the mode was chosen explicitly (flag/option), not taken from the config default. */
  explicitMode: boolean;
  gate: NonNullable<Hooks["beforeToolCall"]>;
  checkpoints?: CheckpointController | undefined;
  afterToolCall?: Hooks["afterToolCall"] | undefined;
  memory: MemorySession;
  providers: ContextProvider[];
  priceOverrides: PriceOverrides;
  now: () => number;
  onWarning: (message: string) => void;
  resume?: StoredSession | undefined;
  spendCheck?: Hooks["spendCheck"] | undefined;
}

export function buildMainAgent(i: MainAgentInputs): Agent {
  const { config, resume } = i;
  return new Agent({
    llm: i.llm,
    model: i.model,
    system: i.system,
    ...(i.compactWith ? { compactWith: i.compactWith } : {}),
    tools: i.tools,
    sessionId: i.sessionId,
    cwd: i.cwd,
    ...(config.llm.maxTokens !== undefined ? { maxTokens: config.llm.maxTokens } : {}),
    limits: {
      maxTurns: config.limits.maxTurns,
      ...(config.limits.maxCostUsd !== undefined ? { maxCostUsd: config.limits.maxCostUsd } : {}),
      ...(i.contextWindow !== undefined ? { contextWindow: i.contextWindow } : {}),
      ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
      ...(config.compaction?.prune !== undefined ? { prune: { enabled: config.compaction.prune } } : {}),
      ...(config.limits.loopGuard !== undefined ? { loopGuard: config.limits.loopGuard } : {}),
      // An explicitly chosen mode wins over the config: --mode standard means sequential
      // even when [limits] parallel_tools is on. Only the config default defers to it.
      parallelTools: i.mode === "parallel" ? true : i.explicitMode ? false : (config.limits.parallelTools ?? false),
    },
    hooks: {
      beforeToolCall: i.gate,
      ...(i.spendCheck ? { spendCheck: i.spendCheck } : {}),
      ...(i.checkpoints ? { onPromptStart: i.checkpoints.onPromptStart } : {}),
      ...(i.afterToolCall ? { afterToolCall: i.afterToolCall } : {}),
      ...(i.memory.flush
        ? {
            beforeCompaction: async (dropped, signal) => {
              const bounded = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
              await i.memory.flush!(dropped, bounded);
            },
          }
        : {}),
      onTurnEnd: (snapshot) => i.memory.onTurnEnd(snapshot),
    },
    contextProviders: i.providers,
    sink: i.sink,
    costOf: (m, usage) => costOf(m, usage, i.priceOverrides),
    now: i.now,
    onInternalError: (e) => i.onWarning(`internal error: ${errorMessage(e)}`),
    ...(resume
      ? {
          resume: {
            messages: resume.replay.messages,
            lastSeq: resume.replay.lastSeq,
            headerWritten: true,
            usage: {
              usage: resume.replay.usage,
              cost: resume.replay.cost,
              ...(resume.replay.lastCall ? { lastCall: resume.replay.lastCall } : {}),
              calls: resume.replay.calls,
            },
            ...(resume.replay.outputPaths !== undefined ? { outputPaths: resume.replay.outputPaths } : {}),
          },
        }
      : {}),
  });
}
