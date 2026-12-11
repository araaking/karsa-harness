import type {
  AssistantMessage,
  Content,
  LlmClient,
  LlmStopReason,
  Message,
  StreamEvent,
  ToolCallContent,
  ToolMessage,
  ToolSpec,
  Usage,
} from "../llm/types";
import {
  estimateMessagesChars,
  resolveCompactionSettings,
  tryCompactMessages,
  type CompactionSettings,
} from "./compaction";
import type { AgentEvent } from "./events";
import type { GateDecision, Hooks } from "./hooks";
import type { EntryDataMap, EntryType } from "./session-log";
import type { StopReason, Tool, ToolResult } from "./types";
import { contextTokens, type UsageTracker } from "./usage";

export const INTERRUPTED_TEXT = "[interrupted by the user before this finished]";
export const CONTEXT_LIMIT_FRACTION = 0.85;

const ABORTED = Symbol("aborted");

export interface ResolvedLimits {
  maxTurns: number;
  maxCostUsd?: number;
  contextWindow?: number;
  compaction?: CompactionSettings;
  parallelTools?: boolean;
}

/** Everything the loop needs; the Agent builds one per `prompt()`. */
export interface LoopEnv {
  llm: LlmClient;
  model: string;
  system: string;
  maxTokens?: number;
  tools: Tool[];
  limits: ResolvedLimits;
  hooks: Partial<Hooks>;
  /** Live message history; the loop appends to it. */
  messages: Message[];
  usage: UsageTracker;
  costOf?: (model: string, usage: Usage) => number | undefined;
  now: () => number;
  signal: AbortSignal;
  /** Resolves (with a marker) when `signal` aborts. */
  aborted: Promise<typeof ABORTED>;
  emit(event: AgentEvent): Promise<void>;
  log<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void>;
  internalError(err: unknown): void;
  /** Takes the queued steering texts (see `Agent.steer`); empty when none. */
  takeSteering?: () => string[];
  /** Whether a steering text is queued (so an `end_turn` can still continue the prompt). */
  hasSteering?: () => boolean;
}

export interface LoopOutcome {
  stopReason: StopReason;
  detail?: string;
  error?: string;
}

export function createAbortedPromise(signal: AbortSignal): Promise<typeof ABORTED> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(ABORTED);
    else signal.addEventListener("abort", () => resolve(ABORTED), { once: true });
  });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function textResult(text: string, isError: boolean): ToolResult {
  return { content: [{ type: "text", text }], isError };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function toolCallsOf(message: AssistantMessage): ToolCallContent[] {
  return message.content.filter((c): c is ToolCallContent => c.type === "tool_call");
}

/** Runs model calls and tool calls until the model stops or a guard/abort/error ends the prompt. */
export async function runLoop(env: LoopEnv): Promise<LoopOutcome> {
  const specs: ToolSpec[] = env.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
  }));
  let modelCalls = 0;
  let compactedSinceLastCall = false;
  for (;;) {
    if (env.signal.aborted) return { stopReason: "cancelled" };
    // Steering texts queued while idle or during the previous turn enter the history here:
    // after the previous turn's tool results, before the next model call.
    if (env.takeSteering) {
      for (const text of env.takeSteering()) {
        const msg: Message = { role: "user", content: [{ type: "text", text }] };
        env.messages.push(msg);
        await env.emit({ type: "message_start", message: msg });
        await env.emit({ type: "message_end", message: msg });
        await env.log("user/message", { text });
      }
    }
    const guard = checkGuards(env, modelCalls);
    if (guard?.detail === "context_limit" && !compactedSinceLastCall) {
      // Nearly out of window: make room by summarizing the older history, then call the model
      // anyway (the guard is bypassed for this one call; its reported usage re-arms the guard).
      if (await tryCompact(env)) {
        compactedSinceLastCall = true;
      } else {
        return guard;
      }
    } else if (guard) {
      return guard;
    }
    modelCalls++;

    await env.emit({ type: "turn_start" });
    const turn = await runTurn(env, specs);
    await env.emit({
      type: "turn_end",
      message: turn.message ?? { role: "assistant", content: [] },
      toolResults: turn.toolResults,
    });
    compactedSinceLastCall = false;
    if (turn.outcome) {
      // A steering text queued during this turn keeps the prompt alive past a normal end:
      // the model gets one more turn with the steering message in its history.
      if (turn.outcome.stopReason === "end_turn" && env.hasSteering?.()) continue;
      return turn.outcome;
    }
  }
}

