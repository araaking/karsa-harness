// The agent of a session whose work an external engine does: what `Agent` is to Karsa's own loop.
// It runs one turn of the driver per prompt, mirrors the conversation into the session log in the same
// shapes Karsa writes (so resume, search and replay work), and keeps usage and Claude's cost estimate.
//
// History changes only through `messageFromEntry` on the very data that is logged: the live messages
// are exactly what replaying the log gives.
//
// Log order of one turn: assistant/message, tool/call*, permission/decision*, tool/result*. Events that
// arrive before the message ended are held back in that order.

import {
  addUsage,
  emptyUsage,
  INTERRUPTED_TEXT,
  messageFromEntry,
  type AgentEvent,
  type AgentLike,
  type AgentListener,
  type Content,
  type EntryDataMap,
  type EntryType,
  type Message,
  type PromptResult,
  type SecretRedactor,
  type SessionLog,
  type ToolResult,
  type TurnSnapshot,
  type Usage,
} from "../../core";
import { errorMessage } from "../../shared/errors";
import type { EngineDriver, EngineEvent, EngineTurnResult, SubagentActivity } from "./engine-types";

/** Tool output kept in the log and the history, per result. */
export const MAX_RESULT_BYTES = 32 * 1024;

type AssistantMessage = Extract<Message, { role: "assistant" }>;

export interface ExternalAgentOptions {
  driver: EngineDriver;
  log: SessionLog;
  model: string;
  /** Model calls of one prompt, for the explanation of a turn limit. */
  maxTurns: number;
  sessionId: string;
  /** The engine's conversation id as the log has it. */
  externalId: string;
  now: () => number;
  onWarning: (message: string) => void;
  redactor?: SecretRedactor | undefined;
  /** Runs before a prompt's message is sent (the checkpoint snapshot). */
  beforeSend?: ((signal: AbortSignal) => Promise<void>) | undefined;
  onTurnEnd?: ((snapshot: TurnSnapshot) => Promise<void>) | undefined;
  /** Why no work may be done now (the emergency stop): refuses prompts and ends a running one. */
  halted?: (() => string | undefined) | undefined;
  maxWallS?: number | undefined;
  /** A resumed session. */
  resume?: { messages: readonly Message[]; usage: Usage; costUsd: number; lastCall?: Usage | undefined } | undefined;
}

interface Call {
  name: string;
  args: unknown;
}

/** One assistant message with its tool calls and their results. */
interface Turn {
  message: AssistantMessage;
  /** The `message_end` was passed on and the message logged. */
  committed: boolean;
  calls: Map<string, Call>;
  results: Map<string, ToolResult>;
  written: Set<string>;
  /** Logged after the assistant message, in this order. */
  toolCalls: (() => Promise<void>)[];
  decisions: (() => Promise<void>)[];
}

const textBlock = (text: string): Content => ({ type: "text", text });
const textOf = (m: Message | undefined): string => m?.content.map((c) => (c.type === "text" ? c.text : "")).join("") ?? "";
const callIds = (m: AssistantMessage): string[] => m.content.flatMap((c) => (c.type === "tool_call" ? [c.id] : []));

/** Text blocks cut so that together they stay under `MAX_RESULT_BYTES`. */
function capContent(content: readonly Content[]): Content[] {
  let room = MAX_RESULT_BYTES;
  return content.map((c) => {
    if (c.type !== "text") return c;
    const bytes = Buffer.byteLength(c.text);
    if (bytes <= room) {
      room -= bytes;
      return c;
    }
    const kept = Buffer.from(c.text).subarray(0, room).toString("utf8").replace(/\uFFFD+$/, "");
    room = 0;
    return textBlock(`${kept}\n[... ${bytes - Buffer.byteLength(kept)} more bytes are not stored]`);
  });
}

export class ExternalAgent implements AgentLike {
  private readonly history: Message[] = [];
  private readonly listeners = new Set<AgentListener>();
  private controller: AbortController | undefined;
  private activeRun: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private readonly steering: string[] = [];
  private followUps: { text: string; resolve: (r: PromptResult) => void; reject: (e: unknown) => void }[] = [];
  private turn: Turn | undefined;
  private readonly subCalls = new Map<string, Call>();
  private totalUsage: Usage = emptyUsage();
  private lastCall: Usage | undefined;
  private costSum = 0;
  /** The engine's last running total; a resumed conversation continues from what was counted. */
  private engineTotal = 0;
  private unpriced = 0;
  private currentModel: string;
  private window: number | undefined;
  private externalId: string;

