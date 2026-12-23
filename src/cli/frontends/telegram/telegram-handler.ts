// The bot itself: one Karsa session per chat, commands, live steering, and the replies.

import type { AskPermission, AskUser, AskUserAnswer, Message, PermissionOutcome, PromptResult } from "../../../core";
import { listStoredSessions, formatListedSession } from "../../store/session-list";
import { parseSlashInput } from "../../session/commands";
import { errorMessage } from "../../deps";
import { explainStop } from "../../ui/render";
import type { Dispatched } from "../../session/session-host";
import { looksLikePath } from "../../store/session-store";
import { createAccessControl } from "./telegram-access";
import { listPairing, PAIRING_TTL_MS, requestPairingCode } from "../../store/pairing-store";
import { writeEstopState } from "../../store/estop-store";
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
    /** The turn limit in effect (it follows the session mode). */
    readonly maxTurns?: number;
    steer?(text: string): void;
    followUp?(text: string): Promise<PromptResult>;
  };
  dispatchLine?(text: string): Promise<Dispatched>;
  /** An external engine does the work: a `/command` the bot does not know is a prompt for it. */
  passThrough?: boolean;
  /** Slash commands of the session itself (custom ones included), without the leading `/`. */
  commandNames?(): readonly string[];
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
  /** Allow unknown private chats to request a pairing code (F2-16). Default false. */
  pairing?: boolean;
  /** Accept incoming photos/documents when true (F2-16). Default false. */
  acceptMedia?: boolean;
  /** Max downloaded media size in MiB (capped at 20). Default 20. */
  maxFileMb?: number;
  /** Waits out a 429. */
  wait?: (ms: number) => Promise<void>;
}

const HELP_TEXT =
  "Karsa bot. Commands:\n/new start a new session\n/sessions list sessions\n/resume <id> continue one\n/compact [what to keep] compact the conversation\n/plan [on|off] toggle read-only plan mode\n/queue <text> queue a follow-up while running\n/cancel stop the current turn\n/help this list\nAnything else is a prompt (while running, steers the turn). Permission questions: reply with a number or y/a/s/n.";

/** The commands the bot knows itself; a session adds its own (`commandNames`). */
const BOT_COMMANDS = ["start", "help", "new", "sessions", "resume", "cancel", "compact", "plan", "queue"];

const QUEUE_USAGE = "Usage: /queue <text>";

const NO_MEDIA_TEXT = "Photos and captions are not supported yet. Send your message as text.";

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const textOf = (m: Message): string => m.content.map((c) => (c.type === "text" ? c.text : "")).join("");

/** The last assistant text among the messages this turn added (history may have been compacted). */
function assistantTextSince(messages: readonly Message[], before: ReadonlySet<Message>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant" && !before.has(m)) {
      return textOf(m);
    }
  }
  return "";
}

