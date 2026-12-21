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
  private lastIsEstimate = false;
  private count = 0;
  private unpriced = 0;

  record(usage: Usage, cost: number | undefined): void {
    this.total = addUsage(this.total, usage);
    this.last = { ...usage };
    this.lastIsEstimate = false;
    this.count++;
    this.addCost(cost);
  }

  private addCost(cost: number | undefined): void {
    if (cost === undefined || !Number.isFinite(cost)) {
      this.costKnown = false;
      this.unpriced++;
    } else this.costSum += cost;
  }

  /**
   * A model call whose provider reported no usage: `estimatedInput` (an estimate of the context the
   * call used, never a measurement) becomes the "last call" for the context guard ONLY. The totals do
   * not include it and the cost becomes unknown (never 0).
   */
  recordMissing(estimatedInput: number): void {
    this.last = { input: Math.max(0, Math.ceil(estimatedInput)), output: 0, cacheRead: 0, cacheWrite: 0 };
    this.lastIsEstimate = true;
    this.count++;
    this.addCost(undefined);
  }

  /**
   * Adds usage spent by a CHILD agent (subagent) to the totals WITHOUT touching `last`:
   * the child's final call says nothing about this agent's context-window occupancy, so the
   * context guard must keep reading this agent's own last call. Cost knowledge follows record.
   */
  addExternal(usage: Usage, cost: number | undefined): void {
    this.total = addUsage(this.total, usage);
    this.count++;
    this.addCost(cost);
  }

  /**
   * Seeds the tracker from an earlier run of the same session (resume). `cost` is the known total,
   * or `undefined` when any earlier call's cost was unknown. Meant to be called before `record`.
   */
  restore(state: { usage: Usage; cost: number | undefined; lastCall?: Usage; calls: number }): void {
    this.total = { ...state.usage };
    this.last = state.lastCall ? { ...state.lastCall } : undefined;
    this.lastIsEstimate = false;
    this.count = state.calls;
    if (state.cost === undefined) {
      this.costKnown = false;
      this.costSum = 0;
    } else {
      this.costKnown = true;
      this.costSum = state.cost;
    }
  }

  get usage(): Usage {
    return { ...this.total };
  }

  /** Cumulative cost in USD; `undefined` when any call's cost was unknown. */
  get cost(): number | undefined {
    return this.costKnown ? this.costSum : undefined;
  }

  /** Cost of the calls that could be priced, even when another call's cost is unknown. */
  get knownCost(): number {
    return this.costSum;
  }

  /** How many calls of this process had no known cost (restored history is not counted). */
  get unpricedCalls(): number {
    return this.unpriced;
  }

  /** Usage of the most recent model call. */
  get lastCall(): Usage | undefined {
    return this.last ? { ...this.last } : undefined;
  }

  /** Whether `lastCall` is an estimate (the provider sent no usage for that call). */
  get lastCallEstimated(): boolean {
    return this.last !== undefined && this.lastIsEstimate;
  }

  get calls(): number {
    return this.count;
  }

  /**
   * Forgets the last call's usage (the cumulative totals stay). Used after a compaction: the
   * pre-compaction token count no longer describes what the window now holds, and the next
   * model call will report the new size.
   */
  clearLastCall(): void {
    this.last = undefined;
    this.lastIsEstimate = false;
  }
}
