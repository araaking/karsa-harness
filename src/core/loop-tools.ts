// The tool calls of one turn: validation, the permission gate, execution and the result each call gets.

import type { Content, ToolCallContent, ToolMessage } from "../llm/types";
import { errorMessage } from "../shared/errors";
import { declaredArgNames, repairArgs, suggestToolName, unknownArgNames } from "./args-repair";
import type { GateDecision, ToolCallInfo } from "./hooks";
import { ABORTED, INTERRUPTED_TEXT, isPlainObject, textResult, type LoopEnv } from "./loop-env";
import { UNKNOWN_TOOL_DETAILS } from "./loop-guard";
import type { Tool, ToolResult } from "./types";

function redactContent(env: LoopEnv, toolName: string, content: Content[]): Content[] {
  const redactor = env.redactor;
  if (!redactor) return content;
  // Patterns are skipped for `read` so the model's subsequent `edit` matches exact file content.
  const mask = toolName === "read" ? redactor.redactValuesOnly : redactor.redact;
  return content.map((c) => (c.type === "text" ? { ...c, text: mask(c.text) } : c));
}

/** The `details.diff`/`diffs` an edit or write attaches for front ends is file text: masked like the preview. */
function redactDiffs(redact: (text: string) => string, details: unknown): unknown {
  if (!isPlainObject(details) || (details.diff === undefined && details.diffs === undefined)) return details;
  const one = (diff: unknown): unknown =>
    isPlainObject(diff)
      ? {
          ...diff,
          ...(typeof diff.oldText === "string" ? { oldText: redact(diff.oldText) } : {}),
          ...(typeof diff.newText === "string" ? { newText: redact(diff.newText) } : {}),
        }
      : diff;
  return {
    ...details,
    ...(details.diff !== undefined ? { diff: one(details.diff) } : {}),
    ...(Array.isArray(details.diffs) ? { diffs: details.diffs.map(one) } : {}),
  };
}

function redactResult(env: LoopEnv, toolName: string, result: ToolResult): ToolResult {
  const redactor = env.redactor;
  if (!redactor) return result;
  const out = { ...result, content: redactContent(env, toolName, result.content) };
  return result.details === undefined ? out : { ...out, details: redactDiffs(redactor.redact, result.details) };
}

/**
 * Masks what was added to a result after the tool's own output was masked: hook output (verify, `post_tool`,
 * nested instructions), an error text, Karsa's own notes. The blocks in `masked` were done already and stay
 * as they are, so the file text of a `read` result is still exact for the next `edit`.
 */
function redactAdded(env: LoopEnv, masked: readonly Content[], result: ToolResult): ToolResult {
  const redactor = env.redactor;
  if (!redactor) return result;
  const done = new Set(masked);
  const content = result.content.map((c) =>
    c.type === "text" && !done.has(c) ? { ...c, text: redactor.redact(c.text) } : c,
  );
  return { ...result, content };
}

function redactPartial(env: LoopEnv, toolName: string, partial: unknown): unknown {
  const redactor = env.redactor;
  if (!redactor || toolName === "read") return partial;
  if (typeof partial === "string") return redactor.redact(partial);
  // bash streams `{ output }`. A value split between two chunks is only caught in the final result.
  if (isPlainObject(partial) && typeof partial.output === "string") return { ...partial, output: redactor.redact(partial.output) };
  if (isPlainObject(partial) && Array.isArray(partial.content)) {
    return {
      ...partial,
      content: (partial.content as unknown[]).map((c) =>
        isPlainObject(c) && c.type === "text" && typeof c.text === "string"
          ? { ...c, text: redactor.redact(c.text) }
          : c,
      ),
    };
  }
  return partial;
}

/**
 * Feeds one finished call to the loop guard and applies its verdict to the result: a reminder is
 * appended, a stub replaces the content, a stop ends the prompt after this turn's results are in.
 * Interrupted results (the user cancelled) are never observed.
 */
