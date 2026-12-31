// A Server-Sent-Events fan-out: one for each web session and one for the server. A subscriber that
// reads slowly gets its text deltas merged until its socket drains, and is dropped when too much is
// waiting for it. Every event has a number, and a session's hub keeps the latest ones for a while, so
// that a client whose connection broke gets exactly what it missed.

import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { StreamEvent } from "../../../core";
import type { Timers } from "../../timers";

export const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;
/** How long events are still kept once nobody is connected. */
export const RESUME_WINDOW_MS = 30_000;
/** What is kept of a session, in characters. A client that missed more reads the history again. */
export const MAX_KEPT_CHARS = 1024 * 1024;

/** `seq`: the number of the event, of the last one when several were merged. */
type Item = { seq: number } & ({ frame: string } | { delta: "text_delta" | "thinking_delta"; text: string });

interface Subscriber {
  res: ServerResponse;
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
  canResume(after: string): boolean;
  /**
   * Starts a stream on `res`; returns the function that removes it. A new one gets the `replay` frames
   * first. One that gives `after` wants to be able to come back, so its events carry an `id`. Empty, it is
   * new; else it came back: a `stream` event says whether it is `resumed`, with what it missed instead of
   * `replay`.
   */
  add(res: ServerResponse, replay: readonly { event: string; data: unknown }[], after?: string): () => void;
  send(event: string, data: unknown): void;
  /** A streamed piece of the answer: only the delta goes out, never the message so far. */
  sendDelta(delta: StreamEvent): void;
  ping(): void;
  closeAll(): void;
}

function frameOf(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const size = (item: Item): number => ("frame" in item ? item.frame.length : item.text.length);

/** Adds `item` to `items`, a text delta to one of its kind at their end. */
function append(items: Item[], item: Item): void {
  const last = items.at(-1);
  if ("text" in item && last !== undefined && "text" in last && last.delta === item.delta) {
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
  let kept: Item[] = [];
  let keptChars = 0;
  /** The kept events begin after this one: what a client has to have got. */
  let keptAfter = 0;
  let stopForgetting: (() => void) | undefined;
  /** Someone asked for numbers, so someone may come back. */
  let wanted = false;

  const recording = (): boolean => subscribers.size > 0 || stopForgetting !== undefined;
  const idOf = (n: number): string => `${epoch}-${n}`;

  function render(item: Item, sub: Subscriber): string {
    const frame = "frame" in item ? item.frame : frameOf("agent", { type: "message_update", delta: { type: item.delta, text: item.text } });
    return sub.numbered ? `id: ${idOf(item.seq)}\n${frame}` : frame;
  }

  function forget(): void {
    kept = [];
    keptChars = 0;
    keptAfter = seq;
  }

  function keep(item: Item): void {
    if (!wanted) return void (keptAfter = item.seq);
    kept.push(item);
    keptChars += size(item);
    let gone = 0;
    while (keptChars > MAX_KEPT_CHARS && gone < kept.length) keptChars -= size(kept[gone++]!);
    if (gone > 0) {
      keptAfter = kept[gone - 1]!.seq;
      kept = kept.slice(gone);
    }
  }

  /** Someone came or went: what is kept is forgotten a while after the last one left. */
  function changed(): void {
    if (subscribers.size > 0) {
      stopForgetting?.();
      stopForgetting = undefined;
    } else if (resume && wanted && stopForgetting === undefined) {
      stopForgetting = resume.timers.after(RESUME_WINDOW_MS, () => {
        stopForgetting = undefined;
        wanted = false;
        forget();
      });
    }
    onChange();
  }

  /** The number after `after`'s epoch, when everything since is kept. */
  function missedFrom(after: string): number | undefined {
    if (!wanted) return undefined;
    const at = after.lastIndexOf("-");
    const n = Number(after.slice(at + 1));
    if (after.slice(0, at) !== epoch || !Number.isSafeInteger(n) || n < keptAfter || n > seq) return undefined;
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
      sub.queuedBytes -= size(item);
      write(sub, render(item, sub));
    }
  }

  function push(sub: Subscriber, item: Item): void {
    if (!sub.blocked) {
      write(sub, render(item, sub));
      return;
    }
    append(sub.queue, item);
    sub.queuedBytes += size(item);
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
    canResume: (after) => missedFrom(after) !== undefined,
    add(res, replay, after) {
      const sub: Subscriber = { res, numbered: after !== undefined, blocked: false, queue: [], queuedBytes: 0 };
      const from = after ? missedFrom(after) : undefined;
      subscribers.add(sub);
      if (resume && sub.numbered) wanted = true;
      // An `id` without data is no event, but what a client asks from when nothing else has come yet.
      write(sub, sub.numbered ? `: connected\nid: ${idOf(from ?? seq)}\n\n` : ": connected\n\n");
      if (after) write(sub, frameOf("stream", { resumed: from !== undefined }));
      if (from !== undefined) {
        const missed: Item[] = [];
        for (const item of kept) if (item.seq > from) append(missed, item);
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
      broadcast({ seq, frame: frameOf(event, data) });
    },
    sendDelta(delta) {
      seq++;
      if (!recording()) return void (keptAfter = seq);
      if (delta.type === "text_delta" || delta.type === "thinking_delta") {
        broadcast({ seq, delta: delta.type, text: delta.text });
      } else {
        broadcast({ seq, frame: frameOf("agent", { type: "message_update", delta }) });
      }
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