  constructor(private readonly opts: ExternalAgentOptions) {
    this.currentModel = opts.model;
    this.externalId = opts.externalId;
    const r = opts.resume;
    if (r) {
      this.history.push(...r.messages);
      this.totalUsage = { ...r.usage };
      this.costSum = r.costUsd;
      this.engineTotal = r.costUsd;
      this.lastCall = r.lastCall;
    }
  }

  /** The engine's id of this conversation (a rebind changes it). */
  get conversationId(): string {
    return this.externalId;
  }
  /** Aborted when the running prompt is; what waits on behalf of its turn ends with it. */
  get turnSignal(): AbortSignal | undefined {
    return this.controller?.signal;
  }
  get running(): boolean {
    return this.controller !== undefined;
  }
  get messages(): readonly Message[] {
    return this.history.slice();
  }
  get model(): string {
    return this.currentModel;
  }
  get maxTurns(): number {
    return this.opts.maxTurns;
  }
  get contextWindow(): number | undefined {
    return this.window;
  }
  /** Claude's own estimate; unknown once a turn came without one. */
  get cost(): number | undefined {
    return this.unpriced > 0 ? undefined : this.costSum;
  }
  get knownCost(): number {
    return this.costSum;
  }
  get unpricedCalls(): number {
    return this.unpriced;
  }
  get usage(): Usage {
    return { ...this.totalUsage };
  }
  get lastCallUsage(): Usage | undefined {
    return this.lastCall;
  }
  get logSeq(): number {
    return this.opts.log.lastSeq;
  }

  subscribe(listener: AgentListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  abort(): void {
    this.controller?.abort();
  }

  steer(text: string): void {
    this.steering.push(text);
  }

  unsteer(text: string): void {
    const at = this.steering.lastIndexOf(text);
    if (at >= 0) this.steering.splice(at, 1);
  }

  followUp(text: string): Promise<PromptResult> {
    if (!this.controller) return this.prompt(text);
    return new Promise((resolve, reject) => this.followUps.push({ text, resolve, reject }));
  }

  clearFollowUps(): number {
    const dropped = this.followUps.splice(0);
    for (const item of dropped) item.resolve({ stopReason: "cancelled" });
    return dropped.length;
  }

  prompt(text: string): Promise<PromptResult> {
    return this.start(text);
  }

  promptContent(parts: Content[]): Promise<PromptResult> {
    if (parts.length === 0) throw new Error("promptContent needs at least one content part.");
    return this.start(parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n"), parts);
  }

  async recordCheckpoint(ref: string, atSeq?: number): Promise<number> {
    const last = this.opts.log.lastSeq;
    const seq = atSeq !== undefined && Number.isInteger(atSeq) && atSeq >= 0 && atSeq <= last ? atSeq : last;
    await this.opts.log.append("checkpoint/taken", { ref, atSeq: seq });
    return seq;
  }

  /** The tool calls of the running turn that have no result yet, sub-agents' own included. */
  openCalls(): (Call & { id: string })[] {
    const own = [...(this.turn?.calls ?? [])].filter(([id]) => !this.turn!.results.has(id));
    return [...own, ...this.subCalls].map(([id, c]) => ({ id, ...c }));
  }

  /** Logs the answer to a permission question, after the message whose call it is about. */
  async logPermission(data: EntryDataMap["permission/decision"]): Promise<void> {
    const write = () => this.append("permission/decision", data);
    if (this.turn && !this.turn.committed) this.turn.decisions.push(write);
    else await write();
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.controller?.abort();
      await this.activeRun?.catch(() => {});
      await this.opts.driver.close();
      await this.opts.log.close();
    })();
    return this.closing;
  }

  private start(text: string, parts?: Content[]): Promise<PromptResult> {
    const run = this.runPrompts(text, parts);
    this.activeRun = run;
    return run;
  }