function applyLoopGuard(env: LoopEnv, call: ToolCallContent, result: ToolResult): ToolResult {
  if (!env.loopGuard || env.signal.aborted) return result;
  const verdict = env.loopGuard.observe({ id: call.id, name: call.name, args: call.args }, result);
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

/** Gives every call a result without executing it. */
export async function closeCalls(
  env: LoopEnv,
  calls: ToolCallContent[],
  make: () => ToolResult,
): Promise<ToolResult[]> {
  const out: ToolResult[] = [];
  for (const call of calls) out.push(await processCall(env, call, async () => make()));
  return out;
}

/** The `tool/call` log entry and the start event: both happen before the call is judged or run. */
async function announceCall(env: LoopEnv, call: ToolCallContent): Promise<number> {
  const started = env.now();
  await env.log("tool/call", { toolCallId: call.id, name: call.name, args: call.args });
  await env.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.args });
  return started;
}

/**
 * Puts a call's result into the history and the log. Both land together, BEFORE anything is awaited by
 * an event listener, so the log keeps the order of the history. The parallel path calls this in call order.
 */
async function storeResult(env: LoopEnv, call: ToolCallContent, result: ToolResult): Promise<ToolMessage> {
  const isError = result.isError === true;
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
  return message;
}

async function emitEnd(env: LoopEnv, call: ToolCallContent, result: ToolResult, started: number): Promise<void> {
  await env.emit({
    type: "tool_execution_end",
    toolCallId: call.id,
    toolName: call.name,
    result,
    isError: result.isError === true,
    durationMs: env.now() - started,
  });
}

async function emitResultMessage(env: LoopEnv, message: ToolMessage): Promise<void> {
  await env.emit({ type: "message_start", message });
  await env.emit({ type: "message_end", message });
}

function failedResult(env: LoopEnv, call: ToolCallContent, err: unknown): ToolResult {
  env.internalError(err);
  return redactAdded(env, [], textResult(`Tool ${call.name} failed: ${errorMessage(err)}`, true));
}

/**
 * Common bookkeeping for one tool call: log, events, and the matching `tool` message. Whatever
 * `produce` does, the call gets a result: a call without one would make every later request invalid.
 */
