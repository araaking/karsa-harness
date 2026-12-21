// `karsa telegram`: a Telegram bot front-end over the Bot API (long polling, no webhook
// server). Config:
//
//   [telegram]
//   token_env = "TELEGRAM_BOT_TOKEN"
//   allowed_chat_ids = [123456789]
//   cwd = "/path/to/project"          # optional; default is the folder karsa runs in
//
// Chat ids that are not allowed get one reply telling them their id (and nothing else).
// Permission questions are sent as messages; replying with a number or y/a/s/n answers them.

import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { AskPermission, AskUser, AskUserAnswer, AskUserRequest, Message, PermissionOutcome, PermissionRequest, PromptResult } from "../core";
import { parseSlashInput } from "./commands";
import { CliError, errorMessage, type CliDeps } from "./deps";
import { explainStop } from "./render";
import { listStoredSessions, formatListedSession } from "./acp-store";
import { loadCliConfig } from "./session";
import { createSessionHost, type CommandResult } from "./session-host";
import { loadSessionForChat, looksLikePath } from "./session-store";

export const TELEGRAM_HELP = `Usage: karsa telegram

Runs a Telegram bot for this Karsa (long polling; no public server needed). Configure it in
~/.karsa/config.toml:

  [telegram]
  token_env = "TELEGRAM_BOT_TOKEN"   # env var holding the bot token from @BotFather
  allowed_chat_ids = [123456789]     # chats that may talk to the bot (empty denies everyone)
  allowed_user_ids = [123456789]     # group chats ALSO require the sender to be listed here
  cwd = "/path/to/project"           # optional working folder for new sessions

Commands in the chat: /new, /sessions, /resume <id>, /compact, /cancel, /help.
Permission questions arrive as messages: reply with a number, or y/a/s/n.

Ctrl+C stops the bot.
`;

const TELEGRAM_OPTIONS = { help: { type: "boolean", short: "h" } } as const;

export interface TelegramApiLike {
  request(method: string, payload: unknown, signal?: AbortSignal): Promise<unknown>;
}

/** The slice of a Karsa session the bot drives. */
export interface TelegramSessionLike {
  sessionId: string;
  agent: {
    prompt(text: string): Promise<PromptResult>;
    abort(): void;
    readonly messages: readonly Message[];
    readonly running?: boolean;
    steer?(text: string): void;
    followUp?(text: string): Promise<PromptResult>;
    compactNow?(): Promise<boolean>;
  };
  runCommand?(name: string, args: string): Promise<CommandResult>;
  close(): Promise<void>;
}

interface PendingAsk {
  options: PermissionRequest["options"];
  resolve(outcome: PermissionOutcome): void;
}

interface PendingAskUser {
  request: AskUserRequest;
  resolve(answer: AskUserAnswer): void;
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
}

/** First `limit` UTF-16 units of `line`, cut on a code-point boundary (never inside a surrogate pair). */
function takeCodePoints(line: string, limit: number): { head: string; rest: string } {
  let units = 0;
  let end = 0;
  for (const ch of line) {
    if (units + ch.length > limit) break;
    units += ch.length;
    end += ch.length;
  }
  if (end === 0 && line !== "") end = [...line][0]!.length; // degenerate limit: always make progress
  return { head: line.slice(0, end), rest: line.slice(end) };
}

/** Splits a reply into Telegram-sized chunks (4096), preferring line boundaries. */
export function splitTelegramText(text: string, limit = 4096): string[] {
  if (text === "") return [];
  const chunks: string[] = [];
  let cur = "";
  for (const rawLine of text.split("\n")) {
    let line = rawLine;
    const candidate = cur === "" ? line : `${cur}\n${line}`;
    if (candidate.length <= limit) {
      cur = candidate;
      continue;
    }
    if (cur !== "") chunks.push(cur);
    cur = "";
    while (line.length > limit) {
      // By code points, not UTF-16 units: slicing at 4096 could sever an emoji's surrogate
      // pair, and Telegram would reject both halves (losing the reply entirely).
      const { head, rest } = takeCodePoints(line, limit);
      chunks.push(head);
      line = rest;
    }
    cur = line;
  }
  if (cur !== "" || chunks.length === 0) chunks.push(cur);
  return chunks;
}

