// The open questions of one web session (permission asks and `ask_user`). Each waits for a POST
// from the browser; while no browser is connected a timer runs that answers "cancelled".

import type { Timers } from "../../timers";

export type QuestionKind = "permission" | "ask_user";

export interface Question {
  kind: QuestionKind;
  id: string;
  /** What the browser is shown; re-sent to a browser that connects while the question is open. */
  payload: Record<string, unknown>;
  settle(answer: unknown): void;
  stopTimer?: () => void;
}

export interface Questions {
  ask<T>(kind: QuestionKind, payload: { id: string } & Record<string, unknown>, signal: AbortSignal, cancelled: T): Promise<T>;
  get(kind: QuestionKind, id: string): Question | undefined;
  open(): { event: QuestionKind; data: unknown }[];
  /** Arms (nobody connected) or disarms (someone is listening) the timers. */
  sync(): void;
  cancelAll(): void;
}

export interface QuestionsOptions {
  /** 0 disables the no-browser timer. */
  timeoutMs: number;
  timers: Timers;
  connected(): boolean;
  send(event: string, data: unknown): void;
  warn(message: string): void;
}

export function createQuestions(opts: QuestionsOptions): Questions {
  const open = new Map<string, Question & { cancel(): void }>();

  function sync(): void {
    for (const q of open.values()) {
      if (opts.connected()) {
        q.stopTimer?.();
        delete q.stopTimer;
      } else if (q.stopTimer === undefined && opts.timeoutMs > 0) {
        q.stopTimer = opts.timers.after(opts.timeoutMs, () => {
          opts.warn(`question ${q.id} had no connected browser for ${Math.round(opts.timeoutMs / 1000)}s: cancelled`);
          q.cancel();
        });
      }
    }
  }

  return {
    ask<T>(kind: QuestionKind, payload: { id: string } & Record<string, unknown>, signal: AbortSignal, cancelled: T): Promise<T> {
      if (signal.aborted) return Promise.resolve(cancelled);
      return new Promise<T>((resolve) => {
        const onAbort = () => entry.cancel();
        const entry = {
          kind,
          id: payload.id,
          payload,
          stopTimer: undefined as (() => void) | undefined,
          settle(answer: unknown) {
            if (open.get(entry.id) !== entry) return;
            open.delete(entry.id);
            entry.stopTimer?.();
            signal.removeEventListener("abort", onAbort);
            opts.send("resolved", { id: entry.id });
            resolve(answer as T);
          },
          cancel: () => entry.settle(cancelled),
        };
        open.set(entry.id, entry);
        signal.addEventListener("abort", onAbort, { once: true });
        opts.send(kind, payload);
        sync();
      });
    },
    get(kind, id) {
      const q = open.get(id);
      return q?.kind === kind ? q : undefined;
    },
    open: () => [...open.values()].map((q) => ({ event: q.kind, data: q.payload })),
    sync,
    cancelAll() {
      for (const q of [...open.values()]) q.cancel();
    },
  };
}
