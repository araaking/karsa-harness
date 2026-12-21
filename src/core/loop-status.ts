// The loop's guards (turns, cost, context window) and the status line the model reads.

import type { LoopEnv, LoopOutcome } from "./loop-env";
import { CONTEXT_LIMIT_FRACTION } from "./loop-env";
import { contextTokens } from "./usage";

/**
 * One line of budget facts for the model (turn, context use, cost, elapsed), or undefined when
 * there is nothing honest to report yet. Ephemeral by design: it travels as `LlmRequest.trailer`
 * (never inside the messages), so history, the log, replay and the prompt-cache prefix never see it.
 */
export function makeStatusLine(env: LoopEnv, modelCalls: number, startedAt: number): string | undefined {
  const last = env.usage.lastCall;
  if (!last) return undefined;
  const parts: string[] = [`turn ${modelCalls}/${env.limits.maxTurns}`];
  const used = contextTokens(last);
  if (env.usage.lastCallEstimated) {
    // The provider sent no usage: the number is chars/4 of what was sent, say so.
    if (env.limits.contextWindow !== undefined) {
      const pct = Math.round((used / env.limits.contextWindow) * 100);
      parts.push(`context ~${pct}% used (~${used}/${env.limits.contextWindow} tokens, estimated)`);
    } else {
      parts.push(`context ~${used} tokens (estimated)`);
    }
  } else if (env.limits.contextWindow !== undefined) {
    const pct = Math.round((used / env.limits.contextWindow) * 100);
    parts.push(`context ${pct}% used (${used}/${env.limits.contextWindow} tokens)`);
  } else {
    parts.push(`context ~${used} tokens on the last call`);
  }
  if (env.usage.cost !== undefined) parts.push(`cost so far $${env.usage.cost.toFixed(4)}`);
  const elapsed = Math.max(0, Math.round((env.now() - startedAt) / 1000));
  parts.push(`elapsed ${elapsed}s`);
  return `[karsa status: ${parts.join(", ")}]`;
}

export function checkGuards(env: LoopEnv, modelCalls: number): LoopOutcome | undefined {
  const { limits, usage } = env;
  const overCap = env.spendCheck?.();
  if (overCap !== undefined) return { stopReason: "error", detail: "spend_cap", error: overCap };
  if (modelCalls >= limits.maxTurns) return { stopReason: "max_turn_requests" };
  const cost = usage.cost;
  if (limits.maxCostUsd !== undefined && cost !== undefined && cost >= limits.maxCostUsd) {
    return { stopReason: "max_turn_requests", detail: "max_cost" };
  }
  const last = usage.lastCall;
  const fraction = limits.compaction?.thresholdFraction ?? CONTEXT_LIMIT_FRACTION;
  if (
    limits.contextWindow !== undefined &&
    last !== undefined &&
    contextTokens(last) >= limits.contextWindow * fraction
  ) {
    return { stopReason: "max_tokens", detail: "context_limit" };
  }
  return undefined;
}