function checkGuards(env: LoopEnv, modelCalls: number): LoopOutcome | undefined {
  const { limits, usage } = env;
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

/**
 * Replaces the older history with a summary, in place, and records it in the log (replay reads
 * the same entry and does the same replacement). `false` when compaction is off or there is
 * nothing (smaller) to compact to.
 */
async function tryCompact(env: LoopEnv): Promise<boolean> {
  const settings = resolveCompactionSettings(env.limits.compaction);
  if (!settings.enabled) return false;
  const result = tryCompactMessages(env.messages, settings);
  if (!result) return false;
  // Fit check: bypassing the guard is only honest when the compacted history plausibly fits the
  // window. If even the kept tail alone is too big, stop cleanly with the guard's message instead
  // of spending a model call that the provider will reject with a context-length error.
  if (env.limits.contextWindow !== undefined && estimateMessagesChars(result.messages) / 4 >= env.limits.contextWindow) {
    return false;
  }
  env.messages.splice(0, env.messages.length, ...result.messages);
  env.usage.clearLastCall();
  await env.log("compaction/run", {
    summary: result.summary,
    keepRecent: settings.keepRecent,
    droppedMessages: result.droppedMessages,
  });
  await env.emit({ type: "compaction", droppedMessages: result.droppedMessages, summary: result.summary });
  return true;
}

interface TurnResult {
  message?: AssistantMessage;
  toolResults: ToolResult[];
  outcome?: LoopOutcome;
}

async function runTurn(env: LoopEnv, specs: ToolSpec[]): Promise<TurnResult> {
  const model = await streamModel(env, specs);
  const message = model.message;
  const calls = message ? toolCallsOf(message) : [];

  if (model.failure) {
    // A partially streamed message keeps only its text (see commitPartial), so no call is left dangling.
    const toolResults = await closeCalls(env, calls, () => textResult(INTERRUPTED_TEXT, true));
    const outcome: LoopOutcome =
      model.failure.kind === "cancelled"
        ? { stopReason: "cancelled" }
        : { stopReason: "error", error: model.failure.error };
    return { message, toolResults, outcome };
  }

  const stop = model.stop as LlmStopReason;
  if (stop === "refusal") {
    const toolResults = await closeCalls(env, calls, () =>
      textResult("Not executed: the model declined to continue.", true),
    );
    const sd = message?.stopDetails;
    const detail = sd?.explanation || sd?.category || undefined;
    return { message, toolResults, outcome: { stopReason: "refusal", ...(detail ? { detail } : {}) } };
  }
  if (stop === "max_tokens") {
    const toolResults = await closeCalls(env, calls, () =>
      textResult(
        "Not executed: the response was cut off by the output limit (max_tokens) before the tool call could be completed. Retry with a shorter call, or split the work into smaller steps.",
        true,
      ),
    );
    if (calls.length === 0) return { message, toolResults, outcome: { stopReason: "max_tokens" } };
    return { message, toolResults };
  }
  if (calls.length === 0) return { message, toolResults: [], outcome: { stopReason: "end_turn" } };

  if (env.limits.parallelTools && calls.length > 1) {
    return { message, toolResults: await processCallsParallel(env, calls) };
  }
  const toolResults: ToolResult[] = [];
  for (const call of calls) {
    if (env.signal.aborted) {
      toolResults.push(await processCall(env, call, async () => textResult(INTERRUPTED_TEXT, true)));
    } else {
      toolResults.push(await processCall(env, call, () => evaluateCall(env, call)));
    }
  }
  if (env.signal.aborted) return { message, toolResults, outcome: { stopReason: "cancelled" } };
  return { message, toolResults };
}

interface ModelResult {
  /** Assistant message committed to the history (undefined when nothing was produced). */
  message?: AssistantMessage;
  /** Model stop reason; defined only when the stream finished normally. */
  stop?: LlmStopReason;
  failure?: { kind: "error"; error: string } | { kind: "cancelled" };
}

async function streamModel(env: LoopEnv, specs: ToolSpec[]): Promise<ModelResult> {
  const content: Content[] = [];
  const rawArgs = new Map<string, string>();
  let started = false;

  const snapshot = (): AssistantMessage => ({
    role: "assistant",
    content: content.map((c) => ({ ...c })),
  });
  const ensureStart = async (): Promise<void> => {
    if (started) return;
    started = true;
    await env.emit({ type: "message_start", message: { role: "assistant", content: [] } });
  };

  const apply = (ev: StreamEvent): boolean => {
    switch (ev.type) {
      case "text_delta": {
        const last = content[content.length - 1];
        if (last && last.type === "text") last.text += ev.text;
        else content.push({ type: "text", text: ev.text });
        return true;
      }
      case "thinking_delta": {
        const last = content[content.length - 1];
        if (last && last.type === "thinking") last.text += ev.text;
        else content.push({ type: "thinking", text: ev.text });
        return true;
      }
      case "thinking_end": {
        // The signature belongs to the block that just ended: only the CURRENT last block counts.
        // (Searching deeper could stamp it onto an older block a later segment has superseded.)
        const last = content[content.length - 1];
        if (ev.signature !== undefined && last?.type === "thinking") {
          last.signature = ev.signature;
        }
        return true;
      }
      case "tool_call_start":
        content.push({ type: "tool_call", id: ev.id, name: ev.name, args: {} });
        rawArgs.set(ev.id, "");
        return true;
      case "tool_call_delta": {
        // Only accumulate; the JSON is parsed once, at tool_call_end.
        rawArgs.set(ev.id, (rawArgs.get(ev.id) ?? "") + ev.argsDelta);
        return true;
      }
      case "tool_call_end": {
        const call = findCall(content, ev.id);
        if (call) {
          const raw = (rawArgs.get(ev.id) ?? "").trim();
          if (raw === "") call.args = {};
          else {
            try {
              call.args = JSON.parse(raw);
            } catch (err) {
              call.args = {};
              call.argsError = messageOf(err);
            }
          }
        }
        return true;
      }
      default:
        return false;
    }
  };

  // Commits whatever streamed so far after an abort or a stream failure. Only text is kept: a tool
  // call without the provider blocks that came with it (for example a thinking block) must never be
  // replayed, so even completed calls are dropped.
  const commitPartial = async (): Promise<AssistantMessage | undefined> => {
    const kept = content.filter((c) => c.type === "text" && c.text !== "");
    if (kept.length === 0) {
      if (started) await env.emit({ type: "message_end", message: { role: "assistant", content: [] } });
      return undefined;
    }
    const message: AssistantMessage = { role: "assistant", content: kept };
    env.messages.push(message);
    await ensureStart();
    await env.emit({ type: "message_end", message });
    await env.log("assistant/message", {
      message,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    return message;
  };

  const fail = async (error: string): Promise<ModelResult> => {
    if (env.signal.aborted) return { message: await commitPartial(), failure: { kind: "cancelled" } };
    return { message: await commitPartial(), failure: { kind: "error", error } };
  };

  let iterator: AsyncIterator<StreamEvent> | undefined;
  try {
    iterator = env.llm
      .stream(
        {
          model: env.model,
          system: env.system,
          messages: env.messages.slice(),
          tools: specs,
          ...(env.maxTokens !== undefined ? { maxTokens: env.maxTokens } : {}),
        },
        env.signal,
      )
      [Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([iterator.next(), env.aborted]);
      if (next === ABORTED) {
        closeQuietly(iterator);
        return { message: await commitPartial(), failure: { kind: "cancelled" } };
      }
      if (next.done) return await fail("The model stream ended without a done event.");
      const ev = next.value;
      if (ev.type === "error") {
        closeQuietly(iterator);
        return await fail(ev.error);
      }
      if (ev.type === "done") {
        closeQuietly(iterator);
        const message: AssistantMessage = { ...ev.message, usage: ev.usage, stopReason: ev.stopReason };
        await ensureStart();
        env.messages.push(message);
        let cost: number | undefined;
        try {
          cost = env.costOf?.(env.model, ev.usage);
        } catch (err) {
          env.internalError(err);
        }
        env.usage.record(ev.usage, cost);
        await env.emit({ type: "message_end", message });
        await env.log("assistant/message", {
          message,
          usage: ev.usage,
          ...(cost !== undefined ? { cost } : {}),
        });
        return { message, stop: ev.stopReason };
      }
      await ensureStart();
      if (apply(ev)) await env.emit({ type: "message_update", message: snapshot(), delta: ev });
    }
  } catch (err) {
    if (iterator) closeQuietly(iterator);
    return await fail(messageOf(err));
  }
}

function findCall(content: Content[], id: string): ToolCallContent | undefined {
  for (const c of content) if (c.type === "tool_call" && c.id === id) return c;
  return undefined;
}

function closeQuietly(it: AsyncIterator<StreamEvent>): void {
  try {
    void Promise.resolve(it.return?.()).catch(() => {});
  } catch {
    // ignore
  }
}

/** Gives every call a result without executing it. */
async function closeCalls(
  env: LoopEnv,
  calls: ToolCallContent[],
  make: () => ToolResult,
): Promise<ToolResult[]> {
  const out: ToolResult[] = [];
  for (const call of calls) out.push(await processCall(env, call, async () => make()));
  return out;
}

/**
 * Common bookkeeping for one tool call: log, events, and the matching `tool` message.
 * `produce` must not throw.
 */
async function processCall(
  env: LoopEnv,
  call: ToolCallContent,
  produce: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const started = env.now();
  await env.log("tool/call", { toolCallId: call.id, name: call.name, args: call.args });
  await env.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.args });
  const result = await produce();
  const isError = result.isError === true;
  // History entry and log entry land together, BEFORE any emit is awaited: with parallel calls a
  // listener that delays this call's events must not let a later-finishing call overtake it in
  // the log, or replay order would diverge from the live history order.
  const message: ToolMessage = { role: "tool", toolCallId: call.id, content: result.content, isError };
  env.messages.push(message);
  const details = result.details;
  const outputPath =
    isPlainObject(details) && typeof details.outputPath === "string" ? details.outputPath : undefined;
  await env.log("tool/result", {
    toolCallId: call.id,
    isError,
    content: result.content,
    ...(outputPath !== undefined ? { outputPath } : {}),
  });
  await env.emit({
    type: "tool_execution_end",
    toolCallId: call.id,
    toolName: call.name,
    result,
    isError,
    durationMs: env.now() - started,
  });
  await env.emit({ type: "message_start", message });
  await env.emit({ type: "message_end", message });
  return result;
}

type PreparedCall = { ready: true; tool: Tool } | { ready: false; result: ToolResult };

/**
 * Validates one call and asks the permission gate. Split from execution so the parallel path
 * can ask every question sequentially first (one prompt at a time for the user) and only then
 * run the approved calls concurrently.
 */
async function prepareCall(env: LoopEnv, call: ToolCallContent): Promise<PreparedCall> {
  const interrupted = () => textResult(INTERRUPTED_TEXT, true);
  const tool = env.tools.find((t) => t.name === call.name);
  if (!tool) return { ready: false, result: textResult(`Unknown tool: ${call.name}`, true) };
  if (call.argsError !== undefined) {
    return {
      ready: false,
      result: textResult(
        `Invalid arguments for ${call.name}: the arguments were not valid JSON (${call.argsError}). Call the tool again with valid JSON.`,
        true,
      ),
    };
  }
  if (!isPlainObject(call.args)) {
    return {
      ready: false,
      result: textResult(`Invalid arguments for ${call.name}: the arguments must be a JSON object.`, true),
    };
  }

  // Permission gate.
  let decision: GateDecision;
  const gate = env.hooks.beforeToolCall;
  if (gate) {
    let describe: ReturnType<NonNullable<Tool["describe"]>> | undefined;
    if (tool.describe) {
      try {
        describe = tool.describe(call.args);
      } catch {
        describe = undefined;
      }
    }
    try {
      const info = { id: call.id, name: call.name, args: call.args, ...(describe ? { describe } : {}) };
      const raced = await Promise.race([gate(info, env.signal), env.aborted]);
      if (raced === ABORTED) return { ready: false, result: interrupted() };
      decision = raced;
    } catch (err) {
      env.internalError(err);
      decision = {
        decision: "deny",
        source: "default",
        reason: `the permission check failed (${messageOf(err)})`,
      };
    }
  } else {
    decision = { decision: "allow", source: "default" };
  }
  await env.log("permission/decision", {
    toolCallId: call.id,
    name: call.name,
    decision: decision.decision,
    source: decision.source,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
  });
  if (decision.decision === "deny") {
    return {
      ready: false,
      result: textResult(
        `Permission denied: ${decision.reason ?? "no reason given"}. Do not retry the same call; choose a different approach or ask the user.`,
        true,
      ),
    };
  }
  if (env.signal.aborted) return { ready: false, result: interrupted() };
  return { ready: true, tool };
}

/** Runs one approved tool call. Never throws. */
async function executePrepared(env: LoopEnv, call: ToolCallContent, tool: Tool): Promise<ToolResult> {
  const interrupted = () => textResult(INTERRUPTED_TEXT, true);
  // Never invoke a tool once aborted — in the parallel path approval can predate the abort by
  // several permission questions, and an approved-but-not-started tool must not run its effects.
  if (env.signal.aborted) return interrupted();
  let settled = false;
  let updates: Promise<void> = Promise.resolve();
  const onUpdate = (partial: unknown): void => {
    if (settled) return;
    updates = updates.then(() =>
      env.emit({ type: "tool_execution_update", toolCallId: call.id, toolName: call.name, partialResult: partial }),
    );
  };
  const run = (async () => tool.execute(call.id, call.args, env.signal, onUpdate))().then(
    (value) => ({ kind: "ok" as const, value }),
    (error: unknown) => ({ kind: "err" as const, error }),
  );
  const outcome = await Promise.race([run, env.aborted]);
  settled = true;
  await updates;
  if (outcome === ABORTED) return interrupted();
  if (outcome.kind === "err") {
    return env.signal.aborted ? interrupted() : textResult(messageOf(outcome.error), true);
  }
  const value = outcome.value;
  if (!isPlainObject(value) || !Array.isArray(value.content)) {
    return textResult(`Tool ${call.name} returned an invalid result.`, true);
  }
  return value as unknown as ToolResult;
}

/** Validates, gates and runs one tool call (the sequential path). Never throws. */
async function evaluateCall(env: LoopEnv, call: ToolCallContent): Promise<ToolResult> {
  const prepared = await prepareCall(env, call);
  if (!prepared.ready) return prepared.result;
  return executePrepared(env, call, prepared.tool);
}

/**
 * Parallel execution for one turn: gates are asked one by one in call order (the user never
 * sees overlapping questions), then the approved calls run concurrently. Results are returned
 * in call order; their `tool` messages land in history in completion order, which both APIs
 * accept because each result carries its call id.
 */
async function processCallsParallel(env: LoopEnv, calls: ToolCallContent[]): Promise<ToolResult[]> {
  const results: ToolResult[] = new Array(calls.length) as ToolResult[];
  const pending: { index: number; call: ToolCallContent; tool: Tool }[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    if (env.signal.aborted) {
      results[i] = await processCall(env, call, async () => textResult(INTERRUPTED_TEXT, true));
      continue;
    }
    const prepared = await prepareCall(env, call);
    if (!prepared.ready) {
      results[i] = await processCall(env, call, async () => prepared.result);
    } else {
      pending.push({ index: i, call, tool: prepared.tool });
    }
  }
  await Promise.all(
    pending.map(async (p) => {
      results[p.index] = await processCall(env, p.call, () => executePrepared(env, p.call, p.tool));
    }),
  );
  return results;
}
