// What the chat sees while a prompt runs: the "typing" indicator, and for a long turn one status
// line that is updated in place and removed at the end.

import type { AgentListener } from "../../../core";
import type { TelegramApiLike } from "./telegram-api";
import type { Timers } from "../../timers";

export const TYPING_EVERY_MS = 4_000;
export const STATUS_AFTER_MS = 12_000;

export interface ProgressSource {
  subscribe?(listener: AgentListener): () => void;
}

/** Starts showing progress. The returned function stops it and may be called more than once. */
export function startProgress(
  api: TelegramApiLike,
  chatId: number,
  agent: ProgressSource,
  timers: Timers,
): () => Promise<void> {
  let tool: string | undefined;
  let elapsed = 0;
  let status: { id: number; text: string } | undefined;
  let line: Promise<void> = Promise.resolve();
  let waiting = false;
  let stopped: Promise<void> | undefined;
  // Progress is cosmetic: a failed call is not worth a warning every few seconds.
  const quietly = (method: string, payload: object): Promise<unknown> =>
    api.request(method, { chat_id: chatId, ...payload }).catch(() => undefined);

  const unsubscribe = agent.subscribe?.((event) => {
    if (event.type === "tool_execution_start") tool = event.toolName;
  });
  const typing = () => void quietly("sendChatAction", { action: "typing" });

  async function updateStatus(): Promise<void> {
    waiting = false;
    if (stopped !== undefined) return;
    const text = tool === undefined ? "Still working…" : `Still working… (tool: ${tool})`;
    if (status === undefined) {
      const sent = (await quietly("sendMessage", { text })) as { message_id?: unknown } | undefined;
      if (typeof sent?.message_id === "number") status = { id: sent.message_id, text };
    } else if (status.text !== text) {
      status.text = text;
      await quietly("editMessageText", { message_id: status.id, text });
    }
  }

  typing();
  const cancel = timers.every(TYPING_EVERY_MS, () => {
    typing();
    elapsed += TYPING_EVERY_MS;
    // One update may wait behind the one in flight: a slow API must not build up a backlog.
    if (elapsed >= STATUS_AFTER_MS && !waiting) {
      waiting = true;
      line = line.then(updateStatus);
    }
  });

  return () => {
    stopped ??= (async () => {
      cancel();
      unsubscribe?.();
      await line;
      if (status !== undefined) await quietly("deleteMessage", { message_id: status.id });
    })();
    return stopped;
  };
}