export function createTelegramHandler(opts: TelegramHandlerOptions): TelegramHandler {
  const sessions = new Map<number, TelegramSessionLike>();
  const replies = new WeakMap<TelegramSessionLike, { cycles: number; sent: Promise<void> }>();
  const chains = new Map<number, Promise<void>>();
  const progress = new Set<() => Promise<void>>();
  const closed = new AbortController();
  const wait = opts.wait ?? ((ms: number) => sleep(ms, closed.signal));
  const timers = opts.timers ?? realTimers;
  const access = createAccessControl({
    allowedChatIds: opts.allowedChatIds,
    allowedUserIds: opts.allowedUserIds ?? [],
    ...(opts.pairing ? { extraAllowedChatIds: () => listPairing(opts.home).approvedChatIds } : {}),
    now: opts.now ?? Date.now,
  });
  /** When each chat was last answered about pairing: at most once per code lifetime. */
  const pairingTold = new Map<number, number>();
  const pairingDue = (chatId: number): boolean => {
    const now = (opts.now ?? Date.now)();
    const last = pairingTold.get(chatId);
    if (last !== undefined && now - last < PAIRING_TTL_MS) return false;
    pairingTold.delete(chatId);
    pairingTold.set(chatId, now);
    if (pairingTold.size > 1000) pairingTold.delete(pairingTold.keys().next().value!);
    return true;
  };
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
    watchReplies(chatId, fresh);
    return fresh;
  }

  /** What to send when one prompt cycle is over: its text, and why it stopped if that was not normal. */
  function replyText(agent: TelegramSessionLike["agent"], text: string, result: PromptResult): string {
    const explanation = explainStop(result.stopReason, {
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      maxTurns: agent.maxTurns ?? opts.maxTurns,
      ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    });
    return [text, explanation ?? ""].filter((s) => s !== "").join("\n");
  }

  /**
   * One `prompt()` runs a cycle per queued follow-up, and a follow-up queued during `/compact` runs
   * with no caller waiting here. So replies are sent per cycle, from the agent's events.
   */
  function watchReplies(chatId: number, session: TelegramSessionLike): void {
    if (session.agent.subscribe === undefined) return;
    const state = { cycles: 0, sent: Promise.resolve() };
    replies.set(session, state);
    let text = "";
    session.agent.subscribe((event) => {
      if (event.type === "agent_start") text = "";
      else if (event.type === "message_end" && event.message.role === "assistant") text = textOf(event.message);
      else if (event.type === "agent_end") {
        state.cycles++;
        const reply = replyText(session.agent, text, event);
        // Not awaited here: a slow Telegram must not hold up the agent.
        if (reply.trim() !== "") state.sent = state.sent.then(() => say(chatId, reply));
      }
    });
  }

  async function runTurn(chatId: number, session: TelegramSessionLike, text: string): Promise<void> {
    const before = new Set(session.agent.messages);
    const state = replies.get(session);
    const cycles = state?.cycles;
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
    // Wait for the replies already under way, so the next message is answered after them.
    if (state !== undefined && state.cycles !== cycles) return state.sent;
    // An agent without events: one reply for the whole prompt.
    const reply = replyText(session.agent, assistantTextSince(session.agent.messages, before), result);
    if (reply.trim() !== "") await say(chatId, reply);
  }

  async function handleCommand(chatId: number, text: string): Promise<void> {
    const slash = parseSlashInput(text);
    // With no turn running, a queued text is simply the next prompt (as in chat).
    if (slash?.name === "queue") {
      if (slash.args === "") return sendText(chatId, QUEUE_USAGE);
      return runTurn(chatId, await openFor(chatId), slash.args);
    }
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
      case "/estop":
        writeEstopState(opts.home, { all: true, network: true, tools: [], reason: `triggered via Telegram chat ${chatId}`, updatedAt: Date.now() });
        sessions.get(chatId)?.agent.abort();
        return sendText(chatId, "Emergency stop engaged. Run `karsa estop resume` locally in a terminal to clear it.");
      case "/compact":
        // Compacting must not be what opens a session.
        if (!sessions.has(chatId)) return sendText(chatId, "No active session to compact.");
    }
    if (slash !== undefined) {
      const session = await openFor(chatId);
      const next = await session.dispatchLine?.(text);
      if (next?.kind === "prompt") return runTurn(chatId, session, next.text);
      if (next?.kind === "unknown" && session.passThrough) return runTurn(chatId, session, text);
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

  function knownCommands(chatId: number): ReadonlySet<string> {
    return new Set([...BOT_COMMANDS, ...(sessions.get(chatId)?.commandNames?.() ?? [])]);
  }

  /** Messages that act at once, ahead of a running prompt. True when `text` was one. */
  async function handleNow(chatId: number, text: string): Promise<boolean> {
    if (questions.answer(chatId, text)) return true;
    const slash = parseSlashInput(text);
    if (slash?.name === "cancel") {
      sessions.get(chatId)?.agent.abort();
      await say(chatId, "Cancelling…");
      return true;
    }
    const live = sessions.get(chatId);
    if (!live?.agent.running) return false;
    if (slash?.name === "help" || slash?.name === "start" || slash?.name === "sessions") {
      await handleCommand(chatId, `/${slash.name}`).catch((e) => report(`handling a message failed: ${errorMessage(e)}`));
      return true;
    }
    if (slash?.name === "queue" && live.agent.followUp) {
      if (slash.args === "") {
        await say(chatId, QUEUE_USAGE);
        return true;
      }
      void live.agent.followUp(slash.args).catch((e) => report(`follow-up failed: ${errorMessage(e)}`));
      await say(chatId, "(follow-up queued)");
      return true;
    }
    if (!text.startsWith("/") && live.agent.steer) {
      live.agent.steer(text);
      await say(chatId, "(steer queued)");
      return true;
    }
    // Anything else waits for the turn, and the turn may be waiting for an answer: say so.
    if (slash !== undefined && questions.open(chatId) && knownCommands(chatId).has(slash.name)) {
      // Not awaited: a later message must not get into the chat's queue ahead of this one.
      void say(chatId, `/${slash.name} runs after the current turn. Answer the question above, or send /cancel.`);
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
    const chatType = typeof chat?.type === "string" ? chat.type : "private";
    const userId = typeof from?.id === "number" ? from.id : undefined;
    // Authorization FIRST, before any shortcut below.
    const { allowed, reply } = access({ chatId, chatType, userId }, text !== "");
    if (!allowed) {
      if (opts.pairing && chatType === "private" && text !== "") {
        if (!pairingDue(chatId)) return;
        const pair = requestPairingCode(opts.home, chatId, userId, (opts.now ?? Date.now)());
        if (pair.ok) {
          await say(chatId, `Pairing code: ${pair.code} (valid 10 minutes). Ask the owner to run \`karsa telegram pair approve ${pair.code}\` locally.`);
        } else {
          await say(chatId, pair.error);
        }
        return;
      }
      if (reply !== undefined) await say(chatId, reply);
      return;
    }
    if (text === "") {
      if (message.photo !== undefined || message.document !== undefined || message.caption !== undefined) {
        if (!opts.acceptMedia || !opts.api.downloadFile) {
          await say(chatId, NO_MEDIA_TEXT);
          return;
        }
        const caption = typeof message.caption === "string" ? message.caption.trim() : "";
        const doc = asRecord(message.document);
        const photos = Array.isArray(message.photo) ? message.photo : [];
        const target = doc ?? asRecord(photos[photos.length - 1]);
        const fileId = typeof target?.file_id === "string" ? target.file_id : undefined;
        if (!fileId) {
          await say(chatId, NO_MEDIA_TEXT);
          return;
        }
        try {
          const info = asRecord(await opts.api.request("getFile", { file_id: fileId }));
          const filePath = typeof info?.file_path === "string" ? info.file_path : undefined;
          if (!filePath) throw new Error("missing file_path from Telegram getFile");
          const maxBytes = Math.min(20, Math.max(1, opts.maxFileMb ?? 20)) * 1024 * 1024;
          const bytes = await opts.api.downloadFile(filePath, maxBytes);
          const safeName = (typeof doc?.file_name === "string" ? doc.file_name : filePath.split("/").pop() ?? "media")
            .replace(/[^A-Za-z0-9._-]/g, "_")
            .slice(0, 80);
          const { mkdirSync, writeFileSync } = await import("node:fs");
          const { join } = await import("node:path");
          const inboxDir = join(opts.home, "telegram-inbox", String(chatId));
          mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
          const savedPath = join(inboxDir, `${Date.now()}-${safeName}`);
          writeFileSync(savedPath, bytes, { mode: 0o600 });
          const promptText = caption
            ? `${caption}\n[attached Telegram file saved at ${savedPath}]`
            : `[attached Telegram file saved at ${savedPath}]`;
          if (await handleNow(chatId, promptText)) return;
          const prev = chains.get(chatId) ?? Promise.resolve();
          const next = prev.then(() => handleQueued(chatId, promptText)).catch((e) => report(`media failed: ${errorMessage(e)}`));
          chains.set(chatId, next);
          await next;
        } catch (e) {
          await say(chatId, `Could not download media: ${errorMessage(e)}`);
        }
      }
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
        {
          message: questionMessage(req),
          parse: (text) => parseQuestionReply(text, req, knownCommands(chatId)),
          cancelled: { kind: "cancelled" },
        },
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
