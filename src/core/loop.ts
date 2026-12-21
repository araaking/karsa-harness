import type {
  AssistantMessage,
  Content,
  LlmClient,
  LlmErrorKind,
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
  executeCompaction,
  resolveCompactionSettings,
  type CompactionSettings,
  type CompactionSummaryResult,
} from "./compaction";
import { declaredArgNames, repairArgs, suggestToolName, unknownArgNames } from "./args-repair";
import type { AgentEvent } from "./events";
import { createLoopGuard, DEFAULT_EXEMPT_TOOLS, DEFAULT_PROGRESS_TOOLS, UNKNOWN_TOOL_DETAILS, type LoopGuard } from "./loop-guard";
import { stripImageBlocks } from "./images";
import { DEFAULT_PRUNE_SETTINGS, pruneForRequest, type PruneSettings } from "./prune";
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
  /** Pruning of old tool output in the outgoing request (never the history). Absent = defaults (on). */
  prune?: Partial<PruneSettings>;
  /** `advisory` (default): reminders only. `strict`: a detected loop also ends the prompt. */
  loopGuard?: "advisory" | "strict";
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
  /** Loop guard (repeat/cycle/failure-spiral detection); created by `runLoop`, lives one prompt. */
  loopGuard?: LoopGuard;
  /** Set when the loop guard (strict mode) decided the run must stop; `runTurn` ends the prompt on it. */
  loopStop?: string;
  /** Ephemeral per-turn status line for the model; set by `runLoop` before each model call. */
  statusLine?: string;
  /** Optional LLM summarizer for structured compaction (injected by the wiring layer). */
  compactWith?: (prompt: string, signal: AbortSignal) => Promise<CompactionSummaryResult | undefined>;
  /** Looks up the spill file saved for a previous tool call (for hard-cleared stubs). */
  spillPath?: (toolCallId: string) => string | undefined;
  /** Records the spill file path emitted by a tool result (so later requests can name it). */
  recordSpillPath?: (toolCallId: string, path: string) => void;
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

/**
 * Feeds one finished call to the loop guard and applies its verdict to the result: a reminder is
 * appended, a stub replaces the content, a stop ends the prompt after this turn's results are in.
 * Interrupted results (the user cancelled) are never observed.
 */
function applyLoopGuard(env: LoopEnv, call: ToolCallContent, result: ToolResult): ToolResult {
  if (!env.loopGuard || env.signal.aborted) return result;
  const verdict = env.loopGuard.observe({ name: call.name, args: call.args }, result);
  switch (verdict.kind) {
    case "none":
      return result;
    case "remind":
      return { ...result, content: [...result.content, { type: "text", text: verdict.text }] };
    case "stub":
      return { ...result, content: [{ type: "text", text: verdict.text }] };
    case "stop":
      env.loopStop ??= verdict.reason;
      return {
        ...result,
        content: [...result.content, { type: "text", text: `\n[loop-guard: stopping this run: ${verdict.reason}.]` }],
      };
  }
}

/**
 * One line of budget facts for the model (turn, context use, cost, elapsed), or undefined when
 * there is nothing honest to report yet. Ephemeral by design: it travels as `LlmRequest.trailer`
 * (never inside the messages), so history, the log, replay and the prompt-cache prefix never see it.
 */
function makeStatusLine(env: LoopEnv, modelCalls: number, startedAt: number): string | undefined {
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

const PROPERTY_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

function minifySchema(value: unknown, isPropertyMap: boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => minifySchema(item, false));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (isPropertyMap) {
        // Property/definition names (e.g. `properties.description`) are schema content, never docs.
        out[k] = minifySchema(v, false);
      } else {
        if (k === "description" && typeof v === "string") continue;
        out[k] = minifySchema(v, PROPERTY_MAPS.has(k));
      }
    }
    return out;
  }
  return value;
}

/**
 * The parameter schema as sent to the model: identical structure (types, required, enums) with
 * every nested `description` metadata field removed. Field descriptions are re-sent on every
 * model call; the tool's own top-level description and any property literally named
 * `"description"` are preserved.
 */