/** Maps a chat reply to a permission outcome, terminal-ask style. `undefined` = not an answer. */
export function parseTelegramAnswer(
  text: string,
  options: PermissionRequest["options"],
): PermissionOutcome | undefined {
  const t = text.trim().toLowerCase();
  if (t === "") return undefined;
  if (/^\d+$/.test(t)) {
    const opt = options[Number(t) - 1];
    return opt !== undefined ? { outcome: "selected", optionId: opt.id } : undefined;
  }
  const byId = options.find((o) => o.id.toLowerCase() === t);
  if (byId !== undefined) return { outcome: "selected", optionId: byId.id };
  const byKind = (predicate: (o: PermissionRequest["options"][number]) => boolean) => {
    const opt = options.find(predicate);
    return opt !== undefined ? { outcome: "selected" as const, optionId: opt.id } : undefined;
  };
  if (t === "y" || t === "yes") return byKind((o) => o.kind === "allow_once");
  if (t === "a" || t === "always") return byKind((o) => o.kind === "allow_always" && o.id !== "allow_session");
  if (t === "s" || t === "session") return byKind((o) => o.id === "allow_session");
  if (t === "n" || t === "no") return byKind((o) => o.kind === "reject_once");
  return undefined;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function lastAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === "assistant") {
      return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    }
  }
  return "";
}

const HELP_TEXT =
  "Karsa bot. Commands:\n/new start a new session\n/sessions list sessions\n/resume <id> continue one\n/compact compact the conversation\n/plan [on|off] toggle read-only plan mode\n/queue <text> queue a follow-up while running\n/cancel stop the current turn\n/help this list\nAnything else is a prompt (while running, steers the turn). Permission questions: reply with a number or y/a/s/n.";

