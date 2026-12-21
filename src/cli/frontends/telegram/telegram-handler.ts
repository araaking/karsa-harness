// The bot itself: one Karsa session per chat, commands, live steering, and the replies.

import type { AskPermission, AskUser, AskUserAnswer, Message, PermissionOutcome, PromptResult } from "../../../core";
import { listStoredSessions, formatListedSession } from "../../store/session-list";
import { parseSlashInput } from "../../session/commands";
import { errorMessage } from "../../deps";
import { explainStop } from "../../ui/render";
import type { Dispatched } from "../../session/session-host";
import { looksLikePath } from "../../store/session-store";
import { createAccessControl } from "./telegram-access";
import { sendTelegramText, sleep, type TelegramApiLike } from "./telegram-api";
import { startProgress, type ProgressSource } from "./telegram-progress";
import { createQuestionQueue } from "./telegram-questions";
import { parseQuestionReply, parseTelegramAnswer, permissionMessage, questionMessage } from "./telegram-text";
import { realTimers, type Timers } from "../../timers";

/** The slice of a Karsa session the bot drives. */
export interface TelegramSessionLike {
  sessionId: string;
  agent: ProgressSource & {
    prompt(text: string): Promise<PromptResult>;
    abort(): void;
    readonly messages: readonly Message[];
    readonly running?: boolean;
    steer?(text: string): void;
    followUp?(text: string): Promise<PromptResult>;
  };
  dispatchLine?(text: string): Promise<Dispatched>;
  close(): Promise<void>;
}

export interface TelegramHandler {
  handle(update: unknown): Promise<void>;
  askFor(chatId: number): AskPermission;
  askUserFor(chatId: number): AskUser;
  sendText(chatId: number, text: string): Promise<void>;
  close(): Promise<void>;
}

export interface TelegramHandlerOptions {
  api: TelegramApiLike;
  allowedChatIds: readonly number[];
  /**
   * User ids allowed to speak in GROUP chats. A whitelisted group chat id alone would trust
   * every member with prompts and permission answers, so group messages additionally require
   * the SENDER (`message.from.id`) to be listed here. Private chats need no entry.
   */
  allowedUserIds?: readonly number[];
  /** Folder whose sessions `/sessions` lists. */
  listingCwd: string;
  home: string;
  maxTurns: number;
  maxCostUsd?: number;
  openSessionFor(chatId: number, resumeRef?: string): Promise<TelegramSessionLike>;
  onError?(message: string): void;
  now?: () => number;
  timers?: Timers;
  /** Waits out a 429. */
  wait?: (ms: number) => Promise<void>;
}

const HELP_TEXT =
  "Karsa bot. Commands:\n/new start a new session\n/sessions list sessions\n/resume <id> continue one\n/compact [what to keep] compact the conversation\n/plan [on|off] toggle read-only plan mode\n/queue <text> queue a follow-up while running\n/cancel stop the current turn\n/help this list\nAnything else is a prompt (while running, steers the turn). Permission questions: reply with a number or y/a/s/n.";

const NO_MEDIA_TEXT = "Photos and captions are not supported yet. Send your message as text.";

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/** The last assistant text among the messages this turn added (history may have been compacted). */
function assistantTextSince(messages: readonly Message[], before: ReadonlySet<Message>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && !before.has(m)) {
      return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    }
  }
  return "";
}

