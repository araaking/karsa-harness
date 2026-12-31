// A model sends its answer in pieces of a few characters, often hundreds a second, and a client lays
// out its page for every event. This merges the pieces, so that a client gets some thirty a second.

import type { Timers } from "../../timers";
import type { SseHub } from "./web-hub";

/** Two frames of a 60 Hz screen. */
export const DELTA_PACE_MS = 33;

type TextDelta = "text_delta" | "thinking_delta";

/**
 * `hub`, with text deltas that follow each other within `DELTA_PACE_MS` merged into one. The first piece
 * goes out at once, and any other event sends what is held first, so the order never changes.
 */
export function paced(hub: SseHub, timers: Timers): SseHub {
  let held: { type: TextDelta; text: string } | undefined;
  let stop: (() => void) | undefined;

  function release(): void {
    if (held === undefined) return;
    const delta = held;
    held = undefined;
    hub.sendDelta(delta);
  }

  /** After a piece went out, the next ones wait until the pace allows one more. */
  function wait(): void {
    stop = timers.after(DELTA_PACE_MS, () => {
      stop = undefined;
      if (held === undefined) return;
      release();
      wait();
    });
  }

  return {
    get size() {
      return hub.size;
    },
    get recording() {
      return hub.recording;
    },
    canResume(after, slim) {
      release();
      return hub.canResume(after, slim);
    },
    add(res, replay, after, slim) {
      release(); // a new subscriber gets what comes from now on
      return hub.add(res, replay, after, slim);
    },
    send(event, data) {
      release();
      hub.send(event, data);
    },
    sendDelta(delta) {
      if (delta.type !== "text_delta" && delta.type !== "thinking_delta") {
        release();
        hub.sendDelta(delta);
        return;
      }
      if (!hub.recording) {
        hub.sendDelta(delta); // only counted: nobody will ask for it
        return;
      }
      if (held !== undefined && held.type !== delta.type) release();
      if (held !== undefined) held.text += delta.text;
      else held = { type: delta.type, text: delta.text };
      if (stop !== undefined) return;
      release();
      wait();
    },
    ping: () => hub.ping(),
    closeAll() {
      release();
      stop?.();
      stop = undefined;
      hub.closeAll();
    },
  };
}
