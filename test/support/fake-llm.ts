import type {
  AssistantMessage,
  Content,
  LlmClient,
  LlmRequest,
  LlmStopReason,
  StreamEvent,
  Usage,
} from "../../src/llm/types";

export const DEFAULT_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };

/** A scripted turn: a fixed list of events, or a function producing them (may await the abort signal). */
export type Turn = StreamEvent[] | ((request: LlmRequest, signal: AbortSignal) => AsyncIterable<StreamEvent>);

/** Scripted LlmClient: the Nth call to `stream` plays the Nth turn. Records every request. */
export class FakeLlmClient implements LlmClient {
  readonly requests: LlmRequest[] = [];
  private index = 0;

  constructor(private readonly turns: Turn[]) {}

  get calls(): number {
    return this.requests.length;
  }

  stream(request: LlmRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
    // Deep-ish copy so later mutation of the live history cannot change what we recorded.
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    const turn = this.turns[this.index++];
    if (!turn) return events([{ type: "error", error: "FakeLlmClient: no scripted turn left" }]);
    if (typeof turn === "function") return turn(request, signal);
    return events(turn);
  }
}

async function* events(list: StreamEvent[]): AsyncGenerator<StreamEvent> {
  for (const ev of list) {
    await Promise.resolve(); // keep it genuinely asynchronous
    yield ev;
  }
}

export interface TurnOptions {
  usage?: Usage;
}

function done(content: Content[], stopReason: LlmStopReason, usage: Usage): StreamEvent {
  const message: AssistantMessage = { role: "assistant", content };
  return { type: "done", message, usage, stopReason };
}

/** Model answers with text and stops. */
export function textReply(text: string, opts: TurnOptions & { stopReason?: LlmStopReason } = {}): StreamEvent[] {
  return [
    { type: "text_delta", text },
    done([{ type: "text", text }], opts.stopReason ?? "end_turn", opts.usage ?? DEFAULT_USAGE),
  ];
}

export interface FakeCall {
  id: string;
  name: string;
  args: unknown;
}

function callEvents(calls: FakeCall[]): { events: StreamEvent[]; content: Content[] } {
  const evs: StreamEvent[] = [];
  const content: Content[] = [];
  for (const call of calls) {
    const json = JSON.stringify(call.args);
    const mid = Math.floor(json.length / 2);
    evs.push({ type: "tool_call_start", id: call.id, name: call.name });
    evs.push({ type: "tool_call_delta", id: call.id, argsDelta: json.slice(0, mid) });
    evs.push({ type: "tool_call_delta", id: call.id, argsDelta: json.slice(mid) });
    evs.push({ type: "tool_call_end", id: call.id });
    content.push({ type: "tool_call", id: call.id, name: call.name, args: call.args });
  }
  return { events: evs, content };
}

/** Model requests tool calls (stop reason `tool_use`). */
export function toolCallTurn(calls: FakeCall[], opts: TurnOptions & { text?: string } = {}): StreamEvent[] {
  const evs: StreamEvent[] = [];
  const content: Content[] = [];
  if (opts.text) {
    evs.push({ type: "text_delta", text: opts.text });
    content.push({ type: "text", text: opts.text });
  }
  const c = callEvents(calls);
  return [...evs, ...c.events, done([...content, ...c.content], "tool_use", opts.usage ?? DEFAULT_USAGE)];
}

/** Model emits a tool call whose argument JSON the adapter could not parse. */
export function badArgsTurn(id: string, name: string, argsError = "Unexpected token"): StreamEvent[] {
  return [
    { type: "tool_call_start", id, name },
    { type: "tool_call_delta", id, argsDelta: "{not json" },
    { type: "tool_call_end", id },
    done([{ type: "tool_call", id, name, args: {}, argsError }], "tool_use", DEFAULT_USAGE),
  ];
}

/** Response cut off by the output limit, optionally with tool calls and text. */
export function maxTokensTurn(opts: TurnOptions & { calls?: FakeCall[]; text?: string } = {}): StreamEvent[] {
  const evs: StreamEvent[] = [];
  const content: Content[] = [];
  if (opts.text) {
    evs.push({ type: "text_delta", text: opts.text });
    content.push({ type: "text", text: opts.text });
  }
  const c = callEvents(opts.calls ?? []);
  return [...evs, ...c.events, done([...content, ...c.content], "max_tokens", opts.usage ?? DEFAULT_USAGE)];
}

export function refusalTurn(text = "I can't help with that."): StreamEvent[] {
  return textReply(text, { stopReason: "refusal" });
}

/** The adapter reports a failure through the stream. */
export function errorTurn(error: string, before: StreamEvent[] = []): StreamEvent[] {
  return [...before, { type: "error", error }];
}

/** Calling `stream` itself throws. */
export function throwingTurn(message: string): Turn {
  return () => {
    throw new Error(message);
  };
}

/**
 * Plays `before`, then waits until the signal aborts and ends by throwing an AbortError
 * (as a real fetch-based adapter would).
 */
export function waitUntilAborted(before: StreamEvent[] = []): Turn {
  return (_request, signal) =>
    (async function* () {
      for (const ev of before) {
        await Promise.resolve();
        yield ev;
      }
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new DOMException("The operation was aborted.", "AbortError");
    })();
}

/** Like `waitUntilAborted` but ignores the signal and never finishes (a misbehaving adapter). */
export function hangForever(before: StreamEvent[] = []): Turn {
  return () =>
    (async function* () {
      for (const ev of before) {
        await Promise.resolve();
        yield ev;
      }
      await new Promise<void>(() => {});
    })();
}
