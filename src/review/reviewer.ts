// The background reviewer: after a prompt ends it may run a separate agent over a digest of the
// conversation, to save what is worth keeping. One review at a time; a new user prompt cancels it.
// The agent factory, the tools and the gate come from the caller (cli); this file knows none of them.

import type { AgentEvent, PromptResult, ReviewRunData, StopReason } from "../core";
import { addUsage, emptyUsage } from "../core";
import type { Message, Usage } from "../llm/types";
import { errorMessage } from "../shared/errors";
import { digestHistory, DIGEST_TAIL } from "./digest";
import { Nudges, type ReviewKind } from "./nudge";
import { buildReviewPrompt } from "./prompts";

/** The main agent, as far as the reviewer needs it. `Agent` satisfies it. */
export interface ReviewSource {
  subscribe(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  readonly messages: readonly Message[];
  logReview(data: ReviewRunData): Promise<void>;
}

/** The review agent, as far as the reviewer needs it. `Agent` satisfies it. */
export interface ReviewAgent {
  prompt(text: string): Promise<PromptResult>;
  abort(): void;
  subscribe(listener: (event: AgentEvent) => void | Promise<void>): () => void;
  readonly usage: Usage;
  readonly cost: number | undefined;
  /** Closes the review's log. */
  close?(): Promise<void>;
}

export interface ReviewRun {
  agent: ReviewAgent;
  /** Where the review's own log is written (recorded in the main log). */
  logPath: string;
  /** The tools the review agent has, named in its prompt. */
  toolNames: string[];
  /** Whether a pre-curate snapshot was taken (curator prompt adjusts its guidance accordingly). */
  snapshotTaken?: boolean;
}

export interface ReviewRequest {
  kind: ReviewKind;
  /** 1, 2, ... within the session. */
  index: number;
  /** A digest of the main conversation that starts with a user message and has no orphan tool result. */
  history: Message[];
}

export interface ReviewOutcome {
  kind: ReviewKind;
  reason: StopReason;
  /** Labels of the successful calls that saved something. */
  saved: string[];
  /** Names of all tool calls the review made. */
  toolCalls: string[];
  /** Cost of this review; `undefined` when unknown. */
  costUsd: number | undefined;
  error?: string;
}

export interface ReviewerOptions {
  source: ReviewSource;
  /** Builds the review agent for one run. May throw; that is reported as a failed review. */
  createRun(request: ReviewRequest): ReviewRun;
  memoryPossible: boolean;
  skillPossible: boolean;
  memoryInterval: number;
  skillInterval: number;
  /**
   * Every Nth skill review is a curator run instead (consolidate/merge/prune the library).
   * 0 or absent turns the curator off; existing callers keep their old behaviour.
   */
  curatorInterval?: number;
  /** Label of a successful tool call that saved something (for example "skill_manage create foo"); `undefined` for a read. */
  labelSave(toolName: string, args: unknown): string | undefined;
  /** Whether a tool of the MAIN agent saves to memory or to a skill, so its nudge counter starts over. */
  saveKind?(toolName: string): "memory" | "skill" | undefined;
  /** Called once per finished review (also a cancelled or failed one). */
  onOutcome(outcome: ReviewOutcome): void;
  /** Number of the last review log that already exists, so numbering continues. Default 0. */
  startIndex?: number;
  /** Tool calls whose result the review is not shown (see `DigestOptions.omitResult`). */
  omitResult?: (tool: string, args: unknown) => boolean;
  /** Messages the digest keeps. Default 24. */
  tail?: number;
  /** A due review starts after this long without a new prompt; 0 starts it at once. Default 25 s. */
  idleMs?: number;
  /** Timer seam: runs `fn` after `ms` and returns a cancel function. Default `setTimeout`. */
  setTimer?(fn: () => void, ms: number): () => void;
  /** Called when a review fails to start or throws; for a warning line. */
  onInternalError?(err: unknown): void;
}

export type FinishResult = "none" | "done" | "timeout" | "skipped";

export interface FinishOptions {
  /** How long to wait for the review. */
  timeoutMs: number;
  /** Aborting this skips the wait (Ctrl+C); the review is cancelled. */
  skip?: AbortSignal;
  /** Called once, when there is a review to wait for. */
  onWait?(): void;
}

export interface Reviewer {
  /** At least one kind of review can run. */
  readonly available: boolean;
  readonly running: boolean;
  /** Review work done so far (cost is `undefined` when any review's cost was unknown). */
  readonly totals: { runs: number; usage: Usage; cost: number | undefined };
  /** Runs one last review if enough happened since the previous one, and waits for it (or for the one running). */
  finish(options: FinishOptions): Promise<FinishResult>;
  /** Runs a bounded pre-compaction memory flush review over `dropped` messages (F2-12). */
  flush?(dropped: readonly Message[], signal?: AbortSignal): Promise<ReviewOutcome | undefined>;
  /** Stops listening and cancels a running review. */
  dispose(): void;
}

interface Current {
  kind: ReviewKind;
  run: ReviewRun | undefined;
  done: Promise<void>;
  cancelled: boolean;
}

const defaultTimer = (fn: () => void, ms: number): (() => void) => {
  const id = setTimeout(fn, ms);
  return () => clearTimeout(id);
};

export const REVIEW_IDLE_MS = 25_000;
/** The exit review needs at least this many prompts, or this many tool calls, since the last review. */
const EXIT_MIN_PROMPTS = 3;
const EXIT_MIN_TOOL_CALLS = 5;

/** How long a cancelled review gets to wind down before `finish` stops waiting for it. */
const CANCEL_GRACE_MS = 2000;

export function createReviewer(options: ReviewerOptions): Reviewer {
  const nudges = new Nudges({
    memoryInterval: options.memoryInterval,
    skillInterval: options.skillInterval,
    memoryPossible: options.memoryPossible,
    skillPossible: options.skillPossible,
  });
  const setTimer = options.setTimer ?? defaultTimer;
  let current: Current | undefined;
  let index = options.startIndex ?? 0;
  let toolIterations = 0;
  /** Skill-ish reviews that finished (skill, combined, curate); drives the curator cadence. */
  let skillRuns = 0;
  /** `end_turn` prompts and tool calls since the last review that was not cancelled. */
  let sinceReview = 0;
  let toolsSinceReview = 0;
  const idleMs = options.idleMs ?? REVIEW_IDLE_MS;
  let cancelIdle: (() => void) | undefined;
  let disposed = false;
  const totals = { runs: 0, usage: emptyUsage(), cost: 0 as number | undefined };

  const internalError = (err: unknown): void => {
    try {
      options.onInternalError?.(err);
    } catch {
      // a reporting problem must never break the conversation
    }
  };

  async function execute(
    kind: ReviewKind,
    history: Message[],
    fence: string,
    cur: Current,
    consumed: { prompts: number; tools: number },
  ): Promise<ReviewOutcome> {
    const toolCalls: string[] = [];
    const saved: string[] = [];
    let result: PromptResult;
    let usage: Usage | undefined;
    let cost: number | undefined;
    let logPath = "";
    try {
      const run = options.createRun({ kind, index: ++index, history });
      cur.run = run;
      logPath = run.logPath;
      const args = new Map<string, unknown>();
      const names = new Map<string, string>();
      const off = run.agent.subscribe((event) => {
        if (event.type === "tool_execution_start") {
          args.set(event.toolCallId, event.args);
          names.set(event.toolCallId, event.toolName);
          toolCalls.push(event.toolName);
        } else if (event.type === "tool_execution_end" && !event.isError) {
          const label = options.labelSave(event.toolName, args.get(event.toolCallId));
          if (label !== undefined) saved.push(label);
        }
      });
      if (cur.cancelled) {
        // Cancelled while the agent was being built: never start it.
        off();
        result = { stopReason: "cancelled" };
      } else {
        try {
          result = await run.agent.prompt(
            buildReviewPrompt(kind, run.toolNames, { snapshotTaken: run.snapshotTaken ?? true, fence }),
          );
        } catch (e) {
          result = { stopReason: "error", error: errorMessage(e) };
        } finally {
          off();
        }
      }
      usage = run.agent.usage;
      cost = run.agent.cost;
      await run.agent.close?.().catch(internalError);
    } catch (e) {
      internalError(e);
      result = { stopReason: "error", error: errorMessage(e) };
    }

    if (cur.cancelled || result.stopReason === "cancelled") {
      // Nothing was concluded, so it still counts for the exit review. The nudge counters stay
      // consumed: the next attempt comes after the normal interval, not after every prompt.
      sinceReview += consumed.prompts;
      toolsSinceReview += consumed.tools;
    } else if (kind === "skill" || kind === "combined" || kind === "curate") {
      skillRuns++;
    }
    totals.runs++;
    if (usage) totals.usage = addUsage(totals.usage, usage);
    if (cost === undefined) totals.cost = undefined;
    else if (totals.cost !== undefined) totals.cost += cost;

    const outcome: ReviewOutcome = {
      kind,
      reason: result.stopReason,
      saved,
      toolCalls,
      costUsd: cost,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
    try {
      await options.source.logReview({
        kind,
        reason: result.stopReason,
        toolCalls,
        saved,
        logPath,
        ...(cost !== undefined ? { costUsd: cost } : {}),
      });
    } catch (e) {
      internalError(e);
    }
    try {
      options.onOutcome(outcome);
    } catch (e) {
      internalError(e);
    }
    return outcome;
  }

  /** Starts a review of `kind` unless one is already running. */
  function start(kind: ReviewKind): Current | undefined {
    if (current || disposed) return undefined;
    nudges.consume(kind);
    const consumed = { prompts: sinceReview, tools: toolsSinceReview };
    sinceReview = 0;
    toolsSinceReview = 0;
    // Every Nth skill review becomes a curator run over the whole library. A `combined` run
    // counts as a skill review for the cadence AND can convert: with the default equal intervals
    // both counters come due together, so skill-only runs may never occur on their own — gating
    // conversion on kind === "skill" alone would starve the curator forever.
    const curatorInterval = options.curatorInterval ?? 0;
    const runKind: ReviewKind =
      (kind === "skill" || kind === "combined") && curatorInterval > 0 && (skillRuns + 1) % curatorInterval === 0
        ? "curate"
        : kind;
    const fence = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const history = digestHistory(options.source.messages, { tail: options.tail ?? DIGEST_TAIL, fence, omitResult: options.omitResult });
    const cur: Current = { kind: runKind, run: undefined, done: Promise.resolve(), cancelled: false };
    current = cur;
    // `execute` guards its own work, but bookkeeping after the guarded block can still throw
    // (a malformed usage object, for one); nothing may escape as an unhandled rejection.
    cur.done = execute(runKind, history, fence, cur, consumed)
      .then(() => undefined, internalError)
      .finally(() => {
        if (current === cur) current = undefined;
      });
    return cur;
  }

  function cancelCurrent(): void {
    if (!current) return;
    current.cancelled = true;
    try {
      current.run?.agent.abort();
    } catch (e) {
      internalError(e);
    }
  }

  function disarm(): void {
    cancelIdle?.();
    cancelIdle = undefined;
  }

  function startDue(): void {
    cancelIdle = undefined;
    const kind = nudges.dueKind();
    if (kind) start(kind);
  }

  const off = options.source.subscribe((event) => {
    switch (event.type) {
      case "agent_start":
        // A new user prompt always wins over a review.
        disarm();
        cancelCurrent();
        toolIterations = 0;
        break;
      case "turn_end":
        if (event.message.role === "assistant" && event.message.content.some((c) => c.type === "tool_call")) {
          toolIterations++;
        }
        break;
      case "tool_execution_end": {
        toolsSinceReview++;
        const kind = event.isError ? undefined : options.saveKind?.(event.toolName);
        if (kind) nudges.noteSaved(kind);
        break;
      }
      case "agent_end": {
        nudges.promptEnded({ stopReason: event.stopReason, toolIterations });
        if (event.stopReason === "end_turn") sinceReview++;
        disarm();
        if (!current && nudges.dueKind()) {
          if (idleMs <= 0) startDue();
          else cancelIdle = setTimer(startDue, idleMs);
        }
        break;
      }
      default:
        break;
    }
  });

  return {
    get available() {
      return nudges.available;
    },
    get running() {
      return current !== undefined;
    },
    get totals() {
      return { runs: totals.runs, usage: { ...totals.usage }, cost: totals.cost };
    },
    async finish(opts: FinishOptions): Promise<FinishResult> {
      if (disposed || !nudges.available) return "none";
      disarm();
      let waiting = current;
      if (!waiting) {
        if (sinceReview < EXIT_MIN_PROMPTS && toolsSinceReview < EXIT_MIN_TOOL_CALLS) return "none";
        const kind = nudges.anyKind();
        if (!kind) return "none";
        waiting = start(kind);
        if (!waiting) return "none";
      }
      opts.onWait?.();

      const target = waiting;
      let cancelTimer: (() => void) | undefined;
      let onSkip: (() => void) | undefined;
      const outcome = await new Promise<FinishResult>((resolve) => {
        void target.done.then(() => resolve("done"));
        cancelTimer = setTimer(() => resolve("timeout"), Math.max(0, opts.timeoutMs));
        if (opts.skip) {
          if (opts.skip.aborted) resolve("skipped");
          else {
            onSkip = () => resolve("skipped");
            opts.skip.addEventListener("abort", onSkip, { once: true });
          }
        }
      });
      cancelTimer?.();
      if (onSkip) opts.skip?.removeEventListener("abort", onSkip);
      if (outcome !== "done") {
        cancelCurrent();
        // Give the cancelled run a moment to write its log; never wait for it forever.
        let cancelGrace: (() => void) | undefined;
        await Promise.race([
          target.done,
          new Promise<void>((resolve) => {
            cancelGrace = setTimer(resolve, CANCEL_GRACE_MS);
          }),
        ]);
        cancelGrace?.();
      }
      return outcome;
    },
    async flush(dropped: readonly Message[], signal?: AbortSignal): Promise<ReviewOutcome | undefined> {
      if (disposed || !nudges.memoryOn || dropped.length === 0 || signal?.aborted) return undefined;
      const fence = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
      const history = digestHistory(dropped, { tail: options.tail ?? DIGEST_TAIL, fence, omitResult: options.omitResult });
      const cur: Current = { kind: "flush", run: undefined, done: Promise.resolve(), cancelled: false };
      let captured: ReviewOutcome | undefined;
      const onAbort = () => {
        cur.cancelled = true;
        try { cur.run?.agent.abort(); } catch {}
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        captured = await execute("flush", history, fence, cur, { prompts: 0, tools: 0 });
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      return captured;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      off();
      disarm();
      cancelCurrent();
    },
  };
}
