// One model call: the pruned request, the stream, what gets committed to the history and what it cost.

import type {
  AssistantMessage,
  Content,
  LlmErrorKind,
  LlmStopReason,
  Message,
  StreamEvent,
  ToolCallContent,
  ToolSpec,
  Usage,
} from "../llm/types";
import { errorMessage } from "../shared/errors";
import { estimateMessagesChars } from "./compaction";
import { ABORTED, type LoopEnv } from "./loop-env";
import { DEFAULT_PRUNE_SETTINGS, planPrune, type PrunePlan } from "./prune";
import { createRepetitionDetector, createStreamRuleMatcher } from "./repetition";
import { contextTokens } from "./usage";

/** What the next request sends: the history with old tool output pruned. */
export function prunedRequest(env: LoopEnv, messages: readonly Message[], specs: ToolSpec[]): PrunePlan {
  const lastCall = env.usage.lastCall;
  return planPrune(
    messages,
    { ...DEFAULT_PRUNE_SETTINGS, ...env.limits.prune, ...(env.spillPath ? { spillPath: env.spillPath } : {}) },
    {
      ...(env.limits.contextWindow !== undefined ? { contextWindow: env.limits.contextWindow } : {}),
      ...(lastCall ? { lastCallTokens: contextTokens(lastCall) } : {}),
      overheadTokens: overheadTokens(env, specs),
    },
  );
}

/** Tokens the system prompt and the tool specs take on every request. */
export function overheadTokens(env: LoopEnv, specs: ToolSpec[]): number {
  return Math.round((env.system.length + JSON.stringify(specs).length) / 4);
}

export interface ModelResult {
  /** Assistant message committed to the history (undefined when nothing was produced). */
  message?: AssistantMessage;
  /** Model stop reason; defined only when the stream finished normally. */
  stop?: LlmStopReason;
  failure?: { kind: "error"; error: string; errorKind?: LlmErrorKind; detail?: string } | { kind: "cancelled" };
  /** The model ended its turn with no text and no tool call; nothing was committed to the history or the log. */
  empty?: boolean;
  /** A blocking stream rule interrupted generation; caller should inject `env.streamInterruptMessage` and retry. */
  interruptedByRule?: boolean;
}

/** An answer that says nothing: no visible text and no tool call (thinking alone does not count). */
function isEmptyResponse(message: AssistantMessage, stop: LlmStopReason): boolean {
  if (stop !== "end_turn") return false;
  return !message.content.some(
    (c) => c.type === "tool_call" || (c.type === "text" && c.text.trim() !== ""),
  );
}