export function createTelegramHandler(opts: TelegramHandlerOptions): TelegramHandler {
  const sessions = new Map<number, TelegramSessionLike>();
  const pending = new Map<number, PendingAsk>();
  const pendingAskUser = new Map<number, PendingAskUser>();
  const chains = new Map<number, Promise<void>>();
  const report = (m: string): void => {
    try {
      opts.onError?.(m);
    } catch {
      // never break the bot over a log line
    }
  };

  async function sendText(chatId: number, text: string): Promise<void> {
    for (const chunk of splitTelegramText(text)) {
      await opts.api.request("sendMessage", { chat_id: chatId, text: chunk });
    }
  }

  function askFor(chatId: number): AskPermission {
    return async (req, signal) => {
      const lines = req.options.map((o, i) => `${i + 1}) ${o.name}`).join("\n");
      const promise = new Promise<PermissionOutcome>((resolve) => {
        const previous = pending.get(chatId);
        previous?.resolve({ outcome: "cancelled" });
        pending.set(chatId, { options: req.options, resolve });
        signal.addEventListener(
          "abort",
          () => {
            if (pending.delete(chatId)) resolve({ outcome: "cancelled" });
          },
          { once: true },
        );
      });
      await sendText(chatId, `Permission needed: ${req.summary}\nReply with a number, or y/a/s/n:\n${lines}`).catch(
        (e) => report(`could not send the permission question: ${errorMessage(e)}`),
      );
      return promise;
    };
  }

  function askUserFor(chatId: number): AskUser {
    return async (req, signal) => {
      const options = req.options ?? [];
      const lines = options.map((o, i) => `${i + 1}) ${o.label}`).join("\n");
      const promise = new Promise<AskUserAnswer>((resolve) => {
        const previous = pendingAskUser.get(chatId);
        previous?.resolve({ kind: "cancelled" });
        pendingAskUser.set(chatId, { request: req, resolve });
        signal.addEventListener(
          "abort",
          () => {
            if (pendingAskUser.delete(chatId)) resolve({ kind: "cancelled" });
          },
          { once: true },
        );
      });
      const body =
        options.length > 0
          ? `Question: ${req.question}\n${lines}\nReply with a number${req.allowFreeText !== false ? " or text" : ""}.`
          : `Question: ${req.question}`;
      await sendText(chatId, body).catch((e) => report(`could not send the question: ${errorMessage(e)}`));
      return promise;
    };
  }

  async function openFor(chatId: number, resumeRef?: string): Promise<TelegramSessionLike> {
    const existing = sessions.get(chatId);
    if (existing !== undefined && resumeRef === undefined) return existing;
    if (existing !== undefined) {
      sessions.delete(chatId);
      await existing.close().catch(() => {});
    }
    const fresh = await opts.openSessionFor(chatId, resumeRef);
    sessions.set(chatId, fresh);
    return fresh;
  }

  async function handleText(chatId: number, raw: string): Promise<void> {
    const text = raw.trim();
    if (text === "") return;
    if (!opts.allowedChatIds.includes(chatId)) {
      await sendText(
        chatId,
        `Not authorized. Your chat id is ${chatId}. Add it to [telegram] allowed_chat_ids in ~/.karsa/config.toml to use this bot.`,
      ).catch(() => {});
      return;
    }
    if (text.startsWith("/")) {
      const [cmd, ...rest] = text.split(/\s+/);
      if (cmd === "/start" || cmd === "/help") {
        await sendText(chatId, `${HELP_TEXT}\nYour chat id: ${chatId}`);
        return;
      }
      if (cmd === "/new") {
        const old = sessions.get(chatId);
        sessions.delete(chatId);
        await old?.close().catch(() => {});
        const fresh = await openFor(chatId);
        await sendText(chatId, `New session ${fresh.sessionId} started.`);
        return;
      }
      if (cmd === "/sessions") {
        const page = await listStoredSessions(opts.home, { cwd: opts.listingCwd, offset: 0, limit: 20 });
        await sendText(
          chatId,
          page.sessions.length === 0
            ? "No sessions yet."
            : page.sessions.map((s) => formatListedSession(s)).join("\n"),
        );
        return;
      }
      if (cmd === "/resume") {
        const ref = rest[0];
        if (ref === undefined) {
          await sendText(chatId, "Usage: /resume <session id or last>");
          return;
        }
        if (looksLikePath(ref)) {
          await sendText(chatId, "Could not resume: give a session id (or last), not a file path.");
          return;
        }
        try {
          const fresh = await openFor(chatId, ref);
          await sendText(chatId, `Resumed session ${fresh.sessionId}.`);
        } catch (e) {
          await sendText(chatId, `Could not resume: ${errorMessage(e)}`);
        }
        return;
      }
      if (cmd === "/cancel") {
        sessions.get(chatId)?.agent.abort();
        await sendText(chatId, "Cancelling…");
        return;
      }
      if (cmd === "/compact") {
        const session = sessions.get(chatId);
        if (session === undefined || session.agent.compactNow === undefined) {
          await sendText(chatId, "No active session to compact.");
          return;
        }
        const done = await session.agent.compactNow();
        await sendText(chatId, done ? "Conversation compacted." : "Nothing to compact.");
        return;
      }
      const parsed = parseSlashInput(text);
      if (parsed !== undefined) {
        const session = await openFor(chatId);
        if (session.runCommand) {
          const res = await session.runCommand(parsed.name, parsed.args);
          if (res.handled) {
            if (res.output) await sendText(chatId, res.output).catch(() => {});
            if (res.prompt === undefined) return;
            const result = await session.agent.prompt(res.prompt);
            const explanation = explainStop(result.stopReason, {
              ...(result.detail !== undefined ? { detail: result.detail } : {}),
              ...(result.error !== undefined ? { error: result.error } : {}),
              maxTurns: opts.maxTurns,
              ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
            });
            const finalText = lastAssistantText(session.agent.messages);
            const reply = [finalText, explanation ?? ""].filter((s) => s !== "").join("\n");
            if (reply.trim() !== "") await sendText(chatId, reply).catch(() => {});
            return;
          }
        }
      }
      await sendText(chatId, `Unknown command ${cmd}. ${HELP_TEXT}`);
      return;
    }

    const session = await openFor(chatId);
    let result: PromptResult;
    try {
      result = await session.agent.prompt(text);
    } catch (e) {
      await sendText(chatId, `The prompt failed: ${errorMessage(e)}`).catch(() => {});
      return;
    }
    const explanation = explainStop(result.stopReason, {
      ...(result.detail !== undefined ? { detail: result.detail } : {}),
      ...(result.error !== undefined ? { error: result.error } : {}),
      maxTurns: opts.maxTurns,
      ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
    });
    const finalText = lastAssistantText(session.agent.messages);
    const reply = [finalText, explanation ?? ""].filter((s) => s !== "").join("\n");
    if (reply.trim() !== "") await sendText(chatId, reply).catch(() => {});
  }

  async function handle(update: unknown): Promise<void> {
    const rec = asRecord(update);
    const message = asRecord(rec?.message);
    const chat = asRecord(message?.chat);
    const chatId = typeof chat?.id === "number" ? chat.id : undefined;
    const text = typeof message?.text === "string" ? message.text : "";
    if (chatId === undefined) return;

    // Authorization FIRST — including the immediate shortcuts below. A whitelisted chat id is
    // enough in a PRIVATE chat (the chat id IS the user id there), but in a group every member
    // shares that id, so the sender must be listed in allowed_user_ids too; otherwise any group
    // member could prompt the agent and answer its permission questions.
    const chatType = typeof chat?.type === "string" ? chat.type : "private";
    const from = asRecord(message?.from);
    const fromId = typeof from?.id === "number" ? from.id : undefined;
    const isGroup = chatType === "group" || chatType === "supergroup";
    if (!opts.allowedChatIds.includes(chatId)) {
      // Same onboarding reply handleText sends (chained messages never get here unauthorized).
      if (text.trim() !== "") {
        await sendText(
          chatId,
          `Not authorized. Your chat id is ${chatId}. Add it to [telegram] allowed_chat_ids in ~/.karsa/config.toml to use this bot.`,
        ).catch(() => {});
      }
      return;
    }
    if (isGroup && (fromId === undefined || !(opts.allowedUserIds ?? []).includes(fromId))) {
      await sendText(
        chatId,
        `Group chats also require the sender in [telegram] allowed_user_ids (your user id is ${fromId ?? "?"}). Ask the bot owner to add it.`,
      ).catch(() => {});
      return;
    }

    // Permission answers, ask_user replies, /cancel, and live steering act immediately, ahead of a running prompt.
    const ask = pending.get(chatId);
    if (ask !== undefined) {
      const answer = parseTelegramAnswer(text, ask.options);
      if (answer !== undefined) {
        pending.delete(chatId);
        ask.resolve(answer);
        return;
      }
    }
    const q = pendingAskUser.get(chatId);
    if (q !== undefined) {
      const t = text.trim();
      if (t !== "") {
        pendingAskUser.delete(chatId);
        const options = q.request.options ?? [];
        if (/^\d+$/.test(t) && options[Number(t) - 1]) {
          q.resolve({ kind: "option", id: options[Number(t) - 1]!.id });
        } else if (options.some((o) => o.id.toLowerCase() === t.toLowerCase())) {
          q.resolve({ kind: "option", id: options.find((o) => o.id.toLowerCase() === t.toLowerCase())!.id });
        } else if (q.request.allowFreeText !== false) {
          q.resolve({ kind: "text", text: t });
        } else {
          q.resolve({ kind: "cancelled" });
        }
        return;
      }
    }
    if (text.trim() === "/cancel") {
      sessions.get(chatId)?.agent.abort();
      await sendText(chatId, "Cancelling…").catch(() => {});
      return;
    }
    const live = sessions.get(chatId);
    if (live?.agent.running) {
      const trimmed = text.trim();
      const s = parseSlashInput(trimmed);
      if (s?.name === "queue" && s.args !== "" && live.agent.followUp) {
        void live.agent.followUp(s.args).catch((e) => report(`follow-up failed: ${errorMessage(e)}`));
        await sendText(chatId, "(follow-up queued)").catch(() => {});
        return;
      }
      if (trimmed !== "" && !trimmed.startsWith("/") && live.agent.steer) {
        live.agent.steer(trimmed);
        await sendText(chatId, "(steer queued)").catch(() => {});
        return;
      }
    }

    const prev = chains.get(chatId) ?? Promise.resolve();
    const next = prev.then(() => handleText(chatId, text)).catch((e) => report(`handling a message failed: ${errorMessage(e)}`));
    chains.set(chatId, next);
    const cleanup = (): void => {
      if (chains.get(chatId) === next) chains.delete(chatId);
    };
    void next.then(cleanup, cleanup);
    await next;
  }

  return {
    handle,
    askFor,
    askUserFor,
    sendText,
    async close() {
      for (const ask of pending.values()) ask.resolve({ outcome: "cancelled" });
      pending.clear();
      for (const q of pendingAskUser.values()) q.resolve({ kind: "cancelled" });
      pendingAskUser.clear();
      const all = [...sessions.values()];
      sessions.clear();
      await Promise.all(all.map((s) => s.close().catch(() => {})));
    },
  };
}

