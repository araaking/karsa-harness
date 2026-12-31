import type { Content, LlmClient, Message, Usage } from "../llm/types";
import type { AgentLike } from "./agent-like";
import {
  estimateMessagesChars,
  executeCompaction,
  isBareSummary,
  resolveCompactionSettings,
  type CompactionSettings,
  type CompactionSummaryResult,
} from "./compaction";
import type { AgentEvent, AgentListener } from "./events";
import type { ContextProvider, Hooks } from "./hooks";
import { ABORTED, createAbortedPromise, estimateToolSpecsTokens, minifyToolParameters, runLoop, type LoopEnv, type LoopOutcome } from "./loop";
import { createLoopGuard, DEFAULT_EXEMPT_TOOLS, DEFAULT_PROGRESS_TOOLS, type LoopGuard } from "./loop-guard";
import type { CompiledStreamRule } from "./repetition";
import type { SecretRedactor } from "./secret-redact";
import { errorMessage } from "../shared/errors";
import { SessionLog, type EntryDataMap, type EntryType, type SessionSink } from "./session-log";
import type { AgentLimits, PromptResult, Tool } from "./types";
import { UsageTracker } from "./usage";

export const DEFAULT_MAX_TURNS = 50;

export interface AgentOptions {
  llm: LlmClient;
  model: string;
  system: string;
  tools: Tool[];
  sessionId: string;
  /** Plain data; only written to the log header. */
  cwd: string;
  maxTokens?: number;
  limits?: AgentLimits;
  hooks?: Partial<Hooks>;
  contextProviders?: ContextProvider[];
  sink?: SessionSink;
  /** Pricing is injected. `undefined` means the cost is unknown. */
  costOf?: (model: string, usage: Usage) => number | undefined;
  /**
   * Optional LLM summarizer for structured compaction. Receives the prompt built by core
   * (`buildStructuredCompactionPrompt`) and returns the summary (plus its usage when known).
   * Absent/throwing/empty = the deterministic summary, exactly as before.
   */
  compactWith?: (prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>;
  /** Optional secret redactor applied to tool results and live updates (F1-11). */
  redactor?: SecretRedactor;
  /** Optional compiled stream rules for TTSR-lite detection (F2-15). */
  streamRules?: CompiledStreamRule[];
  /** Optional initial reasoning effort override (`low`..`max` | `off`). */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "off";
  /** Clock in ms; defaults to `Date.now`. */
  now?: () => number;
  onInternalError?: (err: unknown) => void;
  /**
   * Start from restored state instead of an empty history (resuming a session, or seeding a
   * review agent). A non-empty `messages` counts as "already started": the context providers are
   * not run again and `onSessionStart` is not called. The log continues after `lastSeq`; the
   * header is not written again unless `headerWritten` is `false` (a log that does not exist yet).
   * `usage` restores the cumulative usage and cost.
   */
  resume?: {
    messages: Message[];
    lastSeq: number;
    headerWritten?: boolean;
    usage?: { usage: Usage; cost: number | undefined; lastCall?: Usage; calls: number };
    outputPaths?: Record<string, string>;
  };
}

interface PromptInput {
  /** The prompt's own text (snapshot/log `userText`); context blocks are added by the agent. */
  text: string;
  /** Rich content parts (text/images) when the prompt is not plain text. */
  parts?: Content[];
}

function textOf(message: Message | undefined): string {
  if (!message) return "";
  return message.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

export class Agent implements AgentLike {
  private opts: AgentOptions;
  private readonly history: Message[] = [];
  private readonly tracker = new UsageTracker();
  private readonly listeners = new Set<AgentListener>();
  private readonly log: SessionLog;
  private readonly now: () => number;
  private controller: AbortController | undefined;
  /** Side questions (`askAside`) in flight. */
  private readonly asides = new Set<AbortController>();
  private started = false;
  /** Session-scoped context providers still have to run (a cancel can cut them short). */
  private sessionContextPending = true;
  private sessionStartCalled = false;
  private activeRun: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private readonly compactionState: LoopEnv["compaction"] = {};
  private currentModel: string;
  private currentTools: Tool[];
  private currentContextWindow: number | undefined;
  private currentMaxTokens: number | undefined;
  private currentEffort: "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined;
  private pickedEffort: AgentOptions["effort"];
  private parallelTools: boolean;
  private readonly loopGuard: LoopGuard;
  private readonly compactionSettings: CompactionSettings;
  private readonly outputPaths = new Map<string, string>();
  private steeringQueue: string[] = [];
  /** Stream-rule reminders not delivered yet (see `LoopEnv.streamReminders`). */
  private readonly streamReminders: string[] = [];
  private followUpQueue: { input: PromptInput; resolve: (r: PromptResult) => void; reject: (e: unknown) => void }[] = [];
  /** A model switch waiting for the header of a log not written yet. */
  private pendingSwitch: EntryDataMap["model/switch"] | undefined;
  /** What the last rewind replaced, until a new prompt or a compaction makes it stale. */
  private undoRewindState: { messages: Message[]; toSeq: number; contextPending: boolean } | undefined;

  constructor(options: AgentOptions) {
    // `resume` is read here only: kept, it would hold the replayed messages past every compaction.
    const { resume, ...opts } = options;
    this.opts = opts;
    this.now = options.now ?? Date.now;
    this.currentModel = options.model;
    this.currentTools = options.tools;
    this.currentContextWindow = options.limits?.contextWindow;
    this.currentMaxTokens = options.maxTokens;
    this.currentEffort = options.effort;
    this.parallelTools = options.limits?.parallelTools ?? false;
    this.loopGuard = createLoopGuard({
      mode: options.limits?.loopGuard ?? "advisory",
      progressTools: DEFAULT_PROGRESS_TOOLS,
      exempt: DEFAULT_EXEMPT_TOOLS,
    });
    this.compactionSettings = resolveCompactionSettings(options.limits?.compaction);
    this.log = new SessionLog({
      ...(options.sink ? { sink: options.sink } : {}),
      header: { id: options.sessionId, cwd: options.cwd, model: options.model, system: options.system },
      now: this.now,
      onError: (err) => this.internalError(err),
      ...(resume ? { resume: { lastSeq: resume.lastSeq, headerWritten: resume.headerWritten ?? true } } : {}),
    });
    if (resume) {
      this.history.push(...resume.messages);
      this.started = resume.messages.length > 0;
      // A handed-off session starts from a brief alone: it has not been given the context yet.
      this.sessionContextPending = !this.started || isBareSummary(resume.messages);
      this.sessionStartCalled = this.started;
      if (resume.usage) this.tracker.restore(resume.usage);
      if (resume.outputPaths) {
        for (const [id, p] of Object.entries(resume.outputPaths)) this.outputPaths.set(id, p);
      }
    }
  }

  get sessionId(): string {
    return this.opts.sessionId;
  }

  /** Copy of the message history. */
  get messages(): readonly Message[] {
    return this.history.slice();
  }

  /** Cumulative token usage over all model calls. */
  get usage(): Usage {
    return this.tracker.usage;
  }

  /** Cumulative cost in USD, or `undefined` when any call's cost is unknown. */
  get cost(): number | undefined {
    return this.tracker.cost;
  }

  /** Cost of the calls that could be priced (see `cost`). */
  get knownCost(): number {
    return this.tracker.knownCost;
  }

  /** How many calls so far had no known cost. */
  get unpricedCalls(): number {
    return this.tracker.unpricedCalls;
  }

  /** Usage of the most recent model call (what the context window is currently holding). */
  get lastCallUsage(): Usage | undefined {
    return this.tracker.lastCall;
  }

  get running(): boolean {
    return this.controller !== undefined;
  }

  /** Listeners are awaited in order. One that throws is reported via `onInternalError` and skipped. */
  subscribe(listener: AgentListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Aborts the in-flight model stream and tool through one signal, and any side question. No-op when idle. */
  abort(): void {
    this.controller?.abort();
    for (const aside of this.asides) aside.abort();
  }

  /** The model the next call will use (see `setModel`). */
  get model(): string {
    return this.currentModel;
  }

  /** Switches the model for subsequent calls (the log header keeps the original). */
  setModel(model: string, contextWindow?: number): void {
    this.currentModel = model;
    if (contextWindow !== undefined) this.currentContextWindow = contextWindow;
  }

  /**
   * Switches to a model with the limits that belong to it. Unlike `setModel`, an absent `maxTokens`
   * or `effort` clears the one of the model before.
   */
  switchModel(
    model: string,
    limits: { contextWindow?: number; maxTokens: number | undefined; effort: AgentOptions["effort"] },
  ): void {
    this.setModel(model, limits.contextWindow);
    this.currentMaxTokens = limits.maxTokens;
    this.currentEffort = limits.effort;
    this.pickedEffort = undefined;
  }

  /** Copy of the tools the next prompt will offer the model (see `setTools`). */
  get tools(): readonly Tool[] {
    return this.currentTools.slice();
  }

  /** Replaces the tool list for subsequent prompts (mode switches use this). */
  setTools(tools: readonly Tool[]): void {
    this.currentTools = [...tools];
  }

  get contextWindow(): number | undefined {
    return this.currentContextWindow;
  }

  get effort(): "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined {
    return this.currentEffort;
  }

  /** What `setEffort` chose for the model in use: none for a configured one, or after `switchModel`. */
  get chosenEffort(): AgentOptions["effort"] {
    return this.pickedEffort;
  }

  setEffort(effort: "low" | "medium" | "high" | "xhigh" | "max" | "off" | undefined): void {
    this.currentEffort = effort;
    this.pickedEffort = effort;
  }

  get systemPrompt(): string {
    return this.opts.system;
  }

  /** Replaces the system prompt for subsequent prompts (mode switches use this). */
  setSystem(system: string): void {
    this.opts = { ...this.opts, system };
  }

  /** Model calls one prompt may take. */
  get maxTurns(): number {
    return this.opts.limits?.maxTurns ?? DEFAULT_MAX_TURNS;
  }

  /** Replaces the turn limit for subsequent prompts (mode switches use this). */
  setMaxTurns(maxTurns: number): void {
    this.opts = { ...this.opts, limits: { ...this.opts.limits, maxTurns } };
  }

  get logSeq(): number {
    return this.log.lastSeq;
  }

  setParallelTools(enabled: boolean): void {
    this.parallelTools = enabled;
  }

  /** Records a checkpoint linked to the given (or current) log sequence number (F2-03). */
  async recordCheckpoint(ref: string, atSeq?: number): Promise<number> {
    const seq =
      atSeq !== undefined && Number.isInteger(atSeq) && atSeq >= 0 && atSeq <= this.log.lastSeq
        ? atSeq
        : this.log.lastSeq;
    await this.append("checkpoint/taken", { ref, atSeq: seq });
    return seq;
  }

  /** Rewinds the live history to `messages` at `toSeq` and appends an append-only marker (F2-03). */
  async rewindTo(toSeq: number, messages: Message[]): Promise<void> {
    if (this.controller) throw new Error("Cannot rewind while a turn is running.");
    this.undoRewindState = { messages: this.history.slice(), toSeq, contextPending: this.sessionContextPending };
    this.history.splice(0, this.history.length, ...messages);
    // Back before the first prompt (or to a bare brief), the context it carried is gone: send it again.
    this.sessionContextPending ||= !messages.some((m) => m.role === "user") || isBareSummary(messages);
    this.historyRewritten();
    await this.append("conversation/rewind", { toSeq });
  }

  /** Undoes the most recent rewind (single-step redo). Returns false when none is stored. */
  async redoRewind(): Promise<boolean> {
    const undone = this.undoRewindState;
    if (!undone || this.controller) return false;
    this.history.splice(0, this.history.length, ...undone.messages);
    this.sessionContextPending = undone.contextPending;
    this.undoRewindState = undefined;
    this.historyRewritten();
    await this.append("conversation/redo", { toSeq: undone.toSeq });
    return true;
  }

  /** The history was replaced: what was measured about the old one no longer holds. */
  private historyRewritten(): void {
    this.streamReminders.length = 0; // they are about answers that are gone
    this.tracker.clearLastCall();
    this.loopGuard.reset();
    delete this.compactionState.mark;
  }

  /**
   * One-shot side question (`/btw`, F2-18): sends the current history plus `question`, leaves history
   * and session log untouched, and accounts for usage/cost in the tracker. No tool is run; `signal`
   * and `abort()` end it. Refused at the same cost caps as a prompt.
   */
  async askAside(question: string, signal?: AbortSignal): Promise<{ text: string; usage?: Usage; cost?: number }> {
    const refused = await this.asideRefusal();
    if (refused !== undefined) throw new Error(refused);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) ctl.abort();
    this.asides.add(ctl);
    const aborted = createAbortedPromise(ctl.signal);
    // Providers want the tools defined when the history holds tool calls; none of them is run here.
    const usedTools = this.history.some((m) => m.role === "tool");
    const reqMessages: Message[] = [
      ...this.history,
      { role: "user", content: [{ type: "text", text: `[Side question — answer briefly without calling tools or modifying files]: ${question}` }] },
    ];
    let text = "";
    let usage: Usage | undefined;
    let cost: number | undefined;
    let reported: Usage | undefined;
    const account = (spent: Usage, model: string): void => {
      cost = this.opts.costOf?.(model, spent);
      this.tracker.addExternal(spent, cost);
    };
    try {
      const events = this.opts.llm
        .stream(
          {
            model: this.currentModel,
            system: this.opts.system,
            messages: reqMessages,
            tools: usedTools
              ? this.currentTools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parameters: minifyToolParameters(t.parameters) as Record<string, unknown>,
                }))
              : [],
            onUsage: (u: Usage) => {
              reported = { ...u };
            },
            ...(this.currentMaxTokens !== undefined ? { maxTokens: this.currentMaxTokens } : {}),
            ...(this.currentEffort !== undefined ? { effort: this.currentEffort } : {}),
          },
          ctl.signal,
        )
        [Symbol.asyncIterator]();
      for (;;) {
        const next = await Promise.race([events.next(), aborted]);
        if (next === ABORTED || ctl.signal.aborted) throw new DOMException("The side question was cancelled.", "AbortError");
        if (next.done) break;
        const ev = next.value;
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "error") throw new Error(ev.error);
        else if (ev.type === "done") {
          usage = ev.usage;
          if (!ev.usageMissing) account(ev.usage, ev.model ?? this.currentModel);
        }
      }
    } catch (err) {
      // A cancelled call was still billed for what the provider reported.
      if (usage === undefined && reported !== undefined) account(reported, this.currentModel);
      if (ctl.signal.aborted) throw new DOMException("The side question was cancelled.", "AbortError");
      throw err;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.asides.delete(ctl);
    }
    return { text, ...(usage ? { usage } : {}), ...(cost !== undefined ? { cost } : {}) };
  }

  private async asideRefusal(): Promise<string | undefined> {
    const max = this.opts.limits?.maxCostUsd;
    const spent = this.tracker.cost;
    if (max !== undefined && spent !== undefined && spent >= max) {
      return `Refused: the session's cost cap (limits.max_cost_usd = ${max}) is reached.`;
    }
    try {
      const check = await this.opts.hooks?.spendCheck?.();
      return check?.(0);
    } catch (err) {
      return `Refused: the spend cap could not be checked (${errorMessage(err)}).`;
    }
  }

  /**
   * Absorbs usage a child agent spent (`Agent.usage`/`cost` of a subagent run) into this
   * agent's totals, so cost guards and status lines account for delegated work. The child's
   * last call does not become this agent's last call (see `UsageTracker.addExternal`).
   */
  absorbUsage(usage: Usage, cost: number | undefined): void {
    this.tracker.addExternal(usage, cost);
  }

  /** Replaces the context providers for subsequent prompts; returns false once started (too late). */
  setContextProviders(providers: readonly ContextProvider[]): boolean {
    if (this.started) return false;
    this.opts = { ...this.opts, contextProviders: [...providers] };
    return true;
  }

  /**
   * Compacts the older history into a summary now (the chat `/compact` command), whatever the
   * current window usage is. `false` when running, when compaction is disabled, or when there
   * is nothing older to drop. The compaction is logged like an automatic one, so replay and
   * resume reproduce it. `focus` says what the summary should keep in particular.
   */
  async compactNow(options: { focus?: string } = {}): Promise<boolean> {
    if (this.controller) return false;
    const settings = resolveCompactionSettings(this.compactionSettings.enabled ? this.compactionSettings : { enabled: false });
    if (!settings.enabled) return false;
    const ctl = new AbortController();
    this.controller = ctl;
    try {
      const context = await this.sessionContextNow(ctl.signal, createAbortedPromise(ctl.signal));
      if (ctl.signal.aborted) return false;
      const outcome = await executeCompaction({
        messages: this.history,
        settings,
        context,
        ...(options.focus?.trim() ? { focus: options.focus.trim() } : {}),
        ...(this.currentContextWindow !== undefined ? { contextWindow: this.currentContextWindow } : {}),
        model: this.currentModel,
        signal: ctl.signal,
        ...(this.opts.compactWith ? { compactWith: this.opts.compactWith } : {}),
        ...(this.opts.costOf ? { costOf: this.opts.costOf } : {}),
        // The summarizer's call says nothing about the window: totals only, `lastCall` stays untouched.
        recordUsage: (u, c) => this.tracker.addExternal(u, c),
        internalError: (e) => this.internalError(e),
        requireFit: false,
      });
      if (!outcome) return false;
      if (this.opts.hooks?.beforeCompaction) {
        const dropped = this.history.slice(0, outcome.droppedMessages);
        try {
          await this.opts.hooks.beforeCompaction(dropped, ctl.signal);
        } catch (err) {
          this.internalError(err);
        }
      }
      this.history.splice(0, this.history.length, ...outcome.messages);
      this.undoRewindState = undefined;
      if (outcome.context !== undefined) this.sessionContextPending = false;
      this.tracker.clearLastCall();
      this.loopGuard.reset();
      this.compactionState.mark = estimateMessagesChars(this.history) / 4;
      await this.append("compaction/run", {
        summary: outcome.summary,
        keepRecent: outcome.keepRecent,
        droppedMessages: outcome.droppedMessages,
        via: outcome.via,
        ...(outcome.context !== undefined ? { context: outcome.context } : {}),
        ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
        ...(outcome.cost !== undefined ? { cost: outcome.cost } : {}),
      });
      await this.emit({ type: "compaction", droppedMessages: outcome.droppedMessages, summary: outcome.summary });
      return true;
    } finally {
      if (this.controller === ctl) this.controller = undefined;
      this.settleFollowUpsAfterCompaction(ctl);
    }
  }

  /**
   * A `followUp()` made while `compactNow()` held the controller sits in the queue, which only a
   * prompt cycle drains. Once the compaction is over: after a cancel they settle as cancelled runs,
   * otherwise the first starts as a normal prompt (which then drains the rest), never left pending.
   */
  private settleFollowUpsAfterCompaction(ctl: AbortController): void {
    if (this.controller !== undefined || this.followUpQueue.length === 0) return;
    if (ctl.signal.aborted) {
      for (const next of this.followUpQueue.splice(0)) next.resolve({ stopReason: "cancelled" });
      return;
    }
    const first = this.followUpQueue.shift()!;
    this.promptInput(first.input).then(first.resolve, first.reject);
  }

  prompt(text: string): Promise<PromptResult> {
    return this.promptInput({ text });
  }

  /**
   * Like `prompt`, but the user message is built from rich content parts (text and images).
   * The snapshot `userText` is the joined text parts; the log stores the parts so resume
   * replays the same message.
   */
  promptContent(parts: Content[]): Promise<PromptResult> {
    if (parts.length === 0) throw new Error("promptContent needs at least one content part.");
    const text = parts
      .filter((p): p is Extract<Content, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return this.promptInput({ text, parts });
  }

  /**
   * Waits for pending log writes and releases the session log (handle and writer lock). A prompt
   * still running is cancelled first. Idempotent; the agent cannot be used to prompt afterwards.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.controller?.abort();
      for (const aside of this.asides) aside.abort();
      await this.activeRun?.catch(() => {});
      await this.log.close();
    })();
    return this.closing;
  }

  private promptInput(input: PromptInput): Promise<PromptResult> {
    const run = this.runPrompts(input);
    this.activeRun = run;
    return run;
  }

  private async runPrompts(input: PromptInput): Promise<PromptResult> {
    if (this.closing) throw new Error("Agent is closed.");
    if (this.controller) throw new Error("Agent is already running a prompt.");
    const controller = new AbortController();
    this.controller = controller;
    try {
      const first = await this.run(input, controller);
      // Queued follow-ups run as their own prompt cycles under the same controller, in order.
      // An abort stops the draining here: the finally below settles whatever is still queued as
      // cancelled instead of running phantom prompt cycles under a dead controller.
      while (this.followUpQueue.length > 0 && !controller.signal.aborted) {
        const next = this.followUpQueue.shift()!;
        try {
          next.resolve(await this.run(next.input, controller));
        } catch (err) {
          next.reject(err);
        }
      }
      return first;
    } finally {
      if (controller.signal.aborted) {
        // A cancel drops queued steering and settles queued follow-ups as cancelled runs.
        this.steeringQueue.length = 0;
        for (const next of this.followUpQueue.splice(0)) next.resolve({ stopReason: "cancelled" });
      }
      this.controller = undefined;
    }
  }

  /**
   * Queues a steering message: it enters the history after the current turn's tool results,
   * before the next model call (and keeps a prompt alive past an otherwise-normal end).
   * While idle it is consumed at the start of the next `prompt()`, after that prompt's own
   * user message. An abort clears the queue.
   */
  steer(text: string): void {
    this.steeringQueue.push(text);
  }

  /** Takes back a steering text that has not entered the history yet. */
  unsteer(text: string): void {
    const at = this.steeringQueue.lastIndexOf(text);
    if (at >= 0) this.steeringQueue.splice(at, 1);
  }

  /** How many steering texts are waiting to enter the history. */
  get pendingSteering(): number {
    return this.steeringQueue.length;
  }

  /** How many follow-up prompts are queued. */
  get pendingFollowUps(): number {
    return this.followUpQueue.length;
  }

  /** Cancels every queued follow-up prompt (resolves each with `cancelled`) and returns how many were cleared. */
  clearFollowUps(): number {
    const dropped = this.followUpQueue.splice(0);
    for (const item of dropped) item.resolve({ stopReason: "cancelled" });
    return dropped.length;
  }

  /**
   * Queues a follow-up prompt. While a prompt is running, the follow-up starts as a fresh
   * prompt cycle (its own `agent_start`/`agent_end` and `onTurnEnd`) right after the current
   * one, and the returned promise resolves with ITS result. While idle it is `prompt(text)`.
   */
  followUp(text: string): Promise<PromptResult> {
    if (!this.controller) return this.prompt(text);
    return new Promise<PromptResult>((resolve, reject) => {
      this.followUpQueue.push({ input: { text }, resolve, reject });
    });
  }

  private async run(input: PromptInput, controller: AbortController): Promise<PromptResult> {
    const signal = controller.signal;
    const hooks = this.opts.hooks ?? {};
    const firstPrompt = !this.started;
    this.started = true;

    await this.log.writeHeader();
    const switched = this.pendingSwitch;
    this.pendingSwitch = undefined;
    if (switched) await this.append("model/switch", switched);
    await this.emit({ type: "agent_start" });
    const costBefore = this.tracker.knownCost;
    // A cap that cannot be checked refuses: the prompt must not run unmetered.
    const unchecked = (err: unknown): string => {
      this.internalError(err);
      return `Refused: the spend cap could not be checked (${errorMessage(err)}).`;
    };
    let spendCheck: ((promptCost: number) => string | undefined) | undefined;
    try {
      const check = await hooks.spendCheck?.();
      spendCheck =
        check &&
        ((promptCost) => {
          try {
            return check(promptCost);
          } catch (err) {
            return unchecked(err);
          }
        });
    } catch (err) {
      const refusal = unchecked(err);
      spendCheck = () => refusal;
    }
    const overCap = spendCheck?.(0);
    if (hooks.onPromptStart && overCap === undefined) {
      try {
        await hooks.onPromptStart({ sessionId: this.opts.sessionId });
      } catch (err) {
        this.internalError(err);
      }
    }

    let outcome: LoopOutcome;
    try {
      const aborted = createAbortedPromise(signal);
      const contextBlocks: string[] = [];
      if (!this.sessionStartCalled && hooks.onSessionStart) {
        this.sessionStartCalled = true;
        try {
          await hooks.onSessionStart();
        } catch (err) {
          this.internalError(err);
        }
      }
      for (const provider of this.opts.contextProviders ?? []) {
        const perPrompt = provider.scope === "prompt";
        if (!this.sessionContextPending && !perPrompt) continue;
        if (signal.aborted) break;
        const blocks = await this.blocksFrom(provider, perPrompt ? input.text : undefined, signal, aborted);
        if (blocks === ABORTED) break;
        contextBlocks.push(...blocks);
      }

      const userMessage: Message = {
        role: "user",
        content: [
          ...contextBlocks.map((t) => ({ type: "text" as const, text: t })),
          ...(input.parts ?? [{ type: "text" as const, text: input.text }]),
        ],
      };
      // A message that cannot fit stays out of the history: once in, every later prompt would
      // resend it and fail, and compaction cannot drop the newest message.
      const refused = overCap ?? this.tooLargeError(userMessage);
      if (refused !== undefined) {
        this.started = !firstPrompt;
        outcome = { stopReason: "error", error: refused, ...(overCap !== undefined ? { detail: "spend_cap" } : {}) };
      } else {
        this.sessionContextPending &&= signal.aborted;
        this.undoRewindState = undefined;
        this.history.push(userMessage);
        await this.emit({ type: "message_start", message: userMessage });
        await this.emit({ type: "message_end", message: userMessage });
        await this.append("user/message", {
          text: input.text,
          ...(input.parts !== undefined ? { parts: input.parts } : {}),
          ...(contextBlocks.length > 0 ? { contextBlocks } : {}),
        });
        const capped = spendCheck && (() => spendCheck(this.tracker.knownCost - costBefore));
        outcome = await this.runLoopFor(signal, aborted, hooks, capped);
      }
    } catch (err) {
      this.internalError(err);
      outcome = { stopReason: "error", error: errorMessage(err) };
    }

    const result: PromptResult = {
      stopReason: outcome.stopReason,
      ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };

    await this.append("turn/end", {
      reason: result.stopReason,
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
    });
    await this.emit({ type: "agent_end", ...result });

    if (hooks.onTurnEnd) {
      try {
        await hooks.onTurnEnd({
          sessionId: this.opts.sessionId,
          userText: input.text,
          assistantText: textOf(outcome.message),
          messages: this.history.slice(),
          stopReason: result.stopReason,
        });
      } catch (err) {
        this.internalError(err);
      }
    }
    return result;
  }

  /** One provider's blocks: none when it fails, `ABORTED` when the cancel comes first. */
  private async blocksFrom(
    provider: ContextProvider,
    query: string | undefined,
    signal: AbortSignal,
    aborted: LoopEnv["aborted"],
  ): Promise<string[] | typeof ABORTED> {
    try {
      // A provider that ignores the signal must still not keep a cancelled prompt waiting.
      return await Promise.race([provider.blocks(query, signal), aborted]);
    } catch (err) {
      this.internalError(err);
      return [];
    }
  }

  /** The session-scoped blocks as they read now, for the summary message a compaction writes. */
  private async sessionContextNow(signal: AbortSignal, aborted: LoopEnv["aborted"]): Promise<string[]> {
    const out: string[] = [];
    for (const provider of this.opts.contextProviders ?? []) {
      if (provider.scope === "prompt") continue;
      if (signal.aborted) break;
      const blocks = await this.blocksFrom(provider, undefined, signal, aborted);
      if (blocks === ABORTED) break;
      out.push(...blocks);
    }
    return out;
  }

  private runLoopFor(
    signal: AbortSignal,
    aborted: LoopEnv["aborted"],
    hooks: Partial<Hooks>,
    spendCheck: LoopEnv["spendCheck"],
  ): Promise<LoopOutcome> {
    const env: LoopEnv = {
      llm: this.opts.llm,
      model: this.currentModel,
      system: this.opts.system,
      ...(this.currentMaxTokens !== undefined ? { maxTokens: this.currentMaxTokens } : {}),
      ...(this.currentEffort !== undefined ? { effort: this.currentEffort } : {}),
      tools: this.currentTools,
      limits: {
        maxTurns: this.opts.limits?.maxTurns ?? DEFAULT_MAX_TURNS,
        ...(this.opts.limits?.maxCostUsd !== undefined ? { maxCostUsd: this.opts.limits.maxCostUsd } : {}),
        ...(this.currentContextWindow !== undefined ? { contextWindow: this.currentContextWindow } : {}),
        compaction: this.compactionSettings,
        parallelTools: this.parallelTools,
        ...(this.opts.limits?.toolConcurrency !== undefined ? { toolConcurrency: this.opts.limits.toolConcurrency } : {}),
        ...(this.opts.limits?.maxParallel !== undefined ? { maxParallel: this.opts.limits.maxParallel } : {}),
        ...(this.opts.limits?.lengthContinuations !== undefined ? { lengthContinuations: this.opts.limits.lengthContinuations } : {}),
        ...(this.opts.limits?.repetitionGuard !== undefined ? { repetitionGuard: this.opts.limits.repetitionGuard } : {}),
        ...(this.opts.limits?.maxWallS !== undefined ? { maxWallS: this.opts.limits.maxWallS } : {}),
        ...(this.opts.limits?.maxTotalTokens !== undefined ? { maxTotalTokens: this.opts.limits.maxTotalTokens } : {}),
        ...(this.opts.limits?.wrapUpAt !== undefined ? { wrapUpAt: this.opts.limits.wrapUpAt } : {}),
        ...(this.opts.limits?.prune !== undefined ? { prune: this.opts.limits.prune } : {}),
        ...(this.opts.limits?.loopGuard !== undefined ? { loopGuard: this.opts.limits.loopGuard } : {}),
      },
      hooks,
      messages: this.history,
      compaction: this.compactionState,
      loopGuard: this.loopGuard,
      usage: this.tracker,
      ...(spendCheck ? { spendCheck } : {}),
      ...(this.opts.costOf ? { costOf: this.opts.costOf } : {}),
      ...(this.opts.redactor ? { redactor: this.opts.redactor } : {}),
      ...(this.opts.streamRules ? { streamRules: this.opts.streamRules } : {}),
      now: this.now,
      signal,
      aborted,
      emit: (event) => this.emit(event),
      log: (type, data) => this.append(type, data),
      internalError: (err) => this.internalError(err),
      sessionContext: () => this.sessionContextNow(signal, aborted),
      takeSteering: () => this.steeringQueue.splice(0),
      hasSteering: () => this.steeringQueue.length > 0,
      hasFollowUps: () => this.followUpQueue.length > 0,
      streamReminders: this.streamReminders,
      spillPath: (id) => this.outputPaths.get(id),
      recordSpillPath: (id, p) => {
        this.outputPaths.set(id, p);
      },
      ...(this.opts.compactWith ? { compactWith: this.opts.compactWith } : {}),
    };
    return runLoop(env);
  }

  private tooLargeError(message: Message): string | undefined {
    const window = this.currentContextWindow;
    if (window === undefined) return undefined;
    const size = Math.ceil(estimateMessagesChars([message]) / 4);
    const overhead = Math.ceil(this.opts.system.length / 4) + estimateToolSpecsTokens(this.currentTools);
    if (overhead >= window || size <= window - overhead) return undefined;
    return `This message is too large for the model's context window (about ${size} tokens, ${window - overhead} free). It was not sent: shorten it, or give the content as a file to read in parts.`;
  }

  private async emit(event: AgentEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (err) {
        this.internalError(err);
      }
    }
  }

  /**
   * Records that the user switched model. Before the first prompt of a new log it waits for the
   * header, so a session that is never used writes nothing.
   */
  async logModelSwitch(data: EntryDataMap["model/switch"]): Promise<void> {
    if (this.log.hasHeader) await this.append("model/switch", data);
    else this.pendingSwitch = data;
  }

  /** Appends a `memory/capture` entry (written by the wiring layer, never by core itself). */
  logMemoryCapture(data: unknown): Promise<void> {
    return this.log.append("memory/capture", data);
  }

  /** Appends a `review/run` entry (written by the wiring layer, never by core itself). */
  logReview(data: EntryDataMap["review/run"]): Promise<void> {
    return this.log.append("review/run", data);
  }

  private append<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void> {
    return this.log.append(type, data);
  }

  private internalError(err: unknown): void {
    try {
      this.opts.onInternalError?.(err);
    } catch {
      // The error handler itself must never crash the loop.
    }
  }
}