  private async runPrompts(text: string, parts?: Content[]): Promise<PromptResult> {
    if (this.closing) throw new Error("Agent is closed.");
    if (this.controller) throw new Error("Agent is already running a prompt.");
    const controller = new AbortController();
    this.controller = controller;
    try {
      const first = await this.run(controller, text, parts);
      while (this.followUps.length > 0 && !controller.signal.aborted) {
        const next = this.followUps.shift()!;
        try {
          next.resolve(await this.run(controller, next.text));
        } catch (err) {
          next.reject(err);
        }
      }
      return first;
    } finally {
      if (controller.signal.aborted) {
        this.steering.length = 0;
        for (const next of this.followUps.splice(0)) next.resolve({ stopReason: "cancelled" });
      }
      this.controller = undefined;
    }
  }

  private async run(controller: AbortController, text: string, parts?: Content[]): Promise<PromptResult> {
    const signal = controller.signal;
    const { log } = this.opts;
    // Steering queued before this prompt goes with it; what arrives from now on comes after its turn.
    const early = this.steering.splice(0);
    await log.writeHeader();
    await this.emit({ type: "agent_start" });
    let wallHit = false;
    const wall =
      this.opts.maxWallS !== undefined
        ? setTimeout(() => {
            wallHit = true;
            controller.abort();
          }, this.opts.maxWallS * 1000)
        : undefined;
    let result: PromptResult;
    try {
      const halted = this.opts.halted?.();
      if (halted !== undefined) {
        this.steering.unshift(...early);
        result = { stopReason: "error", error: halted };
      } else {
        await this.waitBeforeSend(signal);
        if (signal.aborted) result = { stopReason: "cancelled" };
        else result = await this.converse(signal, parts ?? [textBlock(text)], { text, ...(parts ? { parts } : {}) }, early);
      }
    } catch (err) {
      this.warn(err);
      result = { stopReason: "error", error: errorMessage(err) };
    } finally {
      clearTimeout(wall);
    }
    if (wallHit && result.stopReason === "cancelled") {
      result = { stopReason: "max_turn_requests", detail: "max_wall", error: `Stopped: wall-clock limit of ${this.opts.maxWallS}s reached.` };
    }
    await this.append("turn/end", { reason: result.stopReason, ...(result.detail !== undefined ? { detail: result.detail } : {}) });
    await this.emit({ type: "agent_end", ...result });
    if (this.opts.onTurnEnd) {
      try {
        const messages = this.history.slice();
        await this.opts.onTurnEnd({
          sessionId: this.opts.sessionId,
          userText: text,
          assistantText: textOf(messages.findLast((m) => m.role === "assistant")),
          messages,
          stopReason: result.stopReason,
        });
      } catch (err) {
        this.warn(err);
      }
    }
    return result;
  }

  /** The snapshot before Claude may change a file; a cancel does not wait for it. */
  private async waitBeforeSend(signal: AbortSignal): Promise<void> {
    if (!this.opts.beforeSend) return;
    try {
      await this.opts.beforeSend(signal);
    } catch (err) {
      this.warn(err);
    }
  }

  private async converse(
    signal: AbortSignal,
    content: Content[],
    user: EntryDataMap["user/message"],
    early: readonly string[],
  ): Promise<PromptResult> {
    await this.addUser(user);
    let result = await this.drive(signal, [...content, ...(await this.addSteering(early))]);
    // What was typed meanwhile goes to Claude next, within the same prompt.
    while (!signal.aborted && this.steering.length > 0) result = await this.drive(signal, await this.addSteering(this.steering.splice(0)));
    return result;
  }

  private async addSteering(texts: readonly string[]): Promise<Content[]> {
    for (const text of texts) await this.addUser({ text });
    return texts.map(textBlock);
  }

  private async addUser(data: EntryDataMap["user/message"]): Promise<void> {
    const message = messageFromEntry("user/message", data)!;
    this.history.push(message);
    await this.emit({ type: "message_start", message });
    await this.emit({ type: "message_end", message });
    await this.append("user/message", data);
  }

