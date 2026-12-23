// The agent loop: model calls and tool calls until the model stops or a guard, abort or error ends the prompt.

import type { AssistantMessage, LlmStopReason, Message, ToolCallContent, ToolSpec } from "../llm/types";
import { estimateMessagesChars, executeCompaction, resolveCompactionSettings } from "./compaction";
import { stripImageBlocks } from "./images";
import { INTERRUPTED_TEXT, textResult, type LoopEnv, type LoopOutcome } from "./loop-env";
import { createLoopGuard, DEFAULT_EXEMPT_TOOLS, DEFAULT_PROGRESS_TOOLS } from "./loop-guard";
import { overheadTokens, prunedRequest, streamModel } from "./loop-model";
import { allTokens, checkGuards, makeStatusLine } from "./loop-status";
import { closeCalls, evaluateCall, processCall, processCallsParallel } from "./loop-tools";
import type { EntryDataMap } from "./session-log";
import type { Tool, ToolResult } from "./types";

export {
  ABORTED,
  CONTEXT_LIMIT_FRACTION,
  createAbortedPromise,
  INTERRUPTED_TEXT,
  type LoopEnv,
  type LoopOutcome,
  type ResolvedLimits,
} from "./loop-env";

/** Room kept for the answer when the request sets no output limit (and at most a fifth of the window). */
const DEFAULT_OUTPUT_RESERVE_TOKENS = 8_000;
/** The history must grow by this fraction of the window before another automatic compaction. */
const RECOMPACT_GROWTH_FRACTION = 0.1;

/** Classifies a `max_tokens` stop into retry tool calls, continue text, or stop outright (F1-04). */
export function classifyLengthStop(message: AssistantMessage | undefined, calls: number): "continue" | "retry_tools" | "stop" {
  if (calls > 0) return "retry_tools";
  if (!message) return "stop";
  const hasText = message.content.some((c) => c.type === "text" && c.text.trim() !== "");
  return hasText ? "continue" : "stop";
}

