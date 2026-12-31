// A Server-Sent-Events fan-out: one for each web session and one for the server. A subscriber that
// reads slowly gets its text deltas merged until its socket drains, and is dropped when too much is
// waiting for it. Every event has a number, and a session's hub keeps the latest ones for a while, so
// that a client whose connection broke gets exactly what it missed.

import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { AgentEvent, Content, StreamEvent } from "../../../core";
import type { Timers } from "../../timers";

export const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;
/** How long events are still kept once nobody is connected. */
export const RESUME_WINDOW_MS = 30_000;
/** What is kept of a session, in characters. A client that missed more reads the history again. */
export const MAX_KEPT_CHARS = 1024 * 1024;

/** `slim` (`?slim=1`) is what the web page and Karsa Desktop read of the agent events, `full` all of it. */
type Form = "full" | "slim";

/**
 * `seq`: the number of the event, of the last one when several were merged. An event is made only in the
 * forms somebody needs, and one that a form leaves out still has its number.
 */
type Item = { seq: number } & (
  | { full?: string | undefined; slim?: string | undefined }
  | { delta: "text_delta" | "thinking_delta"; text: string }
);

interface Subscriber {
  res: ServerResponse;
  form: Form;
  /** It asked for the numbers, as the `id` of each event. */
  numbered: boolean;
  blocked: boolean;
  queue: Item[];
  queuedBytes: number;
}

export interface SseHub {
  readonly size: number;
  /** Somebody is connected, or may still come back for what is sent now. */
  readonly recording: boolean;
  /** Can a client that last got event `after` (the `id` of an event) be sent all that came since? */
  canResume(after: string, slim?: boolean): boolean;
  /**
   * Starts a stream on `res`; returns the function that removes it. A new one gets the `replay` frames
   * first. One that gives `after` wants to be able to come back, so its events carry an `id`. Empty, it is
   * new; else it came back: a `stream` event says whether it is `resumed`, with what it missed instead of
   * `replay`. With `slim` it gets the slim form of the agent events.
   */
  add(res: ServerResponse, replay: readonly { event: string; data: unknown }[], after?: string, slim?: boolean): () => void;
  send(event: string, data: unknown): void;
  /** A streamed piece of the answer: only the delta goes out, never the message so far. */
  sendDelta(delta: StreamEvent): void;
  ping(): void;
  closeAll(): void;
}