  private async drive(signal: AbortSignal, content: Content[]): Promise<PromptResult> {
    let outcome: EngineTurnResult;
    try {
      outcome = await this.opts.driver.prompt({ content, emit: (e) => this.onEvent(e) }, signal);
    } catch (err) {
      outcome = { stopReason: "error", error: errorMessage(err), subtype: "driver_error", isError: true };
    }
    if (signal.aborted && outcome.stopReason !== "cancelled") outcome = { ...outcome, stopReason: "cancelled", error: undefined, detail: undefined };
    await this.closeTurn();
    this.subCalls.clear();
    const delta = this.countCost(outcome.totalCostUsd);
    if (delta === undefined && !signal.aborted && outcome.subtype !== "startup") this.unpriced++;
    await this.append("engine/result", {
      subtype: outcome.subtype,
      isError: outcome.isError,
      ...(outcome.numTurns !== undefined ? { numTurns: outcome.numTurns } : {}),
      ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
      ...(delta !== undefined ? { costEstimateUsd: delta } : {}),
    });
    return {
      stopReason: outcome.stopReason,
      ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
    };
  }

  /** This turn's share of the engine's running total; a smaller total means it started counting anew. */
  private countCost(total: number | undefined): number | undefined {
    if (total === undefined) return undefined;
    // A turn that failed to start reports zero, which says nothing about the total.
    if (total <= 0) return 0;
    const delta = Math.round((total >= this.engineTotal ? total - this.engineTotal : total) * 1e9) / 1e9;
    this.engineTotal = total;
    this.costSum += delta;
    return delta;
  }

  private async onEvent(event: EngineEvent): Promise<void> {
    switch (event.type) {
      case "message_start": {
        const message = event.message as AssistantMessage;
        // A turn whose calls still run takes the new message in (the engine writes while a tool runs).
        if (this.turn && (this.turn.committed || this.turn.results.size === this.turn.calls.size)) await this.closeTurn();
        if (this.turn) this.turn.message = message;
        else await this.openTurn(message);
        return;
      }
      case "message_update": {
        const turn = this.turn ?? (await this.openTurn(event.message as AssistantMessage));
        turn.message = event.message as AssistantMessage;
        await this.emit(event);
        return;
      }
      case "message_end": {
        if (this.turn?.committed) await this.closeTurn();
        const turn = this.turn ?? (await this.openTurn(event.message as AssistantMessage));
        turn.message = event.message as AssistantMessage;
        await this.commit(turn, true);
        return;
      }
      case "tool_execution_start": {
        let turn = this.turn;
        if (turn?.committed && !turn.calls.has(event.toolCallId) && !callIds(turn.message).includes(event.toolCallId)) {
          await this.closeTurn();
          turn = undefined;
        }
        turn ??= await this.openTurn({ role: "assistant", content: [] });
        turn.calls.set(event.toolCallId, { name: event.toolName, args: event.args });
        await this.emit(event);
        const write = () => this.append("tool/call", { toolCallId: event.toolCallId, name: event.toolName, args: event.args });
        if (turn.committed) await write();
        else turn.toolCalls.push(write);
        if (this.opts.halted?.() !== undefined) {
          this.opts.onWarning("Emergency stop: the turn was aborted.");
          this.abort();
        }
        return;
      }
      case "tool_execution_update": {
        const activity = event.partialResult as Partial<{ subagentCall: { id: string; name: string; input: unknown }; subagentResult: string }> & SubagentActivity;
        if (activity?.subagentCall) this.subCalls.set(activity.subagentCall.id, { name: activity.subagentCall.name, args: activity.subagentCall.input });
        if (activity?.subagentResult !== undefined) this.subCalls.delete(activity.subagentResult);
        await this.emit(event);
        return;
      }
      case "tool_execution_end": {
        const turn = this.turn;
        if (!turn?.calls.has(event.toolCallId) || turn.results.has(event.toolCallId)) return;
        const result = this.clean(event.result, event.isError);
        turn.results.set(event.toolCallId, result);
        await this.emit({ ...event, result });
        if (turn.committed) await this.writeResult(turn, event.toolCallId);
        await this.endTurnIfDone(turn);
        return;
      }
      case "compaction":
        await this.emit(event);
        return;
      case "engine_session":
        if (event.externalId === this.externalId) return;
        this.externalId = event.externalId;
        await this.opts.log.writeHeader();
        await this.append("engine/rebind", { externalId: event.externalId, reason: event.reason });
        return;
      case "engine_info":
        this.currentModel = event.model ?? this.currentModel;
        this.window = event.contextWindow ?? this.window;
        return;
      case "engine_notice":
        this.opts.onWarning(event.message);
        return;
    }
  }

