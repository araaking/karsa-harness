// Builds the main agent of a session from the parts the other session factories produced.

import type { Config, SessionModeName } from "../../config";
import { Agent, type CompiledStreamRule, type ContextProvider, type Hooks, type SecretRedactor, type SessionSink, type Tool } from "../../core";
import { costOf, type LlmClient, type PriceOverrides } from "../../llm";
import type { MemorySession } from "../../memory";
import { errorMessage } from "../deps";
import type { CheckpointController } from "./session-checkpoints";
import type { CompactWith } from "./session-compaction";
import { modelLimits } from "./model-switch";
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
  beforeStop?: Hooks["beforeStop"] | undefined;
  /** Optional extra hook run before compaction drops older messages (e.g. `reviewer.flush`). */
  beforeCompaction?: Hooks["beforeCompaction"] | undefined;
  /** How long each pre-compaction step may take before it is aborted. */
  flushTimeoutMs?: number | undefined;
  onSessionStart?: Hooks["onSessionStart"] | undefined;
  redactor?: SecretRedactor | undefined;
  streamRules?: CompiledStreamRule[] | undefined;
  maxWallS?: number | undefined;
}

const FLUSH_TIMEOUT_MS = 20_000;

export function buildMainAgent(i: MainAgentInputs): Agent {
  const { config, resume } = i;
  // The limits of the model this session runs on, which `--model` may make another than the main one.
  const limits = modelLimits(config, i.model);
  return new Agent({
    llm: i.llm,
    model: i.model,
    system: i.system,
    ...(i.compactWith ? { compactWith: i.compactWith } : {}),
    tools: i.tools,
    sessionId: i.sessionId,
    cwd: i.cwd,
    ...(limits.maxTokens !== undefined ? { maxTokens: limits.maxTokens } : {}),
    limits: {
      maxTurns: config.limits.maxTurns,
      ...(config.limits.maxCostUsd !== undefined ? { maxCostUsd: config.limits.maxCostUsd } : {}),
      ...(i.contextWindow !== undefined ? { contextWindow: i.contextWindow } : {}),
      ...(config.compaction !== undefined ? { compaction: { ...config.compaction } } : {}),
      ...(config.compaction?.prune !== undefined ? { prune: { enabled: config.compaction.prune } } : {}),
      ...(config.limits.loopGuard !== undefined ? { loopGuard: config.limits.loopGuard } : {}),
      ...(config.limits.toolConcurrency !== undefined ? { toolConcurrency: config.limits.toolConcurrency } : {}),
      ...(config.limits.maxParallel !== undefined ? { maxParallel: config.limits.maxParallel } : {}),
      ...(config.limits.lengthContinuations !== undefined ? { lengthContinuations: config.limits.lengthContinuations } : {}),
      ...(config.limits.repetitionGuard !== undefined ? { repetitionGuard: config.limits.repetitionGuard } : {}),
      ...(i.maxWallS !== undefined ? { maxWallS: i.maxWallS } : config.limits.maxWallS !== undefined ? { maxWallS: config.limits.maxWallS } : {}),
      ...(config.limits.maxTotalTokens !== undefined ? { maxTotalTokens: config.limits.maxTotalTokens } : {}),
      ...(config.limits.wrapUpAt !== undefined ? { wrapUpAt: config.limits.wrapUpAt } : {}),
      // An explicitly chosen mode wins over the config: --mode standard means sequential
      // even when [limits] parallel_tools is on. Only the config default defers to it.
      parallelTools: i.mode === "parallel" ? true : i.explicitMode ? false : (config.limits.parallelTools ?? false),
    },
    ...(limits.effort !== undefined ? { effort: limits.effort } : {}),
    ...(i.redactor ? { redactor: i.redactor } : {}),
    ...(i.streamRules && i.streamRules.length > 0 ? { streamRules: i.streamRules } : {}),
    hooks: {
      ...(i.onSessionStart ? { onSessionStart: i.onSessionStart } : {}),
      beforeToolCall: i.gate,
      ...(i.spendCheck ? { spendCheck: i.spendCheck } : {}),
      ...(i.beforeStop ? { beforeStop: i.beforeStop } : {}),
      ...(i.checkpoints ? { onPromptStart: i.checkpoints.onPromptStart } : {}),
      ...(i.afterToolCall ? { afterToolCall: i.afterToolCall } : {}),
      ...(i.memory.flush || i.beforeCompaction
        ? {
            beforeCompaction: async (dropped, signal) => {
              if (i.memory.flush) {
                const bounded = AbortSignal.any([signal, AbortSignal.timeout(i.flushTimeoutMs ?? FLUSH_TIMEOUT_MS)]);
                try {
                  await i.memory.flush(dropped, bounded);
                } catch (err) {
                  i.onWarning(`memory flush before compaction failed: ${errorMessage(err)}`);
                }
              }
              if (i.beforeCompaction) {
                const bounded = AbortSignal.any([signal, AbortSignal.timeout(i.flushTimeoutMs ?? FLUSH_TIMEOUT_MS)]);
                try {
                  await i.beforeCompaction(dropped, bounded);
                } catch (err) {
                  i.onWarning(`pre-compaction hook failed: ${errorMessage(err)}`);
                }
              }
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