function frameOf(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** An image without its bytes: a client still sees that there was one. */
const emptied = (block: Content): Content => (block.type === "image" ? { ...block, data: "" } : block);

/**
 * An agent event as a slim client gets it: `undefined` for not at all, the event itself when nothing is
 * left out, so that both forms share one frame. It serialises nothing.
 */
function slimEvent(event: AgentEvent): object | undefined {
  switch (event.type) {
    // Both repeat what other events carry.
    case "turn_end":
    case "tool_execution_update":
      return undefined;
    case "message_start": {
      const { role } = event.message;
      // The content comes with `message_end`, a tool's result with `tool_execution_end`.
      return role === "tool" ? undefined : { type: event.type, message: { role, content: [] } };
    }
    case "message_end": {
      const { message } = event;
      if (message.role === "tool") return undefined;
      let changed = false;
      const content: Content[] = [];
      for (const block of message.content) {
        if (block.type === "thinking" || block.type === "opaque") {
          changed = true;
        } else if (block.type === "tool_call" && (block.providerData !== undefined || block.origin !== undefined)) {
          const { providerData: _data, origin: _origin, ...call } = block;
          content.push(call);
          changed = true;
        } else {
          content.push(emptied(block));
          changed ||= block.type === "image";
        }
      }
      return changed ? { type: event.type, message: { ...message, content } } : event;
    }
    case "tool_execution_end": {
      const { content, details, ...result } = event.result;
      if (details === undefined && !content.some((c) => c.type === "image")) return event;
      // Karsa Desktop numbers a change's lines from it; the rest of `details` can hold whole files.
      const startLine = (details as { startLine?: unknown } | null | undefined)?.startLine;
      const kept = typeof startLine === "number" ? { details: { startLine } } : {};
      return { ...event, result: { ...result, content: content.map(emptied), ...kept } };
    }
    default:
      return event;
  }
}

/** The characters of `item` for a client of `form`; `undefined` when it gets none of it. */
function sizeIn(item: Item, form: Form): number | undefined {
  if (!("delta" in item)) return item[form]?.length;
  return form === "slim" && item.delta !== "text_delta" ? undefined : item.text.length;
}

/** `item` in one form: what waits for a subscriber must not hold the other. */
function only(item: Item, form: Form): Item {
  if ("delta" in item) return item;
  return form === "full" ? { seq: item.seq, full: item.full } : { seq: item.seq, slim: item.slim };
}

/** What `item` takes of what is kept: a frame both forms share counts once. */
function keptSize(item: Item): number {
  if ("delta" in item) return item.text.length;
  const full = item.full?.length ?? 0;
  return item.slim === item.full ? full : full + (item.slim?.length ?? 0);
}

/** Adds `item` to `items`, a text delta to one of its kind at their end. */
function append(items: Item[], item: Item): void {
  const last = items.at(-1);
  if ("delta" in item && last !== undefined && "delta" in last && last.delta === item.delta) {
    last.text += item.text;
    last.seq = item.seq;
  } else {
    items.push({ ...item });
  }
}

/** With `resume`, the hub keeps its latest events for clients that come back; the server's own does not need to. */
export function createSseHub(onChange: () => void, resume?: { timers: Timers }): SseHub {
  const subscribers = new Set<Subscriber>();
  // Numbers of another hub (the session was opened again) must not be taken for this one's.
  const epoch = randomBytes(4).toString("hex");
  let seq = 0;
  /** From `firstKept` on; a dropped entry is emptied at once and its slot cut off later. */
  let kept: (Item | undefined)[] = [];
  let firstKept = 0;
  let keptChars = 0;
  /** The kept events begin after this one: what a client has to have got. */
  let keptAfter = 0;
  let stopForgetting: (() => void) | undefined;
  /** For each form someone asked for numbers in, so may come back: the event after which it is kept. */
  const since: Record<Form, number | undefined> = { full: undefined, slim: undefined };

  const recording = (): boolean => subscribers.size > 0 || stopForgetting !== undefined;
  const keeping = (): boolean => since.full !== undefined || since.slim !== undefined;
  const idOf = (n: number): string => `${epoch}-${n}`;

  /** Whether events have to be made in `form`: for a subscriber, or for one that may come back. */
  function needed(form: Form): boolean {
    if (since[form] !== undefined) return true;
    for (const sub of subscribers) if (sub.form === form) return true;
    return false;
  }

  /** Only for an item that has something in the subscriber's form. */
  function render(item: Item, sub: Subscriber): string {
    const frame = "delta" in item ? frameOf("agent", { type: "message_update", delta: { type: item.delta, text: item.text } }) : item[sub.form]!;
    return sub.numbered ? `id: ${idOf(item.seq)}\n${frame}` : frame;
  }

  function forget(): void {
    kept = [];
    firstKept = 0;
    keptChars = 0;
    keptAfter = seq;
  }

  /** The part of `item` in the forms that are kept; `undefined` when there is none. */
  function keptPart(item: Item): Item | undefined {
    if ("delta" in item) {
      const wanted = since.full !== undefined || (since.slim !== undefined && item.delta === "text_delta");
      return wanted ? item : undefined;
    }
    const full = since.full !== undefined ? item.full : undefined;
    const slim = since.slim !== undefined ? item.slim : undefined;
    return full === undefined && slim === undefined ? undefined : { seq: item.seq, full, slim };
  }

  function keep(item: Item): void {
    if (!keeping()) return void (keptAfter = item.seq);
    const part = keptPart(item);
    if (part === undefined) return;
    kept.push(part);
    keptChars += keptSize(part);
    while (keptChars > MAX_KEPT_CHARS && firstKept < kept.length) {
      const gone = kept[firstKept]!;
      keptChars -= keptSize(gone);
      keptAfter = gone.seq;
      kept[firstKept++] = undefined;
    }
    // Only once half of the slots are empty, so that a full buffer is not copied for every event.
    if (firstKept * 2 >= kept.length) {
      kept = kept.slice(firstKept);
      firstKept = 0;
    }
  }

  /** Someone came or went: what is kept is forgotten a while after the last one left. */
  function changed(): void {
    if (subscribers.size > 0) {
      stopForgetting?.();
      stopForgetting = undefined;
    } else if (resume && keeping() && stopForgetting === undefined) {
      stopForgetting = resume.timers.after(RESUME_WINDOW_MS, () => {
        stopForgetting = undefined;
        since.full = since.slim = undefined;
        forget();
      });
    }
    onChange();
  }

  /** The number after `after`'s epoch, when everything since is kept in `form`. */
  function missedFrom(after: string, form: Form): number | undefined {
    const from = since[form];
    if (from === undefined) return undefined;
    const at = after.lastIndexOf("-");
    const n = Number(after.slice(at + 1));
    if (after.slice(0, at) !== epoch || !Number.isSafeInteger(n) || n < keptAfter || n < from || n > seq) return undefined;
    return n;
  }

  function drop(sub: Subscriber): void {
    if (!subscribers.delete(sub)) return;
    sub.queue = [];
    sub.res.destroy();
    changed();
  }

  function write(sub: Subscriber, frame: string): void {
    try {
      if (sub.res.write(frame) || sub.blocked) return;
      sub.blocked = true;
      sub.res.once("drain", () => flush(sub));
    } catch {
      drop(sub);
    }
  }

  function flush(sub: Subscriber): void {
    sub.blocked = false;
    while (!sub.blocked && subscribers.has(sub)) {
      const item = sub.queue.shift();
      if (item === undefined) break;
      sub.queuedBytes -= sizeIn(item, sub.form)!;
      write(sub, render(item, sub));
    }
  }

  function push(sub: Subscriber, item: Item): void {
    const size = sizeIn(item, sub.form);
    if (size === undefined) return;
    if (!sub.blocked) {
      write(sub, render(item, sub));
      return;
    }
    append(sub.queue, only(item, sub.form));
    sub.queuedBytes += size;
    if (sub.queuedBytes + (sub.res.writableLength ?? 0) > MAX_BACKLOG_BYTES) drop(sub);
  }

  function broadcast(item: Item): void {
    keep(item);
    for (const sub of [...subscribers]) push(sub, item);
  }

  return {
    get size() {
      return subscribers.size;
    },
    get recording() {
      return recording();
    },
    canResume: (after, slim) => missedFrom(after, slim ? "slim" : "full") !== undefined,
    add(res, replay, after, slim) {
      const form: Form = slim ? "slim" : "full";
      const sub: Subscriber = { res, form, numbered: after !== undefined, blocked: false, queue: [], queuedBytes: 0 };
      const from = after ? missedFrom(after, form) : undefined;
      subscribers.add(sub);
      if (resume && sub.numbered) since[form] ??= seq;
      // An `id` without data is no event, but what a client asks from when nothing else has come yet.
      write(sub, sub.numbered ? `: connected\nid: ${idOf(from ?? seq)}\n\n` : ": connected\n\n");
      if (after) write(sub, frameOf("stream", { resumed: from !== undefined }));
      if (from !== undefined) {
        const missed: Item[] = [];
        for (let i = firstKept; i < kept.length; i++) {
          const item = kept[i]!;
          if (item.seq > from && sizeIn(item, form) !== undefined) append(missed, item);
        }
        for (const item of missed) push(sub, item);
      } else {
        for (const r of replay) write(sub, frameOf(r.event, r.data));
      }
      changed();
      return () => {
        if (subscribers.delete(sub)) changed();
      };
    },
    send(event, data) {
      seq++;
      if (!recording()) return void (keptAfter = seq);
      const full = needed("full") ? frameOf(event, data) : undefined;
      let slim: string | undefined;
      if (needed("slim")) {
        const short = event === "agent" ? slimEvent(data as AgentEvent) : data;
        if (short !== undefined) slim = short === data && full !== undefined ? full : frameOf(event, short);
      }
      if (full !== undefined || slim !== undefined) broadcast({ seq, full, slim });
    },
    sendDelta(delta) {
      seq++;
      if (!recording()) return void (keptAfter = seq);
      // A slim client has the text only: no thinking, and no tool call as it is being written.
      if (delta.type === "text_delta") broadcast({ seq, delta: delta.type, text: delta.text });
      else if (!needed("full")) return;
      else if (delta.type === "thinking_delta") broadcast({ seq, delta: delta.type, text: delta.text });
      else broadcast({ seq, full: frameOf("agent", { type: "message_update", delta }) });
    },
    ping() {
      for (const sub of [...subscribers]) if (!sub.blocked) write(sub, ": ping\n\n");
    },
    closeAll() {
      for (const sub of subscribers) {
        // What was held back for a slow reader still goes: how its turn ended is in there.
        for (const item of sub.queue) sub.res.write(render(item, sub));
        sub.res.end();
      }
      subscribers.clear();
      stopForgetting?.();
      stopForgetting = undefined;
      forget();
    },
  };
}