export async function processCall(
  env: LoopEnv,
  call: ToolCallContent,
  produce: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const started = await announceCall(env, call);
  let result: ToolResult;
  try {
    result = await produce();
  } catch (err) {
    result = failedResult(env, call, err);
  }
  const message = await storeResult(env, call, result);
  await emitEnd(env, call, result, started);
  await emitResultMessage(env, message);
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
    let resources: ReturnType<NonNullable<Tool["resources"]>> | undefined;
    if (tool.resources) {
      try {
        resources = tool.resources(args);
      } catch {
        resources = undefined;
      }
    }
    // The preview is file text on its way to a front end: masked with the session's redactor.
    const redact = env.redactor?.redact;
    const preview = tool.preview
      ? async (sig?: AbortSignal) => {
          const made = await tool.preview!(args, sig, redact);
          return made && redact ? { ...made, diff: redact(made.diff) } : made;
        }
      : undefined;
    const waitStarted = env.now();
    try {
      const info: ToolCallInfo = {
        id: call.id,
        name: call.name,
        args,
        ...(describe ? { describe } : {}),
        ...(resources && resources.length > 0 ? { resources } : {}),
        ...(preview ? { preview } : {}),
        ...(env.batch ? { batch: env.batch } : {}),
      };
      const raced = await Promise.race([gate(info, env.signal), env.aborted]);
      env.pausedMs = (env.pausedMs ?? 0) + Math.max(0, env.now() - waitStarted);
      if (raced === ABORTED) return { ready: false, result: interrupted() };
      decision = raced;
    } catch (err) {
      env.pausedMs = (env.pausedMs ?? 0) + Math.max(0, env.now() - waitStarted);
      env.internalError(err);
      decision = {
        decision: "deny",
        source: "default",
        reason: `the permission check failed (${errorMessage(err)})`,
      };
    }
  } else {
    decision = { decision: "allow", source: "default" };
  }
  // A reason may quote a `pre_tool` hook's output: masked before it is logged or sent.
  const reason = decision.reason === undefined ? undefined : (env.redactor?.redact(decision.reason) ?? decision.reason);
  await env.log("permission/decision", {
    toolCallId: call.id,
    name: call.name,
    decision: decision.decision,
    source: decision.source,
    ...(reason !== undefined ? { reason } : {}),
  });
  if (decision.decision === "deny") {
    if (decision.source === "user") env.userDeclinedInPrompt = true;
    const hasUserNote = typeof reason === "string" && reason.startsWith("the user rejected this call:");
    const text = hasUserNote
      ? `Permission denied: ${reason}`
      : `Permission denied: ${reason ?? "no reason given"}. Do not retry the same call; choose a different approach or ask the user.`;
    return { ready: false, result: textResult(text, true) };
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
    const safePartial = redactPartial(env, call.name, partial);
    updates = updates.then(() =>
      env.emit({ type: "tool_execution_update", toolCallId: call.id, toolName: call.name, partialResult: safePartial }),
    );
  };
  const waitStarted = tool.waitsForUser === true ? env.now() : undefined;
  const run = (async () => tool.execute(call.id, call.args, env.signal, onUpdate))().then(
    (value) => ({ kind: "ok" as const, value }),
    (error: unknown) => ({ kind: "err" as const, error }),
  );
  const outcome = await Promise.race([run, env.aborted]);
  if (waitStarted !== undefined) env.pausedMs = (env.pausedMs ?? 0) + Math.max(0, env.now() - waitStarted);
  settled = true;
  await updates;
  if (outcome === ABORTED) return interrupted();
  if (outcome.kind === "err") {
    return env.signal.aborted ? interrupted() : redactResult(env, call.name, textResult(errorMessage(outcome.error), true));
  }
  const value = outcome.value;
  if (!isToolResult(value)) return textResult(`Tool ${call.name} returned an invalid result.`, true);
  // Redact immediately after execution, for BOTH success and error results.
  return redactResult(env, call.name, value);
}

/** Content blocks are checked once, here: a malformed one in the history would break every later request. */
function isToolResult(value: unknown): value is ToolResult {
  if (!isPlainObject(value) || !Array.isArray(value.content)) return false;
  return value.content.every(
    (c) =>
      isPlainObject(c) &&
      ((c.type === "text" && typeof c.text === "string") ||
        (c.type === "image" && typeof c.data === "string" && typeof c.mediaType === "string")),
  );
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
    if (raced === ABORTED) return result;
    if (isToolResult(raced)) return raced;
    env.internalError(new Error(`the hook after ${call.name} returned an invalid result`));
    return result;
  } catch (err) {
    env.internalError(err);
    return result;
  }
}

/**
 * Runs an approved call: the tool, the hooks after it, Karsa's notes. Everything the result ends up with is
 * masked here, before it is shown, stored or logged.
 */
async function runPrepared(env: LoopEnv, call: ToolCallContent, prepared: Extract<PreparedCall, { ready: true }>): Promise<ToolResult> {
  const executed = await executePrepared(env, prepared.call, prepared.tool);
  const hooked = await applyAfterToolCall(env, prepared.call, executed);
  return redactAdded(env, executed.content, applyLoopGuard(env, call, annotateResult(prepared, hooked)));
}

/** Validates, gates and runs one tool call (the sequential path). Never throws. */
export async function evaluateCall(env: LoopEnv, call: ToolCallContent): Promise<ToolResult> {
  const prepared = await prepareCall(env, call);
  if (!prepared.ready) return applyLoopGuard(env, call, prepared.result);
  return runPrepared(env, call, prepared);
}

const EXCLUSIVE_ALWAYS = new Set(["ask_user", "todo"]);