export async function streamModel(env: LoopEnv, specs: ToolSpec[]): Promise<ModelResult> {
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
              call.argsError = errorMessage(err);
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
    const kept = content.filter((c) => c.type === "text" && c.text.trim() !== "");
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

  const plan = prunedRequest(env, env.messages, specs);
  /** Chars of the request as sent, for calls the provider did not measure. */
  const sentChars = () => env.system.length + JSON.stringify(specs).length + estimateMessagesChars(plan.messages);
  let reported: Usage | undefined;

  // A failed or cancelled call was still billed for what it read and wrote: count what the provider
  // reported, and estimate what it did not. A call that never produced anything is not counted.
  const recordAttempt = async (reason: "failed" | "cancelled"): Promise<void> => {
    if (!reported && content.length === 0) return;
    let chars = 0;
    for (const c of content) if (c.type === "text" || c.type === "thinking") chars += c.text.length;
    for (const raw of rawArgs.values()) chars += raw.length;
    const output = Math.ceil(chars / 4);
    const usage: Usage = reported
      ? { ...reported, output: Math.max(reported.output, output) }
      : { input: Math.ceil(sentChars() / 4), output, cacheRead: 0, cacheWrite: 0 };
    await recordUnkept(env, reason, usage, !reported || output > reported.output);
  };

  const cancelled = async (): Promise<ModelResult> => {
    await recordAttempt("cancelled");
    return { message: await commitPartial(), failure: { kind: "cancelled" } };
  };

  const fail = async (error: string, errorKind?: LlmErrorKind, detail?: string): Promise<ModelResult> => {
    if (env.signal.aborted) return cancelled();
    await recordAttempt("failed");
    return {
      message: await commitPartial(),
      failure: {
        kind: "error",
        error,
        ...(errorKind !== undefined ? { errorKind } : {}),
        ...(detail !== undefined ? { detail } : {}),
      },
    };
  };

  const repetition = env.limits.repetitionGuard === "abort" ? createRepetitionDetector() : undefined;
  // One matcher per call (its windows), one `fired` set per prompt: a rule interrupts or reminds once.
  const ruleMatcher =
    env.streamRules && env.streamRules.length > 0 ? createStreamRuleMatcher(env.streamRules, env.streamRulesFired) : undefined;
  const streamAbort = new AbortController();
  const onParentAbort = (): void => streamAbort.abort();
  env.signal.addEventListener("abort", onParentAbort, { once: true });
  if (env.signal.aborted) streamAbort.abort();

  let iterator: AsyncIterator<StreamEvent> | undefined;
  // One abort listener for the whole stream: a `Promise.race` per event would keep memory per event.
  let wake: ((v: typeof ABORTED) => void) | undefined;
  const onAbort = (): void => wake?.(ABORTED);
  streamAbort.signal.addEventListener("abort", onAbort, { once: true });
  const nextOrAbort = (p: Promise<IteratorResult<StreamEvent>>): Promise<IteratorResult<StreamEvent> | typeof ABORTED> =>
    new Promise((resolve, reject) => {
      wake = resolve;
      p.then(resolve, reject);
      if (streamAbort.signal.aborted) resolve(ABORTED);
    });
  try {
    iterator = env.llm
      .stream(
        {
          model: env.model,
          system: env.system,
          // Pruned copy for the wire only; the live history, the log and replay keep the full output.
          messages: plan.messages,
          ...(plan.anchors.length > 0 ? { cacheAnchors: plan.anchors } : {}),
          onUsage: (u: Usage) => {
            reported = { ...u };
          },
          onRetry: (retry) => {
            if (!env.signal.aborted) void Promise.resolve(env.emit({ type: "retry", ...retry })).catch(() => {});
          },
          tools: specs,
          ...(env.statusLine !== undefined ? { trailer: env.statusLine } : {}),
          ...(env.maxTokens !== undefined ? { maxTokens: env.maxTokens } : {}),
          ...(env.effort !== undefined ? { effort: env.effort } : {}),
        },
        streamAbort.signal,
      )
      [Symbol.asyncIterator]();
    for (;;) {
      const next = await nextOrAbort(iterator.next());
      if (next === ABORTED) {
        closeQuietly(iterator);
        return await cancelled();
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
          env.usage.recordMissing((sentChars() + (empty ? 0 : estimateMessagesChars([message]))) / 4);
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
          if (!ev.usageMissing) await env.log("usage/record", { reason: "empty", usage: ev.usage, ...(cost !== undefined ? { cost } : {}) });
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
      if (apply(ev)) {
        await env.emit({ type: "message_update", message: snapshot(), delta: ev });
        if (repetition) {
          const rep =
            ev.type === "text_delta"
              ? repetition.push("text", ev.text)
              : ev.type === "thinking_delta"
                ? repetition.push("thinking", ev.text)
                : ev.type === "tool_call_delta"
                  ? repetition.push("args", ev.argsDelta)
                  : undefined;
          if (rep === "repeat") {
            streamAbort.abort();
            closeQuietly(iterator);
            return await fail(
              "Stopped: degenerate repetition detected in model output.",
              undefined,
              "repetition",
            );
          }
        }
        if (ruleMatcher && (ev.type === "text_delta" || ev.type === "tool_call_delta")) {
          const hits = ruleMatcher.push(ev.type === "text_delta" ? "text" : "args", ev.type === "text_delta" ? ev.text : ev.argsDelta);
          for (const hit of hits) {
            if (hit.interrupt) {
              streamAbort.abort();
              closeQuietly(iterator);
              await recordAttempt("cancelled");
              env.streamInterruptMessage = hit.message;
              return { message: await commitPartial(), interruptedByRule: true };
            }
            env.streamReminders ??= [];
            env.streamReminders.push(hit.message);
          }
        }
      }
    }
  } catch (err) {
    if (iterator) closeQuietly(iterator);
    return await fail(errorMessage(err));
  } finally {
    env.signal.removeEventListener("abort", onParentAbort);
    streamAbort.signal.removeEventListener("abort", onAbort);
  }
}

/** Counts and logs what a call spent when nothing of it stays in the history. */
async function recordUnkept(env: LoopEnv, reason: "failed" | "cancelled", usage: Usage, estimated: boolean): Promise<void> {
  let cost: number | undefined;
  try {
    cost = env.costOf?.(env.model, usage);
  } catch (err) {
    env.internalError(err);
  }
  // Totals only: a partial call says nothing reliable about the window.
  env.usage.addExternal(usage, cost);
  await env.log("usage/record", { reason, usage, ...(cost !== undefined ? { cost } : {}), ...(estimated ? { estimated } : {}) });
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
