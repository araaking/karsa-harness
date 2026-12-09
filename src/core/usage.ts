import type { Usage } from "../llm/types";

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

/** Tokens occupying the context window for one model call. */
export function contextTokens(u: Usage): number {
  return u.input + u.cacheRead + u.cacheWrite;
}

/**
 * Accumulates usage and cost across model calls. If the cost of ANY call is unknown the
 * total cost is `undefined` (never 0).
 */
export class UsageTracker {
  private total = emptyUsage();
  private costSum = 0;
  private costKnown = true;
  private last: Usage | undefined;
  private count = 0;

  record(usage: Usage, cost: number | undefined): void {
    this.total = addUsage(this.total, usage);
    this.last = { ...usage };
    this.count++;
    if (cost === undefined || !Number.isFinite(cost)) this.costKnown = false;
    else this.costSum += cost;
  }

  get usage(): Usage {
    return { ...this.total };
  }

  /** Cumulative cost in USD; `undefined` when any call's cost was unknown. */
  get cost(): number | undefined {
    return this.costKnown ? this.costSum : undefined;
  }

  /** Usage of the most recent model call. */
  get lastCall(): Usage | undefined {
    return this.last ? { ...this.last } : undefined;
  }

  get calls(): number {
    return this.count;
  }
}