export function createTelegramHandler(opts: TelegramHandlerOptions): TelegramHandler {
  const sessions = new Map<number, TelegramSessionLike>();
  const chains = new Map<number, Promise<void>>();
  const progress = new Set<() => Promise<void>>();
  const closed = new AbortController();
  const wait = opts.wait ?? ((ms: number) => sleep(ms, closed.signal));
  const timers = opts.timers ?? realTimers;
  const access = createAccessControl({
    allowedChatIds: opts.allowedChatIds,
    allowedUserIds: opts.allowedUserIds ?? [],
    now: opts.now ?? Date.now,
  });
  const report = (m: string): void => {
    try {
      opts.onError?.(m);
    } catch {
      // never break the bot over a log line
    }
  };
  const sendText = (chatId: number, text: string): Promise<void> => sendTelegramText(opts.api, chatId, text, wait);
  const say = (chatId: number, text: string): Promise<void> =>
    sendText(chatId, text).catch((e) => report(`could not send a message: ${errorMessage(e)}`));
  const questions = createQuestionQueue({ send: sendText, report });

  async function closeSession(chatId: number): Promise<void> {
    const session = sessions.get(chatId);
    sessions.delete(chatId);
    await session?.close().catch((e) => report(`closing a session failed: ${errorMessage(e)}`));
  }

  async function openFor(chatId: number, resumeRef?: string): Promise<TelegramSessionLike> {
    const existing = sessions.get(chatId);
    if (existing !== undefined && resumeRef === undefined) return existing;
    await closeSession(chatId);
    const fresh = await opts.openSessionFor(chatId, resumeRef);
    sessions.set(chatId, fresh);
    return fresh;
  }

  async function runTurn(chatId: number, session: TelegramSessionLike, text: string): Promise<void> {
    const before = new Set(session.agent.messages);
    const stop = startProgress(opts.api, chatId, session.agent, timers);
    progress.add(stop);
    let result: PromptResult;
    try {
      result = await session.agent.prompt(text);
    } catch (e) {
      await say(chatId, `The prompt failed: ${errorMessage(e)}`);
      return;
    } finally {
      progress.delete(stop);
      await stop();
    }
    const explanation = explainStop(result.stopReason, {
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      maxTurns: opts.maxTurns,
      ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    });
    const reply = [assistantTextSince(session.agent.messages, before), explanation ?? ""].filter((s) => s !== "").join("\n");
    if (reply.trim() !== "") await say(chatId, reply);
  }

  async function handleCommand(chatId: number, text: string): Promise<void> {
    const [cmd, ...rest] = text.split(/\s+/);
    switch (cmd) {
      case "/start":
      case "/help":
        return sendText(chatId, `${HELP_TEXT}\nYour chat id: ${chatId}`);
      case "/new": {
        await closeSession(chatId);
        const fresh = await openFor(chatId);
        return sendText(chatId, `New session ${fresh.sessionId} started.`);
      }
      case "/sessions": {
        const page = await listStoredSessions(opts.home, { cwd: opts.listingCwd, offset: 0, limit: 20 });
        return sendText(
          chatId,
          page.sessions.length === 0 ? "No sessions yet." : page.sessions.map((s) => formatListedSession(s)).join("\n"),
        );
      }
      case "/resume": {
        const ref = rest[0];
        if (ref === undefined) return sendText(chatId, "Usage: /resume <session id or last>");
        if (looksLikePath(ref)) return sendText(chatId, "Could not resume: give a session id (or last), not a file path.");
        try {
          const fresh = await openFor(chatId, ref);
          return await sendText(chatId, `Resumed session ${fresh.sessionId}.`);
        } catch (e) {
          return sendText(chatId, `Could not resume: ${errorMessage(e)}`);
        }
      }
      case "/cancel":
        sessions.get(chatId)?.agent.abort();
        return sendText(chatId, "Cancelling…");
      case "/compact":
        // Compacting must not be what opens a session.
        if (!sessions.has(chatId)) return sendText(chatId, "No active session to compact.");
    }
    if (parseSlashInput(text) !== undefined) {
      const session = await openFor(chatId);
      const next = await session.dispatchLine?.(text);
      if (next?.kind === "prompt") return runTurn(chatId, session, next.text);
      if (next?.kind === "output" || next?.kind === "exit") {
        if (next.output) await say(chatId, next.output);
        return;
      }
    }
    await sendText(chatId, `Unknown command ${cmd}. ${HELP_TEXT}`);
  }

  async function handleQueued(chatId: number, text: string): Promise<void> {
    if (text.startsWith("/")) return handleCommand(chatId, text);
    await runTurn(chatId, await openFor(chatId), text);
  }

  /** Messages that act at once, ahead of a running prompt. True when `text` was one. */
  async function handleNow(chatId: number, text: string): Promise<boolean> {
    if (questions.answer(chatId, text)) return true;
    if (text === "/cancel") {
      sessions.get(chatId)?.agent.abort();
      await say(chatId, "Cancelling…");
      return true;
    }
    const live = sessions.get(chatId);
    if (!live?.agent.running) return false;
    const slash = parseSlashInput(text);
    if (slash?.name === "queue" && slash.args !== "" && live.agent.followUp) {
      void live.agent.followUp(slash.args).catch((e) => report(`follow-up failed: ${errorMessage(e)}`));
      await say(chatId, "(follow-up queued)");
      return true;
    }
    if (!text.startsWith("/") && live.agent.steer) {
      live.agent.steer(text);
      await say(chatId, "(steer queued)");
      return true;
    }
    return false;
  }

  async function handle(update: unknown): Promise<void> {
    const message = asRecord(asRecord(update)?.message);
    const chat = asRecord(message?.chat);
    const chatId = typeof chat?.id === "number" ? chat.id : undefined;
    if (message === undefined || chatId === undefined) return;
    const text = typeof message.text === "string" ? message.text.trim() : "";
    const from = asRecord(message.from);
    // Authorization FIRST, before any shortcut below.
    const { allowed, reply } = access(
      {
        chatId,
        chatType: typeof chat?.type === "string" ? chat.type : "private",
        userId: typeof from?.id === "number" ? from.id : undefined,
      },
      text !== "",
    );
    if (!allowed) {
      if (reply !== undefined) await say(chatId, reply);
      return;
    }
    if (text === "") {
      if (message.photo !== undefined || message.caption !== undefined) await say(chatId, NO_MEDIA_TEXT);
      return;
    }
    if (await handleNow(chatId, text)) return;

    const prev = chains.get(chatId) ?? Promise.resolve();
    const next = prev
      .then(() => handleQueued(chatId, text))
      .catch((e) => report(`handling a message failed: ${errorMessage(e)}`));
    chains.set(chatId, next);
    void next.then(() => {
      if (chains.get(chatId) === next) chains.delete(chatId);
    });
    await next;
  }

  return {
    handle,
    askFor: (chatId) => (req, signal) =>
      questions.ask<PermissionOutcome>(
        chatId,
        {
          message: permissionMessage(req),
          parse: (text) => parseTelegramAnswer(text, req.options),
          cancelled: { outcome: "cancelled" },
        },
        signal,
      ),
    askUserFor: (chatId) => (req, signal) =>
      questions.ask<AskUserAnswer>(
        chatId,
        { message: questionMessage(req), parse: (text) => parseQuestionReply(text, req), cancelled: { kind: "cancelled" } },
        signal,
      ),
    sendText,
    async close() {
      closed.abort();
      questions.cancelAll();
      await Promise.all([...progress].map((stop) => stop()));
      await Promise.all([...sessions.keys()].map((chatId) => closeSession(chatId)));
    },
  };
}
