// The tool calls of one turn: validation, the permission gate, execution and the result each call gets.

import type { ToolCallContent, ToolMessage } from "../llm/types";
import { errorMessage } from "../shared/errors";
import { declaredArgNames, repairArgs, suggestToolName, unknownArgNames } from "./args-repair";
import type { GateDecision } from "./hooks";
import { ABORTED, INTERRUPTED_TEXT, isPlainObject, textResult, type LoopEnv } from "./loop-env";
import { UNKNOWN_TOOL_DETAILS } from "./loop-guard";
import type { Tool, ToolResult } from "./types";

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

/**
 * Common bookkeeping for one tool call: log, events, and the matching `tool` message. Whatever
 * `produce` does, the call gets a result: a call without one would make every later request invalid.
 */
export async function processCall(
  env: LoopEnv,
  call: ToolCallContent,
  produce: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const started = env.now();
  await env.log("tool/call", { toolCallId: call.id, name: call.name, args: call.args });
  await env.emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.args });
  let result: ToolResult;
  try {
    result = await produce();
  } catch (err) {
    env.internalError(err);
    result = textResult(`Tool ${call.name} failed: ${errorMessage(err)}`, true);
  }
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
        reason: `the permission check failed (${errorMessage(err)})`,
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
    return env.signal.aborted ? interrupted() : textResult(errorMessage(outcome.error), true);
  }
  const value = outcome.value;
  if (!isToolResult(value)) return textResult(`Tool ${call.name} returned an invalid result.`, true);
  return value;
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

/** Validates, gates and runs one tool call (the sequential path). Never throws. */
export async function evaluateCall(env: LoopEnv, call: ToolCallContent): Promise<ToolResult> {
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
export async function processCallsParallel(env: LoopEnv, calls: ToolCallContent[]): Promise<ToolResult[]> {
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
