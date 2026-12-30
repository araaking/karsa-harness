// A Server-Sent-Events fan-out: one for each web session and one for the server. A subscriber that
// reads slowly gets its text deltas merged until its socket drains, and is dropped when too much is
// waiting for it.

import type { ServerResponse } from "node:http";
import type { StreamEvent } from "../../../core";

export const MAX_BACKLOG_BYTES = 4 * 1024 * 1024;

type Item = { frame: string } | { delta: "text_delta" | "thinking_delta"; text: string };

interface Subscriber {
  res: ServerResponse;
  blocked: boolean;
  queue: Item[];
  queuedBytes: number;
}

export interface SseHub {
  readonly size: number;
  /** Starts a stream on `res`; `replay` frames go first. Returns the function that removes it. */
  add(res: ServerResponse, replay: readonly { event: string; data: unknown }[]): () => void;
  send(event: string, data: unknown): void;
  /** A streamed piece of the answer: only the delta goes out, never the message so far. */
  sendDelta(delta: StreamEvent): void;
  ping(): void;
  closeAll(): void;
}

function frameOf(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function render(item: Item): string {
  return "frame" in item ? item.frame : frameOf("agent", { type: "message_update", delta: { type: item.delta, text: item.text } });
}

export function createSseHub(onChange: () => void): SseHub {
  const subscribers = new Set<Subscriber>();

  function drop(sub: Subscriber): void {
    if (!subscribers.delete(sub)) return;
    sub.queue = [];
    sub.res.destroy();
    onChange();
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
      const frame = render(item);
      sub.queuedBytes -= "frame" in item ? item.frame.length : item.text.length;
      write(sub, frame);
    }
  }

  function push(sub: Subscriber, item: Item): void {
    if (!sub.blocked) {
      write(sub, render(item));
      return;
    }
    const last = sub.queue.at(-1);
    if ("text" in item && last !== undefined && "text" in last && last.delta === item.delta) {
      last.text += item.text;
    } else {
      sub.queue.push({ ...item });
    }
    sub.queuedBytes += "frame" in item ? item.frame.length : item.text.length;
    if (sub.queuedBytes + (sub.res.writableLength ?? 0) > MAX_BACKLOG_BYTES) drop(sub);
  }

  function broadcast(item: Item): void {
    for (const sub of [...subscribers]) push(sub, item);
  }

  return {
    get size() {
      return subscribers.size;
    },
    add(res, replay) {
      const sub: Subscriber = { res, blocked: false, queue: [], queuedBytes: 0 };
      subscribers.add(sub);
      write(sub, ": connected\n\n");
      for (const r of replay) push(sub, { frame: frameOf(r.event, r.data) });
      onChange();
      return () => {
        if (subscribers.delete(sub)) onChange();
      };
    },
    send(event, data) {
      if (subscribers.size === 0) return;
      broadcast({ frame: frameOf(event, data) });
    },
    sendDelta(delta) {
      if (subscribers.size === 0) return;
      if (delta.type === "text_delta" || delta.type === "thinking_delta") {
        broadcast({ delta: delta.type, text: delta.text });
      } else {
        broadcast({ frame: frameOf("agent", { type: "message_update", delta }) });
      }
    },
    ping() {
      for (const sub of [...subscribers]) if (!sub.blocked) write(sub, ": ping\n\n");
    },
    closeAll() {
      for (const sub of subscribers) {
        // What was held back for a slow reader still goes: how its turn ended is in there.
        for (const item of sub.queue) sub.res.write(render(item));
        sub.res.end();
      }
      subscribers.clear();
    },
  };
}