/** The real Bot API over fetch. */
export function createTelegramApi(token: string, fetchFn: typeof fetch = fetch): TelegramApiLike {
  return {
    async request(method, payload, signal) {
      const res = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        ...(signal !== undefined ? { signal } : {}),
      });
      const body = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
      if (!res.ok || body?.ok === false) {
        const err = new Error(
          `Telegram ${method} failed: ${String(body?.description ?? `HTTP ${res.status}`)}`,
        ) as Error & { retryAfterMs?: number };
        const params = body?.parameters as Record<string, unknown> | undefined;
        const retryAfter = params?.retry_after;
        if (typeof retryAfter === "number" && Number.isFinite(retryAfter) && retryAfter > 0) {
          err.retryAfterMs = retryAfter * 1000;
        }
        throw err;
      }
      return body?.result;
    },
  };
}

/** Client-side cap on one long-poll (the server side waits up to 30 s): a half-open TCP connection must not stall the bot. */
export const GET_UPDATES_TIMEOUT_MS = 45_000;

/** One `getUpdates` long-poll that is abandoned after `timeoutMs` even if the connection hangs silently. */
export function pollUpdates(
  api: TelegramApiLike,
  offset: number,
  signal: AbortSignal,
  timeoutMs: number = GET_UPDATES_TIMEOUT_MS,
): Promise<unknown> {
  return api.request("getUpdates", { offset, timeout: 30 }, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

export async function telegramCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: TELEGRAM_OPTIONS, allowPositionals: false, strict: true });
  if (values.help) {
    deps.stdout.write(TELEGRAM_HELP);
    return 0;
  }
  const warn = (m: string): void => void deps.stderr.write(`warning: ${m}\n`);
  const loaded = await loadCliConfig(deps);
  const cfg = loaded.config.telegram ?? { allowedChatIds: [] as number[] };
  const tokenEnv = cfg.tokenEnv ?? "TELEGRAM_BOT_TOKEN";
  const token = tokenEnv === "" ? undefined : deps.env[tokenEnv];
  if (token === undefined || token === "") {
    throw new CliError(
      `The environment variable ${tokenEnv} is not set. Set it to your Telegram bot token (from @BotFather) first.`,
    );
  }
  const sessionCwd = cfg.cwd !== undefined ? (isAbsolute(cfg.cwd) ? cfg.cwd : resolve(deps.cwd, cfg.cwd)) : deps.cwd;
  let cwdOk = false;
  try {
    cwdOk = (await stat(sessionCwd)).isDirectory();
  } catch {
    cwdOk = false;
  }
  if (!cwdOk) throw new CliError(`telegram.cwd is not an existing folder: ${sessionCwd}`);

  const home = loaded.home;
  const abortCtl = new AbortController();
  let handler!: TelegramHandler;
  const openSessionFor = async (chatId: number, resumeRef?: string): Promise<TelegramSessionLike> => {
    if (resumeRef !== undefined && looksLikePath(resumeRef)) {
      throw new CliError("resume takes a session id (or last), not a file path.");
    }
    const resume = resumeRef !== undefined ? await loadSessionForChat(home, sessionCwd, resumeRef) : undefined;
    const host = await createSessionHost({
      deps,
      loaded,
      session: {
        mode: "interactive",
        allow: [],
        allowAll: false,
        cwd: resume?.replay.header.cwd || sessionCwd,
        ...(resume !== undefined ? { resume } : {}),
      },
      transport: {
        ask: handler.askFor(chatId),
        askUser: handler.askUserFor(chatId),
        notice: (line) => void handler.sendText(chatId, line).catch(() => {}),
        warn,
      },
      features: { checkpoints: false, review: true, steering: true },
    });
    return {
      sessionId: host.session.sessionId,
      agent: host.session.agent,
      runCommand: (name, cmdArgs) => host.runCommand(name, cmdArgs),
      close: () => host.close({ skip: abortCtl.signal }),
    };
  };
  const api = createTelegramApi(token);
  handler = createTelegramHandler({
    api,
    allowedChatIds: cfg.allowedChatIds,
    allowedUserIds: cfg.allowedUserIds ?? [],
    listingCwd: sessionCwd,
    home,
    maxTurns: loaded.config.limits.maxTurns,
    ...(loaded.config.limits.maxCostUsd !== undefined ? { maxCostUsd: loaded.config.limits.maxCostUsd } : {}),
    openSessionFor,
    onError: warn,
  });

  const off = deps.interrupts?.(() => abortCtl.abort());
  deps.stderr.write(
    `warning: Telegram bot polling (allowed chat ids: ${cfg.allowedChatIds.join(", ") || "none — everyone will be refused"}). Ctrl+C stops it.\n`,
  );
  try {
    let offset = 0;
    let backoffMs = 2000;
    while (!abortCtl.signal.aborted) {
      let updates: unknown;
      try {
        updates = await pollUpdates(api, offset, abortCtl.signal);
        backoffMs = 2000; // a successful poll resets the failure backoff
      } catch (e) {
        if (abortCtl.signal.aborted) break;
        // Honor Telegram's retry_after when it sends one; otherwise exponential backoff
        // 2s → 60s instead of hammering the API every 2 seconds through an outage.
        const retryAfterMs = (e as { retryAfterMs?: unknown }).retryAfterMs;
        const delay =
          typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0
            ? Math.min(retryAfterMs, 300_000)
            : backoffMs;
        warn(`getUpdates failed: ${errorMessage(e)}; retrying in ${Math.round(delay / 1000)}s`);
        if (typeof retryAfterMs !== "number") backoffMs = Math.min(backoffMs * 2, 60_000);
        await sleep(delay, abortCtl.signal);
        continue;
      }
      const list = Array.isArray(updates) ? updates : [];
      for (const u of list) {
        const id = asRecord(u)?.update_id;
        if (typeof id === "number") offset = Math.max(offset, id + 1);
        void handler.handle(u).catch(() => {});
      }
    }
  } finally {
    off?.();
    await handler.close();
  }
  return abortCtl.signal.aborted ? 130 : 0;
}
