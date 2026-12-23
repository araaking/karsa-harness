// `karsa telegram`: a Telegram bot front-end over the Bot API (long polling, no webhook
// server). Config:
//
//   [telegram]
//   token_env = "TELEGRAM_BOT_TOKEN"
//   allowed_chat_ids = [123456789]
//   cwd = "/path/to/project"          # optional; default is the folder karsa runs in
//
// A sender that is not allowed is told their id (and nothing else), at most once an hour.
// Permission questions are sent as messages; replying with a number or y/a/s/n answers them.

import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CliError, errorMessage, type CliDeps } from "../../deps";
import { loadCliConfig } from "../../session/config-loader";
import { createSessionHost } from "../../session/session-host";
import { assertSharedUseAllowed, engineKindFor, parseEngineFlag, telegramSharedReason } from "../../session/engine-select";
import { loadSessionForChat, looksLikePath } from "../../store/session-store";
import { createTelegramApi, pollUpdates, retryDelayMs, sleep } from "./telegram-api";
import { approvePairingCode, listPairing, revokePairedChat } from "../../store/pairing-store";
import { asRecord, createTelegramHandler, type TelegramHandler, type TelegramSessionLike } from "./telegram-handler";

export {
  createTelegramApi,
  GET_UPDATES_TIMEOUT_MS,
  pollUpdates,
  REQUEST_TIMEOUT_MS,
  type TelegramApiLike,
} from "./telegram-api";
export {
  createTelegramHandler,
  type TelegramHandler,
  type TelegramHandlerOptions,
  type TelegramSessionLike,
} from "./telegram-handler";
export { parseTelegramAnswer, splitTelegramText } from "./telegram-text";

export const TELEGRAM_HELP = `Usage: karsa telegram [--engine karsa|claude-cli|acp]

Runs a Telegram bot for this Karsa (long polling; no public server needed). Configure it in
~/.karsa/config.toml:

  [telegram]
  token_env = "TELEGRAM_BOT_TOKEN"   # env var holding the bot token from @BotFather
  allowed_chat_ids = [123456789]     # chats that may talk to the bot (empty denies everyone)
  allowed_user_ids = [123456789]     # group chats ALSO require the sender to be listed here
  cwd = "/path/to/project"           # optional working folder for new sessions

Commands in the chat: /new, /sessions, /resume <id>, /compact [what to keep], /plan, /cancel, /help.
Permission questions arrive as messages: reply with a number, or y/a/s/n.

--engine picks who does the work of new sessions. With more than one allowed user, a group or pairing, an
external engine needs an API key (use_api_key = true in [engine.claude_cli] or [engine.acp]).

Ctrl+C stops the bot.
`;

const TELEGRAM_OPTIONS = { engine: { type: "string" }, help: { type: "boolean", short: "h" } } as const;

export async function telegramCommand(args: string[], deps: CliDeps): Promise<number> {
  if (args[0] === "pair") {
    const { homedir } = await import("node:os");
    const { resolveHome } = await import("../../../config");
    const home = resolveHome(deps.env, deps.homedir ?? homedir());
    const sub = args[1] ?? "list";
    if (sub === "list") {
      const data = listPairing(home, deps.now());
      deps.stdout.write(`Approved chat ids: ${data.approvedChatIds.join(", ") || "(none)"}\n`);
      if (data.pending.length === 0) deps.stdout.write("Pending pairing requests: (none)\n");
      for (const p of data.pending) deps.stdout.write(`  ${p.code}  chat=${p.chatId}  expires=${new Date(p.expiresAt).toISOString()}\n`);
      return 0;
    }
    if (sub === "approve") {
      const code = args[2];
      if (!code) throw new CliError("Usage: karsa telegram pair approve <code>", 2);
      const res = approvePairingCode(home, code, deps.now());
      if (!res.ok) throw new CliError(res.error, 1);
      deps.stdout.write(`Approved chat id ${res.chatId}.\n`);
      return 0;
    }
    if (sub === "revoke") {
      const id = Number(args[2]);
      if (!Number.isInteger(id)) throw new CliError("Usage: karsa telegram pair revoke <chatId>", 2);
      const ok = revokePairedChat(home, id, deps.now());
      deps.stdout.write(ok ? `Revoked paired chat id ${id}.\n` : `Chat id ${id} was not in the paired list.\n`);
      return 0;
    }
    throw new CliError(`Unknown pair subcommand "${sub}".`, 2);
  }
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
  const engine = parseEngineFlag(values.engine);
  const sharedNow = () => telegramSharedReason(cfg, cfg.pairing === true ? listPairing(home, deps.now()).approvedChatIds : []);
  assertSharedUseAllowed(loaded.config, engineKindFor({ flag: engine, config: loaded.config }), sharedNow());
  const abortCtl = new AbortController();
  let handler!: TelegramHandler;
  const openSessionFor = async (chatId: number, resumeRef?: string): Promise<TelegramSessionLike> => {
    if (resumeRef !== undefined && looksLikePath(resumeRef)) {
      throw new CliError("resume takes a session id (or last), not a file path.");
    }
    const resume =
      resumeRef !== undefined
        ? await loadSessionForChat(home, sessionCwd, resumeRef, (m) => {
            void handler.sendText(chatId, m).catch((e) => warn(`could not send a notice: ${errorMessage(e)}`));
          })
        : undefined;
    const host = await createSessionHost({
      deps,
      loaded,
      session: {
        surface: "telegram",
        mode: "interactive",
        allow: [],
        allowAll: false,
        cwd: resume?.replay.header.cwd || sessionCwd,
        ...(resume !== undefined ? { resume } : engine !== undefined ? { engine } : {}),
        ...(sharedNow() !== undefined ? { shared: sharedNow()! } : {}),
      },
      transport: {
        ask: handler.askFor(chatId),
        askUser: handler.askUserFor(chatId),
        notice: (line) => void handler.sendText(chatId, line).catch((e) => warn(`could not send a notice: ${errorMessage(e)}`)),
        warn,
      },
      features: { checkpoints: false, review: true, steering: true },
    });
    return {
      sessionId: host.session.sessionId,
      agent: host.session.agent,
      passThrough: host.session.native === undefined,
      dispatchLine: (line) => host.dispatchLine(line),
      commandNames: () => host.commands.names(),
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
    ...(cfg.pairing !== undefined ? { pairing: cfg.pairing } : {}),
    ...(cfg.acceptMedia !== undefined ? { acceptMedia: cfg.acceptMedia } : {}),
    ...(cfg.maxFileMb !== undefined ? { maxFileMb: cfg.maxFileMb } : {}),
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
        const retryAfterMs = retryDelayMs(e);
        const delay = retryAfterMs ?? backoffMs;
        warn(`getUpdates failed: ${errorMessage(e)}; retrying in ${Math.round(delay / 1000)}s`);
        if (retryAfterMs === undefined) backoffMs = Math.min(backoffMs * 2, 60_000);
        await sleep(delay, abortCtl.signal);
        continue;
      }
      const list = Array.isArray(updates) ? updates : [];
      for (const u of list) {
        const id = asRecord(u)?.update_id;
        if (typeof id === "number") offset = Math.max(offset, id + 1);
        void handler.handle(u).catch((e) => warn(`handling an update failed: ${errorMessage(e)}`));
      }
    }
  } finally {
    off?.();
    await handler.close();
  }
  return abortCtl.signal.aborted ? 130 : 0;
}