function toolCallsOf(message: AssistantMessage): ToolCallContent[] {
  return message.content.filter((c): c is ToolCallContent => c.type === "tool_call");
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

/** Whether the history grew enough since the last compaction for another one to be worth it. */
function grewSinceCompaction(env: LoopEnv): boolean {
  const window = env.limits.contextWindow;
  if (env.compaction.mark === undefined || window === undefined) return true;
  return estimateMessagesChars(env.messages) / 4 - env.compaction.mark >= window * RECOMPACT_GROWTH_FRACTION;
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
  let lastMessage: AssistantMessage | undefined;
  const finish = (outcome: LoopOutcome): LoopOutcome => (lastMessage ? { ...outcome, message: lastMessage } : outcome);
  const promptStartedAt = env.now();
  env.promptStartedAt = promptStartedAt;
  env.pausedMs ??= 0;
  env.promptTokensStart ??= allTokens(env.usage.usage);
  env.stopNudges ??= 0;
  env.toolCallsSinceNudge ??= 0;
  env.lengthContinuationsUsed ??= 0;
  env.streamRulesFired ??= new Set();
  if (env.loopGuard) env.loopGuard.newPrompt();
  else {
    env.loopGuard = createLoopGuard({
      mode: env.limits.loopGuard ?? "advisory",
      progressTools: DEFAULT_PROGRESS_TOOLS,
      exempt: DEFAULT_EXEMPT_TOOLS,
    });
  }
  // A repeated result is only withheld while the model can still read the earlier copy.
  env.loopGuard.bindElided((id) => prunedRequest(env, env.messages, specs).elided.has(id));
  const injectUserText = async (text: string): Promise<void> => {
    const msg: Message = { role: "user", content: [{ type: "text", text }] };
    env.messages.push(msg);
    await env.emit({ type: "message_start", message: msg });
    await env.emit({ type: "message_end", message: msg });
    await env.log("user/message", { text });
  };
  for (;;) {
    if (env.signal.aborted) return finish({ stopReason: "cancelled" });
    // Steering texts queued while idle or during the previous turn enter the history here:
    // after the previous turn's tool results, before the next model call.
    if (env.takeSteering) {
      const steering = env.takeSteering();
      // The user steered: whatever looked like a loop before may not be one any more.
      if (steering.length > 0) env.loopGuard.reset();
      for (const text of steering) await injectUserText(text);
    }
    if (env.streamReminders && env.streamReminders.length > 0) {
      for (const text of env.streamReminders.splice(0)) await injectUserText(text);
    }
    const guard = checkGuards(env, modelCalls);
    if (guard?.detail === "context_limit" && !compactedSinceLastCall) {
      // Nearly out of window: make room by summarizing the older history, then call the model
      // anyway (the guard is bypassed for this one call; its reported usage re-arms the guard).
      // Right after a compaction that could not get far enough, compacting again would only burn
      // a summarizer call per turn: the history has to grow first.
      if (grewSinceCompaction(env)) {
        if (!(await tryCompact(env, specs))) return finish(guard);
        compactedSinceLastCall = true;
      }
    } else if (guard) {
      return finish(guard);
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
    lastMessage = turn.message ?? lastMessage;
    if (turn.streamInterrupt !== undefined) {
      await injectUserText(turn.streamInterrupt);
      continue;
    }
    if (turn.lengthContinue) {
      env.lengthContinuationsUsed = (env.lengthContinuationsUsed ?? 0) + 1;
      await injectUserText("Please continue exactly where you stopped.");
      continue;
    }
    if (turn.outcome) {
      // A steering text queued during this turn keeps the prompt alive past a normal end:
      // the model gets one more turn with the steering message in its history.
      if (turn.outcome.stopReason === "end_turn" && env.hasSteering?.()) continue;
      if (turn.outcome.stopReason === "end_turn" && env.hooks.beforeStop && mayNudge(env, modelCalls)) {
        let nudge: string | undefined;
        try {
          nudge = await env.hooks.beforeStop({
            nudges: env.stopNudges ?? 0,
            toolCallsSinceNudge: env.toolCallsSinceNudge ?? 0,
          });
        } catch (err) {
          env.internalError(err);
        }
        if (nudge !== undefined && nudge.trim() !== "") {
          env.stopNudges = (env.stopNudges ?? 0) + 1;
          env.toolCallsSinceNudge = 0;
          // It quotes check and hook output, which never went through a tool result.
          await injectUserText(env.redactor?.redact(nudge) ?? nudge);
          continue;
        }
      }
      return finish(turn.outcome);
    }
  }
}

/**
 * Whether the stop gate may ask for another turn: not after an abort or a refused call, not while a
 * follow-up waits, and not when a limit would end the prompt anyway (which would turn a finished answer
 * into a limit stop). A full context window is no limit here: the loop compacts it.
 */
function mayNudge(env: LoopEnv, modelCalls: number): boolean {
  if (env.signal.aborted || env.userDeclinedInPrompt || env.hasFollowUps?.()) return false;
  const limit = checkGuards(env, modelCalls);
  return limit === undefined || limit.detail === "context_limit";
}

/** `compaction/run` payload (`tailTrimChars` is optional and ignored by older readers). */
export type CompactionRunData = EntryDataMap["compaction/run"];

function outputReserve(env: LoopEnv): number {
  const window = env.limits.contextWindow ?? Number.POSITIVE_INFINITY;
  return Math.min(env.maxTokens ?? DEFAULT_OUTPUT_RESERVE_TOKENS, Math.floor(window / 5));
}

/**
 * Replaces the older history with a summary, in place, and records it in the log (replay reads
 * the same entry and does the same replacement). `false` when compaction is off or there is
 * nothing (smaller) to compact to.
 */
async function tryCompact(env: LoopEnv, specs: ToolSpec[]): Promise<boolean> {
  const settings = resolveCompactionSettings(env.limits.compaction);
  if (!settings.enabled) return false;
  const context = (await env.sessionContext?.()) ?? [];
  const outcome = await executeCompaction({
    messages: env.messages,
    settings,
    context,
    ...(env.limits.contextWindow !== undefined ? { contextWindow: env.limits.contextWindow } : {}),
    model: env.model,
    signal: env.signal,
    ...(env.compactWith ? { compactWith: env.compactWith } : {}),
    ...(env.costOf ? { costOf: env.costOf } : {}),
    // The summarizer's call says nothing about the window: totals only, `lastCall` stays untouched.
    recordUsage: (u, c) => env.usage.addExternal(u, c),
    internalError: (e) => env.internalError(e),
    requireFit: true,
    overheadTokens: overheadTokens(env, specs) + outputReserve(env),
    measure: (messages) => estimateMessagesChars(prunedRequest(env, messages, specs).messages),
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
  env.compaction.mark = estimateMessagesChars(env.messages) / 4;
  env.loopGuard?.reset(); // the earlier results the guard remembers are gone from the context
  // `keepRecent` is the tail actually kept (the ladder may have shrunk it) and `tailTrimChars` is set
  // when oversized tool results in the tail were cut: replay applies exactly the same cut.
  const data: CompactionRunData = {
    summary: outcome.summary,
    keepRecent: outcome.keepRecent,
    droppedMessages: outcome.droppedMessages,
    via: outcome.via,
    ...(outcome.tailTrimChars !== undefined ? { tailTrimChars: outcome.tailTrimChars } : {}),
    ...(outcome.context !== undefined ? { context: outcome.context } : {}),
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
  lengthContinue?: boolean;
  streamInterrupt?: string;
}

async function runTurn(env: LoopEnv, specs: ToolSpec[]): Promise<TurnResult> {
  let model = await streamModel(env, specs);
  const first = model.failure;
  if (first?.kind === "error" && first.errorKind === "context_overflow" && model.message === undefined) {
    // The provider says the request exceeded the window: compact once and call the model once more.
    if (await tryCompact(env, specs)) {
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
  if (model.interruptedByRule && env.streamInterruptMessage !== undefined) {
    const msg = env.streamInterruptMessage;
    env.streamInterruptMessage = undefined;
    return { message: model.message, toolResults: [], streamInterrupt: msg };
  }
  const message = model.message;
  const calls = message ? toolCallsOf(message) : [];

  if (model.failure) {
    // A partially streamed message keeps only its text (see commitPartial), so no call is left dangling.
    const toolResults = await closeCalls(env, calls, () => textResult(INTERRUPTED_TEXT, true));
    const outcome: LoopOutcome =
      model.failure.kind === "cancelled"
        ? { stopReason: "cancelled" }
        : {
            stopReason: "error",
            error: model.failure.error,
            ...(model.failure.detail !== undefined ? { detail: model.failure.detail } : {}),
          };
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
    const kind = classifyLengthStop(message, calls.length);
    const toolResults = await closeCalls(env, calls, () =>
      textResult(
        "Not executed: the response was cut off by the output limit (max_tokens) before the tool call could be completed. Retry with a shorter call, or split the work into smaller steps.",
        true,
      ),
    );
    if (kind === "continue") {
      const limit = env.limits.lengthContinuations ?? 0;
      if ((env.lengthContinuationsUsed ?? 0) < limit) {
        return { message, toolResults, lengthContinue: true };
      }
      return { message, toolResults, outcome: { stopReason: "max_tokens" } };
    }
    if (kind === "stop") return { message, toolResults, outcome: { stopReason: "max_tokens" } };
    return { message, toolResults };
  }
  if (calls.length === 0) return { message, toolResults: [], outcome: { stopReason: "end_turn" } };

  env.toolCallsSinceNudge = (env.toolCallsSinceNudge ?? 0) + calls.length;
  env.batch = calls.length > 1 ? {} : undefined; // the calls of this one reply, when there are several
  const concurrencyMode = env.limits.toolConcurrency ?? (env.limits.parallelTools ? "all" : "serial");
  if (concurrencyMode !== "serial" && calls.length > 1) {
    const toolResults = await processCallsParallel(env, calls, concurrencyMode, env.limits.maxParallel ?? 8);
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