export function minifyToolParameters(parameters: unknown): unknown {
  return minifySchema(parameters, false);
}

/** Rough per-call token cost of a tool list as sent on the wire (~4 chars/token), after minification. */
export function estimateToolSpecsTokens(tools: readonly Tool[]): number {
  const specs = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: minifyToolParameters(t.parameters),
  }));
  return Math.round(JSON.stringify(specs).length / 4);
}

/** Runs model calls and tool calls until the model stops or a guard/abort/error ends the prompt. */
export async function runLoop(env: LoopEnv): Promise<LoopOutcome> {
  const specs: ToolSpec[] = env.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: minifyToolParameters(t.parameters) as ToolSpec["parameters"],
  }));
  let modelCalls = 0;
  let compactedSinceLastCall = false;
  const promptStartedAt = env.now();
  env.loopGuard ??= createLoopGuard({
    mode: env.limits.loopGuard ?? "advisory",
    progressTools: DEFAULT_PROGRESS_TOOLS,
    exempt: DEFAULT_EXEMPT_TOOLS,
  });
  for (;;) {
    if (env.signal.aborted) return { stopReason: "cancelled" };
    // Steering texts queued while idle or during the previous turn enter the history here:
    // after the previous turn's tool results, before the next model call.
    if (env.takeSteering) {
      const steering = env.takeSteering();
      // The user steered: whatever looked like a loop before may not be one any more.
      if (steering.length > 0) env.loopGuard.reset();
      for (const text of steering) {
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
    env.statusLine = makeStatusLine(env, modelCalls, promptStartedAt);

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

/** `compaction/run` payload (`tailTrimChars` is optional and ignored by older readers). */
export type CompactionRunData = EntryDataMap["compaction/run"];

/**
 * Replaces the older history with a summary, in place, and records it in the log (replay reads
 * the same entry and does the same replacement). `false` when compaction is off or there is
 * nothing (smaller) to compact to.
 */
async function tryCompact(env: LoopEnv): Promise<boolean> {
  const settings = resolveCompactionSettings(env.limits.compaction);
  if (!settings.enabled) return false;
  const outcome = await executeCompaction({
    messages: env.messages,
    settings,
    ...(env.limits.contextWindow !== undefined ? { contextWindow: env.limits.contextWindow } : {}),
    model: env.model,
    signal: env.signal,
    ...(env.compactWith ? { compactWith: env.compactWith } : {}),
    ...(env.costOf ? { costOf: env.costOf } : {}),
    // The summarizer's call says nothing about the window: totals only, `lastCall` stays untouched.
    recordUsage: (u, c) => env.usage.addExternal(u, c),
    internalError: (e) => env.internalError(e),
    requireFit: true,
  });
  if (!outcome) return false;
  if (env.hooks.beforeCompaction) {
    const dropped = env.messages.slice(0, outcome.droppedMessages);
    try {
      await env.hooks.beforeCompaction(dropped, env.signal);
    } catch (err) {
      env.internalError(err);
    }
  }
  env.messages.splice(0, env.messages.length, ...outcome.messages);
  env.usage.clearLastCall();
  env.loopGuard?.reset(); // the earlier results the guard remembers are gone from the context
  // `keepRecent` is the tail actually kept (the ladder may have shrunk it) and `tailTrimChars` is set
  // when oversized tool results in the tail were cut: replay applies exactly the same cut.
  const data: CompactionRunData = {
    summary: outcome.summary,
    keepRecent: outcome.keepRecent,
    droppedMessages: outcome.droppedMessages,
    via: outcome.via,
    ...(outcome.tailTrimChars !== undefined ? { tailTrimChars: outcome.tailTrimChars } : {}),
    ...(outcome.usage !== undefined ? { usage: outcome.usage } : {}),
    ...(outcome.cost !== undefined ? { cost: outcome.cost } : {}),
  };
  await env.log("compaction/run", data);
  await env.emit({ type: "compaction", droppedMessages: outcome.droppedMessages, summary: outcome.summary });
  return true;
}

interface TurnResult {
  message?: AssistantMessage;
  toolResults: ToolResult[];
  outcome?: LoopOutcome;
}

async function runTurn(env: LoopEnv, specs: ToolSpec[]): Promise<TurnResult> {
  let model = await streamModel(env, specs);
  const first = model.failure;
  if (first?.kind === "error" && first.errorKind === "context_overflow" && model.message === undefined) {
    // The provider says the request exceeded the window: compact once and call the model once more.
    if (await tryCompact(env)) {
      env.statusLine = undefined; // it described the pre-compaction window
      model = await streamModel(env, specs);
      const second = model.failure;
      if (second?.kind === "error" && second.errorKind === "context_overflow") {
        model = {
          ...model,
          failure: { ...second, error: `${second.error} (the context window is still exceeded after compacting the history)` },
        };
      }
    } else {
      model = {
        ...model,
        failure: {
          ...first,
          error: `${first.error} (the context window is full and the history could not be compacted any further; start a new session or remove large inputs)`,
        },
      };
    }
  }
  const rejected = model.failure;
  if (rejected?.kind === "error" && rejected.errorKind === "image_rejected" && model.message === undefined) {
    // The provider refused an image. Left in the history it would be re-sent (and refused) on every
    // later call and on resume: replace the images by a marker, log it (replay repeats it), retry once.
    const stripped = stripImageBlocks(env.messages);
    if (stripped.removed > 0) {
      env.messages.splice(0, env.messages.length, ...stripped.messages);
      const reason = rejected.error.length > 500 ? `${rejected.error.slice(0, 500)}…` : rejected.error;
      await env.log("history/strip-images", { reason, removed: stripped.removed });
      await env.emit({ type: "images_removed", removed: stripped.removed, reason });
      model = await streamModel(env, specs);
    }
  }
  if (model.empty) {
    // Empty answer (no text, no tool call): ask once more. A second one is an error, not a silent end.
    model = await streamModel(env, specs);
    if (model.empty) {
      return {
        toolResults: [],
        outcome: { stopReason: "error", error: "The model returned an empty response twice (no text and no tool call)." },
      };
    }
  }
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
    const toolResults = await processCallsParallel(env, calls);
    return loopStopped(env) ? { message, toolResults, outcome: loopStopped(env)! } : { message, toolResults };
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
  const stopped = loopStopped(env);
  return stopped ? { message, toolResults, outcome: stopped } : { message, toolResults };
}

/** The outcome for a run the loop guard stopped (strict mode), once every call of the turn has its result. */
function loopStopped(env: LoopEnv): LoopOutcome | undefined {
  if (env.loopStop === undefined || env.signal.aborted) return undefined;
  return { stopReason: "max_turn_requests", detail: "loop_detected", error: env.loopStop };
}

interface ModelResult {
  /** Assistant message committed to the history (undefined when nothing was produced). */
  message?: AssistantMessage;
  /** Model stop reason; defined only when the stream finished normally. */
  stop?: LlmStopReason;
  failure?: { kind: "error"; error: string; errorKind?: LlmErrorKind } | { kind: "cancelled" };
  /** The model ended its turn with no text and no tool call; nothing was committed to the history or the log. */
  empty?: boolean;
}

/** An answer that says nothing: no visible text and no tool call (thinking alone does not count). */
function isEmptyResponse(message: AssistantMessage, stop: LlmStopReason): boolean {
  if (stop !== "end_turn") return false;
  return !message.content.some(
    (c) => c.type === "tool_call" || (c.type === "text" && c.text.trim() !== ""),
  );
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

  const fail = async (error: string, errorKind?: LlmErrorKind): Promise<ModelResult> => {
    if (env.signal.aborted) return { message: await commitPartial(), failure: { kind: "cancelled" } };
    return {
      message: await commitPartial(),
      failure: { kind: "error", error, ...(errorKind !== undefined ? { errorKind } : {}) },
    };
  };

  let iterator: AsyncIterator<StreamEvent> | undefined;
  try {
    iterator = env.llm
      .stream(
        {
          model: env.model,
          system: env.system,
          // Pruned copy for the wire only; the live history, the log and replay keep the full output.
          messages: pruneForRequest(
            env.messages,
            {
              ...DEFAULT_PRUNE_SETTINGS,
              ...env.limits.prune,
              ...(env.spillPath ? { spillPath: env.spillPath } : {}),
            },
            {
              ...(env.limits.contextWindow !== undefined ? { contextWindow: env.limits.contextWindow } : {}),
              ...(env.usage.lastCall ? { lastCallTokens: contextTokens(env.usage.lastCall) } : {}),
              overheadTokens: Math.round((env.system.length + JSON.stringify(specs).length) / 4),
            },
          ),
          tools: specs,
          ...(env.statusLine !== undefined ? { trailer: env.statusLine } : {}),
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
        return await fail(ev.error, ev.kind);
      }
      if (ev.type === "done") {
        closeQuietly(iterator);
        const message: AssistantMessage = { ...ev.message, usage: ev.usage, stopReason: ev.stopReason };
        await ensureStart();
        const empty = isEmptyResponse(message, ev.stopReason);
        if (!empty) env.messages.push(message);
        let cost: number | undefined;
        if (ev.usageMissing) {
          // Nothing was measured: the guard gets a chars/4 estimate of the context, the cost stays unknown.
          const chars = env.system.length + JSON.stringify(specs).length + estimateMessagesChars(env.messages);
          env.usage.recordMissing(chars / 4);
        } else {
          try {
            cost = env.costOf?.(ev.model ?? env.model, ev.usage);
          } catch (err) {
            env.internalError(err);
          }
          env.usage.record(ev.usage, cost);
        }
        if (empty) {
          // The call was paid for (usage is recorded) but an empty message is never kept: it would
          // be replayed to the provider on every later call. The caller retries once.
          await env.emit({ type: "message_end", message: { role: "assistant", content: [] } });
          return { stop: ev.stopReason, empty: true };
        }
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
  if (outputPath !== undefined) env.recordSpillPath?.(call.id, outputPath);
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

type PreparedCall =
  | {
      ready: true;
      tool: Tool;
      /** The call as executed: the model's call with auto-repaired arguments (same object when none). */
      call: ToolCallContent;
      repairs: string[];
      unknownArgs: string[];
    }
  | { ready: false; result: ToolResult };

/**
 * Validates one call and asks the permission gate. Split from execution so the parallel path
 * can ask every question sequentially first (one prompt at a time for the user) and only then
 * run the approved calls concurrently.
 */
async function prepareCall(env: LoopEnv, call: ToolCallContent): Promise<PreparedCall> {
  const interrupted = () => textResult(INTERRUPTED_TEXT, true);
  const tool = env.tools.find((t) => t.name === call.name);
  if (!tool) {
    const names = env.tools.map((t) => t.name);
    const suggestion = suggestToolName(call.name, names);
    const hint =
      suggestion !== undefined
        ? `. Did you mean ${suggestion}?`
        : names.length > 0
          ? `. Available tools: ${names.join(", ")}.`
          : "";
    return {
      ready: false,
      result: { ...textResult(`Unknown tool: ${call.name}${hint}`, true), details: UNKNOWN_TOOL_DETAILS },
    };
  }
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

  // Auto-repair unambiguous slips (a number as a string, a stringified array, null for an optional
  // property) BEFORE describe and the gate, so permissions judge what will actually run. The log keeps
  // the model's own arguments (`processCall` records `call.args` as received).
  const fixed = repairArgs(tool.parameters, call.args);
  const effective: ToolCallContent = fixed.repairs.length > 0 ? { ...call, args: fixed.args } : call;
  const args = effective.args as Record<string, unknown>;
  const unknownArgs = unknownArgNames(tool.parameters, args);

  // Permission gate.
  let decision: GateDecision;
  const gate = env.hooks.beforeToolCall;
  if (gate) {
    let describe: ReturnType<NonNullable<Tool["describe"]>> | undefined;
    if (tool.describe) {
      try {
        describe = tool.describe(args);
      } catch {
        describe = undefined;
      }
    }
    try {
      const info = { id: call.id, name: call.name, args, ...(describe ? { describe } : {}) };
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
  return { ready: true, tool, call: effective, repairs: fixed.repairs, unknownArgs };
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

/**
 * Makes repairs and ignored arguments visible: the repairs go to `details.repairs` (UIs, events; not
 * the model, to save tokens), and one line about ignored unknown arguments goes to the successful
 * result so the model learns the real parameter names.
 */
function annotateResult(prepared: Extract<PreparedCall, { ready: true }>, result: ToolResult): ToolResult {
  let out = result;
  if (prepared.repairs.length > 0) {
    const d = result.details;
    if (d === undefined) out = { ...out, details: { repairs: prepared.repairs } };
    else if (isPlainObject(d)) out = { ...out, details: { ...d, repairs: prepared.repairs } };
  }
  if (prepared.unknownArgs.length > 0 && result.isError !== true) {
    const valid = declaredArgNames(prepared.tool.parameters);
    const line = `[ignored unknown argument(s): ${prepared.unknownArgs.join(", ")}.${valid.length > 0 ? ` Valid: ${valid.join(", ")}` : ""}]`;
    out = { ...out, content: [...out.content, { type: "text", text: `\n${line}` }] };
  }
  return out;
}

/** Applies the optional `afterToolCall` hook (successful results only); never throws. */
async function applyAfterToolCall(env: LoopEnv, call: ToolCallContent, result: ToolResult): Promise<ToolResult> {
  const hook = env.hooks.afterToolCall;
  if (!hook || result.isError === true || env.signal.aborted) return result;
  try {
    const raced = await Promise.race([hook({ id: call.id, name: call.name, args: call.args }, result, env.signal), env.aborted]);
    return raced === ABORTED ? result : raced;
  } catch (err) {
    env.internalError(err);
    return result;
  }
}

/** Validates, gates and runs one tool call (the sequential path). Never throws. */
async function evaluateCall(env: LoopEnv, call: ToolCallContent): Promise<ToolResult> {
  const prepared = await prepareCall(env, call);
  if (!prepared.ready) return applyLoopGuard(env, call, prepared.result);
  const executed = await executePrepared(env, prepared.call, prepared.tool);
  return applyLoopGuard(env, call, annotateResult(prepared, await applyAfterToolCall(env, prepared.call, executed)));
}

/**
 * Parallel execution for one turn: gates are asked one by one in call order (the user never
 * sees overlapping questions), then the approved calls run concurrently. Results are returned
 * in call order; their `tool` messages land in history in completion order, which both APIs
 * accept because each result carries its call id.
 */
async function processCallsParallel(env: LoopEnv, calls: ToolCallContent[]): Promise<ToolResult[]> {
  const results: ToolResult[] = new Array(calls.length) as ToolResult[];
  const pending: { index: number; call: ToolCallContent; prepared: Extract<PreparedCall, { ready: true }> }[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    if (env.signal.aborted) {
      results[i] = await processCall(env, call, async () => textResult(INTERRUPTED_TEXT, true));
      continue;
    }
    const prepared = await prepareCall(env, call);
    if (!prepared.ready) {
      results[i] = await processCall(env, call, async () => applyLoopGuard(env, call, prepared.result));
    } else {
      pending.push({ index: i, call, prepared });
    }
  }
  await Promise.all(
    pending.map(async (p) => {
      results[p.index] = await processCall(env, p.call, async () => {
        const executed = annotateResult(
          p.prepared,
          await applyAfterToolCall(env, p.prepared.call, await executePrepared(env, p.prepared.call, p.prepared.tool)),
        );
        // Observed as each call finishes (the result must be final before its message is logged).
        return applyLoopGuard(env, p.call, executed);
      });
    }),
  );
  return results;
}
