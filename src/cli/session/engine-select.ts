// Which engine a session uses, its label and one-time notice, and who may use the owner's Claude login.
// Every front end imports this; the engine code itself (src/cli/engine) is loaded only once an external
// engine is chosen (`external-session.ts`).

import { DEFAULT_ENGINE, ENGINE_KINDS, type Config, type EngineKind, type TelegramConfig } from "../../config";
import type { SessionHeader } from "../../core";
import { CliError } from "../deps";

export type ExternalEngineKind = Exclude<EngineKind, "karsa">;

export const ENGINE_LABELS: Record<EngineKind, string> = {
  karsa: "Karsa",
  "claude-cli": "Claude (via Claude CLI)",
  acp: "Claude (ACP)",
};

/** What the user sees: the ACP engine is named by `[engine.acp] name`. */
export function engineLabel(config: Pick<Config, "engine">, kind: EngineKind): string {
  return kind === "acp" ? (config.engine ?? DEFAULT_ENGINE).acp.name : ENGINE_LABELS[kind];
}

/** Raised when the text changes, so that it is shown again. */
export const ENGINE_NOTICE_VERSION = 1;

const NOTICES: Record<ExternalEngineKind, string> = {
  "claude-cli":
    "Claude (via Claude CLI) runs your own Claude Code with your own login. Karsa never reads or stores your Claude " +
    "credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend " +
    "accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, " +
    "use an API key (`[engine.claude_cli] use_api_key = true`).",
  acp:
    "Claude (ACP) runs your own Claude agent with your own login. Karsa never reads or stores your Claude " +
    "credentials. Subscription usage limits assume ordinary individual use, and Anthropic may limit or suspend " +
    "accounts. Third-party products need Anthropic's approval to offer subscription access. For anything shared, " +
    "use an API key (`[engine.acp] use_api_key = true`).",
};

export const engineNotice = (kind: ExternalEngineKind): string => NOTICES[kind];

/** Validates `--engine`. */
export function parseEngineFlag(value: string | undefined): EngineKind | undefined {
  if (value === undefined) return undefined;
  if ((ENGINE_KINDS as readonly string[]).includes(value)) return value as EngineKind;
  throw new CliError(`--engine must be one of: ${ENGINE_KINDS.join(", ")} (got "${value}").`, 2);
}

/**
 * The engine of a session: a stored session keeps the one its log names; a new one takes `--engine`, else
 * `[engine] kind`. Asking to continue a session with another engine is an error.
 */
export function engineKindFor(i: { flag?: EngineKind | undefined; stored?: SessionHeader | undefined; config: Pick<Config, "engine"> }): EngineKind {
  if (!i.stored) return i.flag ?? i.config.engine?.kind ?? "karsa";
  const kind = i.stored.engine?.kind ?? "karsa";
  if (i.flag !== undefined && i.flag !== kind) {
    throw new CliError(
      `Session ${i.stored.id} was run by ${engineLabel(i.config, kind)}; it cannot continue with --engine ${i.flag}. Leave --engine out, or start a new session.`,
    );
  }
  return kind;
}

export function engineUsesApiKey(config: Pick<Config, "engine">, kind: EngineKind): boolean {
  const engine = config.engine ?? DEFAULT_ENGINE;
  return kind === "claude-cli" ? engine.claudeCli.useApiKey : kind === "acp" && engine.acp.useApiKey;
}

/** A shared front end must not spend the owner's subscription login. */
export function assertSharedUseAllowed(config: Pick<Config, "engine">, kind: EngineKind, shared: string | undefined): void {
  if (shared === undefined || kind === "karsa" || engineUsesApiKey(config, kind)) return;
  const table = kind === "acp" ? "engine.acp" : "engine.claude_cli";
  throw new CliError(
    `${engineLabel(config, kind)} uses your own Claude login, which is for you alone, and ${shared}. ` +
      `Set [${table}] use_api_key = true (with ANTHROPIC_API_KEY), or use the karsa engine.`,
  );
}

/** Why this bot is shared, if it is: more than one user may talk to it, or a group may. */
export function telegramSharedReason(cfg: Pick<TelegramConfig, "allowedChatIds" | "allowedUserIds">, paired: readonly number[]): string | undefined {
  if (cfg.allowedChatIds.some((id) => id < 0)) return "this Telegram bot answers in a group";
  const users = new Set([...cfg.allowedChatIds, ...(cfg.allowedUserIds ?? []), ...paired]);
  return users.size > 1 ? "more than one Telegram user may talk to this bot" : undefined;
}
