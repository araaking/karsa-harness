import type { AgentEvent, PromptResult, ReviewRunData } from "../../src/core";
import type { Message, Usage } from "../../src/llm/types";
import type { ReviewAgent, ReviewOutcome, ReviewRequest, ReviewRun, ReviewSource, ReviewerOptions } from "../../src/review";

type Listener = (event: AgentEvent) => void | Promise<void>;

export const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export const userMsg = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
export const asstMsg = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }] });
export const asstCall = (id: string, name = "t"): Message => ({
  role: "assistant",
  content: [{ type: "tool_call", id, name, args: {} }],
});
export const toolMsg = (id: string, text = "r"): Message => ({
  role: "tool",
  toolCallId: id,
  content: [{ type: "text", text }],
  isError: false,
});

/** The main agent as the reviewer sees it: events in, messages and a log out. */
export class FakeSource implements ReviewSource {
  private listeners = new Set<Listener>();
  messages: Message[] = [userMsg("hello"), asstMsg("hi")];
  logs: ReviewRunData[] = [];

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }
  async logReview(data: ReviewRunData): Promise<void> {
    this.logs.push(data);
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
  async emit(event: AgentEvent): Promise<void> {
    for (const l of [...this.listeners]) await l(event);
  }
  /** One whole prompt: agent_start, `toolIterations` tool-calling turns, agent_end. */
  async prompt(opts: { stopReason?: PromptResult["stopReason"]; toolIterations?: number } = {}): Promise<void> {
    await this.emit({ type: "agent_start" });
    for (let i = 0; i < (opts.toolIterations ?? 0); i++) {
      await this.emit({ type: "turn_end", message: asstCall(`c${i}`), toolResults: [] });
    }
    await this.emit({ type: "turn_end", message: asstMsg("done"), toolResults: [] });
    await this.emit({ type: "agent_end", stopReason: opts.stopReason ?? "end_turn" });
  }
}

/** A review agent that waits for the test to finish it (or for `abort`). */
export class FakeReviewAgent implements ReviewAgent {
  prompts: string[] = [];
  aborted = 0;
  usage: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
  cost: number | undefined = 0.01;
  private listeners = new Set<Listener>();
  private release!: (r: PromptResult) => void;
  private done: Promise<PromptResult>;
  autoFinish: PromptResult | undefined;

  constructor() {
    this.done = new Promise((resolve) => (this.release = resolve));
  }
  prompt(text: string): Promise<PromptResult> {
    this.prompts.push(text);
    if (this.autoFinish) this.release(this.autoFinish);
    return this.done;
  }
  abort(): void {
    this.aborted++;
    this.release({ stopReason: "cancelled" });
  }
  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }
  finish(result: PromptResult = { stopReason: "end_turn" }): void {
    this.release(result);
  }
  async emit(event: AgentEvent): Promise<void> {
    for (const l of [...this.listeners]) await l(event);
  }
  /** A tool call and its result, as the review agent would emit them. */
  async toolCall(id: string, name: string, args: unknown, isError = false): Promise<void> {
    await this.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
    await this.emit({
      type: "tool_execution_end",
      toolCallId: id,
      toolName: name,
      result: { content: [{ type: "text", text: "r" }] },
      isError,
    });
  }
}

export interface ManualTimers {
  setTimer(fn: () => void, ms: number): () => void;
  /** Timers that are still waiting. */
  pending(): { ms: number }[];
  /** Fires (once) every waiting timer with this delay. */
  fire(ms: number): void;
}

export function manualTimers(): ManualTimers {
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  return {
    setTimer(fn, ms) {
      const t = { fn, ms, live: true };
      timers.push(t);
      return () => {
        t.live = false;
      };
    },
    pending: () => timers.filter((t) => t.live).map((t) => ({ ms: t.ms })),
    fire(ms) {
      for (const t of timers.filter((x) => x.live && x.ms === ms)) {
        t.live = false;
        t.fn();
      }
    },
  };
}

export interface Rig {
  source: FakeSource;
  runs: { request: ReviewRequest; agent: FakeReviewAgent; run: ReviewRun }[];
  outcomes: ReviewOutcome[];
  errors: unknown[];
  timers: ManualTimers;
  options: ReviewerOptions;
}

/** Options for `createReviewer` over fake parts; `overrides` replaces any of them. */
export function makeRig(overrides: Partial<ReviewerOptions> = {}, agentSetup?: (a: FakeReviewAgent) => void): Rig {
  const source = new FakeSource();
  const runs: Rig["runs"] = [];
  const outcomes: ReviewOutcome[] = [];
  const errors: unknown[] = [];
  const timers = manualTimers();
  const options: ReviewerOptions = {
    source,
    createRun(request) {
      const agent = new FakeReviewAgent();
      agentSetup?.(agent);
      const run: ReviewRun = { agent, logPath: `/log/${request.index}.jsonl`, toolNames: ["read", "skill_view"] };
      runs.push({ request, agent, run });
      return run;
    },
    memoryPossible: true,
    skillPossible: true,
    memoryInterval: 2,
    skillInterval: 3,
    labelSave: (name, args) => {
      if (name === "memory_save") return "memory_save";
      if (name === "skill_manage") return `skill_manage ${(args as { action: string }).action}`;
      return undefined;
    },
    saveKind: (name) => (name === "memory_save" ? "memory" : name === "skill_manage" ? "skill" : undefined),
    onOutcome: (o) => outcomes.push(o),
    onInternalError: (e) => errors.push(e),
    idleMs: 0,
    setTimer: timers.setTimer,
    ...overrides,
  };
  return { source, runs, outcomes, errors, timers, options };
}
