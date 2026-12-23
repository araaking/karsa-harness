// The loop's guards (turns, cost, context window, wall-clock, total tokens) and the status line.

import type { Usage } from "../llm/types";
import type { LoopEnv, LoopOutcome } from "./loop-env";
import { CONTEXT_LIMIT_FRACTION } from "./loop-env";
import { contextTokens } from "./usage";

const DEFAULT_WRAP_UP_AT = 0.8;

/** Active elapsed ms for this prompt, excluding time paused while waiting on the user. */
export function activeElapsedMs(env: LoopEnv, startedAt: number): number {
  return Math.max(0, env.now() - startedAt - (env.pausedMs ?? 0));
}

/**
 * Every token of a call: input, output, and what was read from or written to the prompt cache. The
 * token budget counts them all (a provider reports cached tokens apart from `input`); what they cost is
 * `max_cost_usd`'s business.
 */
export function allTokens(u: Usage): number {
  return u.input + u.output + u.cacheRead + u.cacheWrite;
}

/** Tokens consumed during this prompt, by the model calls and whatever was delegated. */
export function promptTotalTokens(env: LoopEnv): number {
  return Math.max(0, allTokens(env.usage.usage) - (env.promptTokensStart ?? 0));
}

function shouldWrapUp(env: LoopEnv, startedAt: number): string | undefined {
  if (env.wrapUpSent) return undefined;
  const fraction = env.limits.wrapUpAt ?? DEFAULT_WRAP_UP_AT;
  if (env.limits.maxWallS !== undefined && env.limits.maxWallS > 0) {
    const elapsedS = activeElapsedMs(env, startedAt) / 1000;
    if (elapsedS >= env.limits.maxWallS * fraction && elapsedS < env.limits.maxWallS) {
      env.wrapUpSent = true;
      return `time budget is at ${Math.round((elapsedS / env.limits.maxWallS) * 100)}% — wrap up and summarize now`;
    }
  }
  if (env.limits.maxTotalTokens !== undefined && env.limits.maxTotalTokens > 0) {
    const spent = promptTotalTokens(env);
    if (spent >= env.limits.maxTotalTokens * fraction && spent < env.limits.maxTotalTokens) {
      env.wrapUpSent = true;
      return `token budget is at ${Math.round((spent / env.limits.maxTotalTokens) * 100)}% — wrap up and summarize now`;
    }
  }
  return undefined;
}

/**
 * One line of budget facts for the model (turn, context use, cost, elapsed, optional wrap-up), or
 * undefined when there is nothing honest to report yet. Ephemeral (`LlmRequest.trailer`).
 */
export function makeStatusLine(env: LoopEnv, modelCalls: number, startedAt: number): string | undefined {
  const last = env.usage.lastCall;
  const wrapUp = shouldWrapUp(env, startedAt);
  if (!last && wrapUp === undefined) return undefined;
  const parts: string[] = [`turn ${modelCalls}/${env.limits.maxTurns}`];
  if (last) {
    const used = contextTokens(last);
    if (env.usage.lastCallEstimated) {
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
  }
  if (env.usage.cost !== undefined) parts.push(`cost so far $${env.usage.cost.toFixed(4)}`);
  const elapsedS = Math.max(0, Math.round(activeElapsedMs(env, startedAt) / 1000));
  parts.push(`elapsed ${elapsedS}s`);
  if (env.limits.maxWallS !== undefined) {
    const left = Math.max(0, Math.round(env.limits.maxWallS - elapsedS));
    parts.push(`${left}s left`);
  }
  if (wrapUp !== undefined) parts.push(`NOTICE: ${wrapUp}`);
  return `[karsa status: ${parts.join(", ")}]`;
}

export function checkGuards(env: LoopEnv, modelCalls: number): LoopOutcome | undefined {
  const { limits, usage } = env;
  const overCap = env.spendCheck?.();
  if (overCap !== undefined) return { stopReason: "error", detail: "spend_cap", error: overCap };
  if (modelCalls >= limits.maxTurns) return { stopReason: "max_turn_requests" };
  if (limits.maxWallS !== undefined && limits.maxWallS > 0 && env.promptStartedAt !== undefined) {
    const elapsedS = activeElapsedMs(env, env.promptStartedAt) / 1000;
    if (elapsedS >= limits.maxWallS) {
      return {
        stopReason: "max_turn_requests",
        detail: "max_wall",
        error: `Stopped: wall-clock limit of ${limits.maxWallS}s reached.`,
      };
    }
  }
  if (limits.maxTotalTokens !== undefined && limits.maxTotalTokens > 0) {
    const spent = promptTotalTokens(env);
    if (spent >= limits.maxTotalTokens) {
      const est = usage.lastCallEstimated ? " (estimated)" : "";
      return {
        stopReason: "max_turn_requests",
        detail: "max_total_tokens",
        error: `Stopped: token budget of ${limits.maxTotalTokens} tokens reached (${spent} used${est}).`,
      };
    }
  }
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
