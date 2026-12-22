// Parses every other table of `config.toml`, one function each.

import { isEnvVarName } from "../shared/env-name";
import {
  type ConfigRule,
  MCP_CWDS,
  MODES,
  PERMISSION_MODES,
  LOOP_GUARD_MODES,
  type ModeConfig,
  type UiConfig,
  type TelegramConfig,
  type Config,
  type InstructionsConfig,
  type NotifyConfig,
  type VerifyConfig,
  type SkillsConfig,
  DEFAULT_SKILLS,
  DEFAULT_MODE,
  DEFAULT_UI,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_NOTIFY,
  type SettingType,
  type ParseOptions,
  DEFAULT_MAX_TURNS,
  DEFAULT_TIMEOUT_S,
  DEFAULT_MAX_TIMEOUT_S,
} from "./schema";
import {
  type Table,
  isTable,
  fail,
  section,
  rejectUnknown,
  optString,
  reqString,
  optBool,
  MAX_TIMEOUT_S,
  optNumber,
  optEnum,
  optStrings,
  positive,
} from "./toml";

export function parseLimits(root: Table): Config["limits"] {
  const t = section(root, "limits");
  rejectUnknown(t, "limits", [
    "max_turns",
    "max_cost_usd",
    "max_cost_usd_per_day",
    "max_cost_usd_per_month",
    "parallel_tools",
    "loop_guard",
  ]);
  const maxTurns = optNumber(t, "limits", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_MAX_TURNS;
  const maxCostUsd = positive(t, "limits", "max_cost_usd");
  const perDay = positive(t, "limits", "max_cost_usd_per_day");
  const perMonth = positive(t, "limits", "max_cost_usd_per_month");
  const parallelTools = optBool(t, "limits", "parallel_tools");
  const loopGuard = optEnum(t, "limits", "loop_guard", LOOP_GUARD_MODES);
  return {
    maxTurns,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(perDay !== undefined ? { maxCostUsdPerDay: perDay } : {}),
    ...(perMonth !== undefined ? { maxCostUsdPerMonth: perMonth } : {}),
    ...(parallelTools !== undefined ? { parallelTools } : {}),
    ...(loopGuard !== undefined ? { loopGuard } : {}),
  };
}

export function parseBash(root: Table): Config["bash"] {
  const t = section(root, "bash");
  rejectUnknown(t, "bash", ["shell", "timeout_s", "max_timeout_s", "env_passthrough", "condense"]);
  const shell = optString(t, "bash", "shell");
  const timeoutS = optNumber(t, "bash", "timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_TIMEOUT_S;
  const maxTimeoutS = optNumber(t, "bash", "max_timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_MAX_TIMEOUT_S;
  if (maxTimeoutS < timeoutS) fail("bash.max_timeout_s", "must not be smaller than bash.timeout_s.");
  return {
    ...(shell !== undefined && shell.trim() !== "" ? { shell } : {}),
    timeoutS,
    maxTimeoutS,
    envPassthrough: optStrings(t, "bash", "env_passthrough") ?? [],
    condense: optBool(t, "bash", "condense") ?? true,
  };
}

export function parseInstructions(root: Table): InstructionsConfig {
  const t = section(root, "instructions");
  rejectUnknown(t, "instructions", ["files", "max_chars"]);
  const files = optStrings(t, "instructions", "files");
  for (const f of files ?? []) {
    if (f.trim() === "" || /^([/\\]|[A-Za-z]:)/.test(f) || f.split(/[/\\]/).includes("..")) {
      fail("instructions.files", "must hold file names relative to the project folder.");
    }
  }
  return {
    files: files ?? [...DEFAULT_INSTRUCTIONS.files],
    maxChars: optNumber(t, "instructions", "max_chars", { integer: true, min: 1 }) ?? DEFAULT_INSTRUCTIONS.maxChars,
  };
}

export function parseNotify(root: Table): NotifyConfig | undefined {
  if (root.notify === undefined) return undefined;
  const t = section(root, "notify");
  rejectUnknown(t, "notify", ["bell", "command", "min_seconds"]);
  const command = optString(t, "notify", "command");
  if (command !== undefined && command.trim() === "") fail("notify.command", "must not be empty (omit it to run nothing).");
  return {
    bell: optBool(t, "notify", "bell") ?? DEFAULT_NOTIFY.bell,
    ...(command !== undefined ? { command } : {}),
    minSeconds: optNumber(t, "notify", "min_seconds", { min: 0 }) ?? DEFAULT_NOTIFY.minSeconds,
  };
}

const SETTING_TYPES: Record<SettingType, { is: (v: unknown) => boolean; name: string }> = {
  string: { is: (v) => typeof v === "string", name: "a string" },
  boolean: { is: (v) => typeof v === "boolean", name: "true or false" },
  number: { is: (v) => typeof v === "number" || typeof v === "bigint", name: "a number" },
  strings: { is: (v) => Array.isArray(v) && v.every((x) => typeof x === "string"), name: "an array of strings" },
  table: { is: (v) => isTable(v) && Object.values(v).every((x) => typeof x === "string"), name: "a table of string values" },
  cwd: { is: (v) => (MCP_CWDS as readonly unknown[]).includes(v), name: MCP_CWDS.map((c) => `"${c}"`).join(" or ") },
};

function checkSettings(table: Table, prefix: string, keys: Readonly<Record<string, SettingType>>): void {
  rejectUnknown(table, prefix, Object.keys(keys));
  for (const [k, v] of Object.entries(table)) {
    const type = SETTING_TYPES[keys[k]!];
    if (!type.is(v)) fail(`${prefix}.${k}`, `must be ${type.name}.`);
  }
}

export function parseMemory(root: Table, options: ParseOptions): Config["memory"] {
  const defaultProvider = options.defaultMemoryProvider;
  const t = section(root, "memory");
  let provider = defaultProvider;
  const settings: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(t)) {
    if (k === "provider") {
      provider = reqString(t, "memory", "provider");
    } else if (isTable(v)) {
      const known = options.memoryKeys !== undefined && Object.hasOwn(options.memoryKeys, k) ? options.memoryKeys[k] : undefined;
      if (known) checkSettings(v, `memory.${k}`, known);
      settings[k] = v;
    } else {
      fail(`memory.${k}`, "is not a known key; provider settings go in a [memory.<name>] table.");
    }
  }
  return { provider, settings };
}

export function parsePermissions(root: Table): Config["permissions"] {
  const t = section(root, "permissions");
  rejectUnknown(t, "permissions", ["rules", "default_mode"]);
  const defaultMode = optEnum(t, "permissions", "default_mode", PERMISSION_MODES);
  const raw = t.rules;
  if (raw === undefined) return { rules: [], ...(defaultMode !== undefined ? { defaultMode } : {}) };
  if (!Array.isArray(raw)) fail("permissions.rules", "must be an array of tables ([[permissions.rules]]).");
  const rules: ConfigRule[] = raw.map((r, i) => {
    const key = `permissions.rules[${i}]`;
    if (!isTable(r)) fail(key, "must be a table.");
    rejectUnknown(r, key, ["action", "resource", "effect"]);
    const action = reqString(r, key, "action");
    const resource = reqString(r, key, "resource");
    const effect = optEnum(r, key, "effect", ["allow", "deny", "ask"] as const);
    if (effect === undefined) fail(`${key}.effect`, "is required (allow, deny or ask).");
    return { action, resource, effect };
  });
  return { rules, ...(defaultMode !== undefined ? { defaultMode } : {}) };
}

export function parsePricing(root: Table): Config["pricing"] {
  const t = section(root, "pricing");
  const out: Config["pricing"] = {};
  for (const [model, v] of Object.entries(t)) {
    const key = `pricing."${model}"`;
    if (!isTable(v)) fail(key, "must be a table with input and output (USD per million tokens).");
    rejectUnknown(v, key, ["input", "output", "cache_read", "cache_write"]);
    const input = optNumber(v, key, "input", { min: 0 });
    const output = optNumber(v, key, "output", { min: 0 });
    if (input === undefined) fail(`${key}.input`, "is required.");
    if (output === undefined) fail(`${key}.output`, "is required.");
    const cacheRead = optNumber(v, key, "cache_read", { min: 0 });
    const cacheWrite = optNumber(v, key, "cache_write", { min: 0 });
    out[model] = {
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    };
  }
  return out;
}

export function parseSkills(root: Table): SkillsConfig {
  const t = section(root, "skills");
  rejectUnknown(t, "skills", ["enabled"]);
  return { enabled: optBool(t, "skills", "enabled") ?? DEFAULT_SKILLS.enabled };
}

export function parseMode(root: Table): ModeConfig | undefined {
  if (root.mode === undefined) return undefined;
  const t = section(root, "mode");
  rejectUnknown(t, "mode", ["default"]);
  return { default: optEnum(t, "mode", "default", MODES) ?? DEFAULT_MODE.default };
}

export function parseUi(root: Table): UiConfig | undefined {
  if (root.ui === undefined) return undefined;
  const t = section(root, "ui");
  rejectUnknown(t, "ui", ["show_thinking"]);
  return { showThinking: optBool(t, "ui", "show_thinking") ?? DEFAULT_UI.showThinking };
}

export function parseTelegram(root: Table): TelegramConfig | undefined {
  if (root.telegram === undefined) return undefined;
  const t = section(root, "telegram");
  rejectUnknown(t, "telegram", ["token_env", "allowed_chat_ids", "allowed_user_ids", "cwd"]);
  const tokenEnv = optString(t, "telegram", "token_env");
  if (tokenEnv !== undefined) {
    if (tokenEnv.trim() === "") fail("telegram.token_env", "must not be empty (omit it to use the default TELEGRAM_BOT_TOKEN).");
    if (!isEnvVarName(tokenEnv)) {
      fail("telegram.token_env", "must be the NAME of an environment variable, not the token itself.");
    }
  }
  const intList = (key: string): number[] => {
    const raw = t[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== "number" || !Number.isInteger(x))) {
      fail(`telegram.${key}`, "must be an array of integers.");
    }
    return [...(raw as number[])];
  };
  const allowedChatIds = intList("allowed_chat_ids");
  const allowedUserIds = intList("allowed_user_ids");
  const cwd = optString(t, "telegram", "cwd");
  if (cwd !== undefined && cwd.trim() === "") fail("telegram.cwd", "must not be empty.");
  return {
    allowedChatIds,
    ...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

export function parseVerify(root: Table): VerifyConfig | undefined {
  if (root.verify === undefined) return undefined;
  const t = section(root, "verify");
  rejectUnknown(t, "verify", ["command", "timeout_s"]);
  const command = optString(t, "verify", "command");
  if (command !== undefined && command.trim() === "") fail("verify.command", "must not be empty (omit the table to disable).");
  const timeoutS = optNumber(t, "verify", "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (timeoutS !== undefined && timeoutS <= 0) fail("verify.timeout_s", "must be greater than 0.");
  return {
    ...(command !== undefined ? { command } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
  };
}
