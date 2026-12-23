// Questions waiting for a chat reply. Each chat has a queue: one question is on screen at a time and
// the next is shown when it is answered or withdrawn.

import { errorMessage } from "../../deps";

interface Entry {
  message: string;
  /** True once the whole question was delivered; only then does a reply count. */
  shown: boolean;
  reply(text: string): boolean;
  cancel(): void;
}

export interface QuestionSpec<T> {
  message: string;
  parse(text: string): T | undefined;
  cancelled: T;
}

export function createQuestionQueue(opts: {
  send(chatId: number, message: string): Promise<void>;
  report(message: string): void;
}) {
  const queues = new Map<number, Entry[]>();

  function show(chatId: number): void {
    const head = queues.get(chatId)?.[0];
    if (head === undefined) return;
    opts.send(chatId, head.message).then(
      () => {
        head.shown = true;
      },
      (e) => {
        // A question the user did not fully see must not be approved.
        opts.report(`could not send a question: ${errorMessage(e)}`);
        head.cancel();
      },
    );
  }

  function remove(chatId: number, entry: Entry): boolean {
    const queue = queues.get(chatId);
    const at = queue?.indexOf(entry) ?? -1;
    if (queue === undefined || at < 0) return false;
    queue.splice(at, 1);
    if (queue.length === 0) queues.delete(chatId);
    // Later: one abort signal may withdraw the next question too.
    else if (at === 0) queueMicrotask(() => show(chatId));
    return true;
  }

  return {
    ask<T>(chatId: number, spec: QuestionSpec<T>, signal: AbortSignal): Promise<T> {
      if (signal.aborted) return Promise.resolve(spec.cancelled);
      return new Promise<T>((resolve) => {
        const settle = (answer: T): void => {
          if (!remove(chatId, entry)) return;
          signal.removeEventListener("abort", onAbort);
          resolve(answer);
        };
        const entry: Entry = {
          message: spec.message,
          shown: false,
          reply(text) {
            const answer = spec.parse(text);
            if (answer === undefined) return false;
            settle(answer);
            return true;
          },
          cancel: () => settle(spec.cancelled),
        };
        const onAbort = () => entry.cancel();
        signal.addEventListener("abort", onAbort, { once: true });
        const queue = queues.get(chatId) ?? [];
        queues.set(chatId, queue);
        queue.push(entry);
        if (queue.length === 1) show(chatId);
      });
    },
    /** True while a question of this chat waits for a reply. */
    open: (chatId: number): boolean => queues.has(chatId),
    /** Uses `text` as the answer to the question on screen. False when it is not one. */
    answer(chatId: number, text: string): boolean {
      const head = queues.get(chatId)?.[0];
      return head?.shown === true && head.reply(text);
    },
    cancelAll(): void {
      for (const queue of [...queues.values()]) {
        // Last first, so withdrawing the head never puts the next question on screen.
        for (const entry of [...queue].reverse()) entry.cancel();
      }
    },
  };
}