function callConcurrencyOf(tool: Tool | undefined, args: unknown): "shared" | "exclusive" {
  if (!tool || EXCLUSIVE_ALWAYS.has(tool.name)) return "exclusive";
  if (tool.concurrency) {
    try {
      return tool.concurrency(args);
    } catch {
      return "exclusive";
    }
  }
  return tool.readOnly === true ? "shared" : "exclusive";
}

/**
 * Splits a turn's prepared calls into execution batches:
 * - `serial`: one call per batch.
 * - `all`: parallel chunks up to `maxParallel`.
 * - `safe`: consecutive `shared` (read-only, non-exclusive) calls run in parallel chunks;
 *   every other call is a barrier that waits for earlier calls and blocks later ones.
 */
export function partitionToolBatches<T extends { call: ToolCallContent; prepared: Extract<PreparedCall, { ready: true }> }>(
  items: readonly T[],
  mode: "serial" | "safe" | "all",
  maxParallel = 8,
): T[][] {
  const cap = Math.max(1, maxParallel);
  if (mode === "serial") return items.map((item) => [item]);
  if (mode === "all") {
    const chunks: T[][] = [];
    for (let i = 0; i < items.length; i += cap) chunks.push(items.slice(i, i + cap));
    return chunks;
  }
  const batches: T[][] = [];
  let current: T[] = [];
  for (const item of items) {
    if (callConcurrencyOf(item.prepared.tool, item.prepared.call.args) === "shared") {
      current.push(item);
      if (current.length >= cap) {
        batches.push(current);
        current = [];
      }
    } else {
      if (current.length > 0) {
        batches.push(current);
        current = [];
      }
      batches.push([item]);
    }
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/**
 * Barrier-aware parallel execution for one turn: every call is announced and its gate asked
 * sequentially in call order (the user sees one question at a time), then the approved calls execute in
 * barrier batches respecting `mode` and `maxParallel`. Each call ends (event) as it completes; history,
 * log and returned results keep the call order, and a result is logged as soon as all earlier ones are.
 */
export async function processCallsParallel(
  env: LoopEnv,
  calls: ToolCallContent[],
  mode: "serial" | "safe" | "all" = "all",
  maxParallel = 8,
): Promise<ToolResult[]> {
  const started: number[] = [];
  const done: (ToolResult | undefined)[] = new Array(calls.length);
  const results: ToolResult[] = [];
  let storing: Promise<void> = Promise.resolve();
  const settle = async (index: number, result: ToolResult): Promise<void> => {
    await emitEnd(env, calls[index]!, result, started[index]!);
    done[index] = result;
    storing = storing.then(async () => {
      while (results.length < calls.length && done[results.length] !== undefined) {
        const next = results.length;
        results.push(done[next]!);
        await emitResultMessage(env, await storeResult(env, calls[next]!, done[next]!));
      }
    });
    await storing;
  };

  const pending: { index: number; call: ToolCallContent; prepared: Extract<PreparedCall, { ready: true }> }[] = [];
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i]!;
    started[i] = await announceCall(env, call);
    if (env.signal.aborted) {
      await settle(i, textResult(INTERRUPTED_TEXT, true));
      continue;
    }
    let prepared: PreparedCall;
    try {
      prepared = await prepareCall(env, call);
    } catch (err) {
      prepared = { ready: false, result: failedResult(env, call, err) };
    }
    if (!prepared.ready) await settle(i, applyLoopGuard(env, call, prepared.result));
    else pending.push({ index: i, call, prepared });
  }

  for (const batch of partitionToolBatches(pending, mode, maxParallel)) {
    await Promise.all(
      batch.map(async ({ index, call, prepared }) => {
        let result: ToolResult;
        try {
          result = await runPrepared(env, call, prepared);
        } catch (err) {
          result = failedResult(env, call, err);
        }
        await settle(index, result);
      }),
    );
  }
  return results;
}