  private async openTurn(message: AssistantMessage): Promise<Turn> {
    const turn: Turn = { message, committed: false, calls: new Map(), results: new Map(), written: new Set(), toolCalls: [], decisions: [] };
    this.turn = turn;
    await this.emit({ type: "turn_start" });
    await this.emit({ type: "message_start", message });
    return turn;
  }

  /** Adds the assistant message to history and log, then what waited for it. */
  private async commit(turn: Turn, complete: boolean): Promise<void> {
    turn.committed = true;
    const { message } = turn;
    const known = new Set(callIds(message));
    const extra = [...turn.calls].filter(([id]) => !known.has(id)).map(([id, c]): Content => ({ type: "tool_call", id, name: c.name, args: c.args }));
    const content = [...message.content, ...extra];
    const stopReason = complete ? message.stopReason : undefined;
    const final: AssistantMessage = {
      role: "assistant",
      content,
      ...(message.usage ? { usage: message.usage } : {}),
      ...(stopReason ? { stopReason } : {}),
    };
    if (message.usage) {
      this.totalUsage = addUsage(this.totalUsage, message.usage);
      this.lastCall = { ...message.usage };
    }
    // Like Karsa's own loop: a message with nothing in it is not part of the history.
    if (content.length === 0) {
      turn.message = final;
      await this.emit({ type: "message_end", message: final });
    } else {
      const data: EntryDataMap["assistant/message"] = { message: final, usage: message.usage ?? emptyUsage() };
      const stored = messageFromEntry("assistant/message", data) as AssistantMessage;
      turn.message = stored;
      this.history.push(stored);
      await this.emit({ type: "message_end", message: stored });
      await this.append("assistant/message", data);
    }
    for (const write of [...turn.toolCalls.splice(0), ...turn.decisions.splice(0)]) await write();
    for (const id of callIds(turn.message)) if (turn.results.has(id)) await this.writeResult(turn, id);
    await this.endTurnIfDone(turn);
  }

  private async writeResult(turn: Turn, id: string): Promise<void> {
    if (turn.written.has(id) || !callIds(turn.message).includes(id)) return;
    turn.written.add(id);
    const result = turn.results.get(id)!;
    const data: EntryDataMap["tool/result"] = { toolCallId: id, isError: result.isError === true, content: result.content };
    const message = messageFromEntry("tool/result", data)!;
    this.history.push(message);
    await this.append("tool/result", data);
    await this.emit({ type: "message_start", message });
    await this.emit({ type: "message_end", message });
  }

  private async endTurnIfDone(turn: Turn): Promise<void> {
    if (this.turn !== turn || !turn.committed) return;
    const ids = callIds(turn.message);
    if (!ids.every((id) => turn.written.has(id))) return;
    this.turn = undefined;
    await this.emit({ type: "turn_end", message: turn.message, toolResults: ids.map((id) => turn.results.get(id)!) });
  }

  /** Ends the turn however far it got: the message is kept, calls without a result are interrupted. */
  private async closeTurn(): Promise<void> {
    const turn = this.turn;
    if (!turn) return;
    if (!turn.committed) await this.commit(turn, false);
    if (this.turn !== turn) return;
    for (const id of callIds(turn.message)) {
      if (!turn.results.has(id)) {
        const result: ToolResult = { content: [textBlock(INTERRUPTED_TEXT)], isError: true };
        turn.results.set(id, result);
        const name = turn.calls.get(id)?.name ?? "tool";
        await this.emit({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: true });
      }
      await this.writeResult(turn, id);
    }
    await this.endTurnIfDone(turn);
    this.turn = undefined;
  }

  private clean(result: ToolResult, isError: boolean): ToolResult {
    const redact = this.opts.redactor?.redact;
    const content = redact ? result.content.map((c) => (c.type === "text" ? textBlock(redact(c.text)) : c)) : result.content;
    return { content: capContent(content), isError };
  }

  private append<K extends EntryType>(type: K, data: EntryDataMap[K]): Promise<void> {
    return this.opts.log.append(type, data);
  }

  private async emit(event: AgentEvent): Promise<void> {
    for (const listener of [...this.listeners]) {
      try {
        await listener(event);
      } catch (err) {
        this.warn(err);
      }
    }
  }

  private warn(err: unknown): void {
    this.opts.onWarning(`internal error: ${errorMessage(err)}`);
  }
}
