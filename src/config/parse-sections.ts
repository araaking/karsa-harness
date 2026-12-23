// Parses every other table of `config.toml`, one function each.

import { isEnvVarName } from "../shared/env-name";
import { parseActiveHours, parseIntervalMs, type ActiveHours } from "../shared/schedule";
import {
  type ConfigRule,
  MCP_CWDS,
  MODES,
  PERMISSION_MODES,
  LOOP_GUARD_MODES,
  TOOL_CONCURRENCY_MODES,
  REPETITION_GUARD_MODES,
  STOP_GATE_VERIFY_MODES,
  REDACT_MODES,
  INJECTION_SCAN_MODES,
  SEARCH_BACKENDS,
  SANDBOX_MODES,
  WEB_SEARCH_PROVIDERS,
  HOOK_EVENTS,
  TOOL_GROUPS,
  type ModeConfig,
  type CustomModeConfig,
  type ModelsConfig,
  type UiConfig,
  type TelegramConfig,
  type Config,
  type InstructionsConfig,
  type NotifyConfig,
  type VerifyConfig,
  type VerifyRuleConfig,
  type SkillsConfig,
  type StopGateConfig,
  type SecurityConfig,
  type DebugConfig,
  type SearchConfig,
  type SessionsConfig,
  type CheckpointsConfig,
  type SandboxConfig,
  type WebConfig,
  type EditConfig,
  type UserHookConfig,
  type ScheduleConfig,
  type ScheduleJobConfig,
  type ToolGroup,
  type EngineConfig,
  type AcpEngineConfig,
  type ClaudeCliConfig,
  ENGINE_KINDS,
  DEFAULT_ACP_ENGINE,
  DEFAULT_CLAUDE_CLI,
  DEFAULT_SKILLS,
  DEFAULT_MODE,
  DEFAULT_UI,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_NOTIFY,
  DEFAULT_STOP_GATE,
  DEFAULT_SECURITY,
  DEFAULT_DEBUG,
  DEFAULT_SEARCH,
  DEFAULT_SESSIONS,
  LOG_DURABILITY_MODES,
  DEFAULT_CHECKPOINTS,
  DEFAULT_SANDBOX,
  DEFAULT_WEB,
  DEFAULT_EDIT,
  DEFAULT_SCHEDULE,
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
    "tool_concurrency",
    "max_parallel",
    "length_continuations",
    "repetition_guard",
    "max_wall_s",
    "max_total_tokens",
    "wrap_up_at",
    "loop_guard",
  ]);
  const maxTurns = optNumber(t, "limits", "max_turns", { integer: true, min: 1 }) ?? DEFAULT_MAX_TURNS;
  const maxCostUsd = positive(t, "limits", "max_cost_usd");
  const perDay = positive(t, "limits", "max_cost_usd_per_day");
  const perMonth = positive(t, "limits", "max_cost_usd_per_month");
  const parallelTools = optBool(t, "limits", "parallel_tools");
  const toolConcurrency = optEnum(t, "limits", "tool_concurrency", TOOL_CONCURRENCY_MODES);
  const maxParallel = optNumber(t, "limits", "max_parallel", { integer: true, min: 1 });
  const lengthContinuations = optNumber(t, "limits", "length_continuations", { integer: true, min: 0 });
  const repetitionGuard = optEnum(t, "limits", "repetition_guard", REPETITION_GUARD_MODES);
  const maxWallS = positive(t, "limits", "max_wall_s");
  const maxTotalTokens = optNumber(t, "limits", "max_total_tokens", { integer: true, min: 1 });
  const wrapUpAt = optNumber(t, "limits", "wrap_up_at", { min: 0, max: 1 });
  if (wrapUpAt !== undefined && wrapUpAt <= 0) fail("limits.wrap_up_at", "must be greater than 0 and at most 1.");
  const loopGuard = optEnum(t, "limits", "loop_guard", LOOP_GUARD_MODES);
  return {
    maxTurns,
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(perDay !== undefined ? { maxCostUsdPerDay: perDay } : {}),
    ...(perMonth !== undefined ? { maxCostUsdPerMonth: perMonth } : {}),
    ...(parallelTools !== undefined ? { parallelTools } : {}),
    ...(toolConcurrency !== undefined ? { toolConcurrency } : {}),
    ...(maxParallel !== undefined ? { maxParallel } : {}),
    ...(lengthContinuations !== undefined ? { lengthContinuations } : {}),
    ...(repetitionGuard !== undefined ? { repetitionGuard } : {}),
    ...(maxWallS !== undefined ? { maxWallS } : {}),
    ...(maxTotalTokens !== undefined ? { maxTotalTokens } : {}),
    ...(wrapUpAt !== undefined ? { wrapUpAt } : {}),
    ...(loopGuard !== undefined ? { loopGuard } : {}),
  };
}

export function parseBash(root: Table): Config["bash"] {
  const t = section(root, "bash");
  rejectUnknown(t, "bash", [
    "shell",
    "timeout_s",
    "max_timeout_s",
    "env_passthrough",
    "condense",
    "background",
    "promote_on_timeout",
    "max_jobs",
    "ring_kb",
  ]);
  const shell = optString(t, "bash", "shell");
  const timeoutS = optNumber(t, "bash", "timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_TIMEOUT_S;
  const maxTimeoutS = optNumber(t, "bash", "max_timeout_s", { integer: true, min: 1, max: MAX_TIMEOUT_S }) ?? DEFAULT_MAX_TIMEOUT_S;
  if (maxTimeoutS < timeoutS) fail("bash.max_timeout_s", "must not be smaller than bash.timeout_s.");
  const background = optBool(t, "bash", "background");
  const promoteOnTimeout = optBool(t, "bash", "promote_on_timeout");
  const maxJobs = optNumber(t, "bash", "max_jobs", { integer: true, min: 1 });
  const ringKb = optNumber(t, "bash", "ring_kb", { integer: true, min: 16 });
  return {
    ...(shell !== undefined && shell.trim() !== "" ? { shell } : {}),
    timeoutS,
    maxTimeoutS,
    envPassthrough: optStrings(t, "bash", "env_passthrough") ?? [],
    condense: optBool(t, "bash", "condense") ?? true,
    ...(background !== undefined ? { background } : {}),
    ...(promoteOnTimeout !== undefined ? { promoteOnTimeout } : {}),
    ...(maxJobs !== undefined ? { maxJobs } : {}),
    ...(ringKb !== undefined ? { ringKb } : {}),
  };
}

export function parseInstructions(root: Table): InstructionsConfig {
  const t = section(root, "instructions");
  rejectUnknown(t, "instructions", ["files", "max_chars", "user", "nested"]);
  const files = optStrings(t, "instructions", "files");
  for (const f of files ?? []) {
    if (f.trim() === "" || /^([/\\]|[A-Za-z]:)/.test(f) || f.split(/[/\\]/).includes("..")) {
      fail("instructions.files", "must hold file names relative to the project folder.");
    }
  }
  const user = optBool(t, "instructions", "user");
  const nested = optBool(t, "instructions", "nested");
  return {
    files: files ?? [...DEFAULT_INSTRUCTIONS.files],
    maxChars: optNumber(t, "instructions", "max_chars", { integer: true, min: 1 }) ?? DEFAULT_INSTRUCTIONS.maxChars,
    ...(user !== undefined ? { user } : {}),
    ...(nested !== undefined ? { nested } : {}),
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
  rejectUnknown(t, "permissions", ["rules", "default_mode", "diff_preview", "diff_preview_lines"]);
  const defaultMode = optEnum(t, "permissions", "default_mode", PERMISSION_MODES);
  const diffPreview = optBool(t, "permissions", "diff_preview");
  const diffPreviewLines = optNumber(t, "permissions", "diff_preview_lines", { integer: true, min: 10 });
  const raw = t.rules;
  const extras = {
    ...(defaultMode !== undefined ? { defaultMode } : {}),
    ...(diffPreview !== undefined ? { diffPreview } : {}),
    ...(diffPreviewLines !== undefined ? { diffPreviewLines } : {}),
  };
  if (raw === undefined) return { rules: [], ...extras };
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
  return { rules, ...extras };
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

export function parseMode(root: Table, custom: readonly string[]): ModeConfig | undefined {
  if (root.mode === undefined) return undefined;
  const t = section(root, "mode");
  rejectUnknown(t, "mode", ["default"]);
  return { default: optEnum(t, "mode", "default", [...new Set([...MODES, ...custom])]) ?? DEFAULT_MODE.default };
}

export function parseModes(root: Table): Record<string, CustomModeConfig> | undefined {
  if (root.modes === undefined) return undefined;
  const t = section(root, "modes");
  const out: Record<string, CustomModeConfig> = {};
  for (const [name, v] of Object.entries(t)) {
    const key = `modes."${name}"`;
    if (!isTable(v)) fail(key, "must be a table.");
    rejectUnknown(v, key, ["groups", "edit_globs", "model", "prompt", "max_turns"]);
    const rawGroups = optStrings(v, key, "groups");
    let groups: ToolGroup[] | undefined;
    if (rawGroups !== undefined) {
      for (const g of rawGroups) {
        if (!(TOOL_GROUPS as readonly string[]).includes(g)) {
          fail(`${key}.groups`, `unknown group "${g}" (one of: ${TOOL_GROUPS.join(", ")}).`);
        }
      }
      groups = rawGroups as ToolGroup[];
    }
    const editGlobs = optStrings(v, key, "edit_globs");
    const model = optString(v, key, "model");
    const prompt = optString(v, key, "prompt");
    const maxTurns = optNumber(v, key, "max_turns", { integer: true, min: 1 });
    out[name] = {
      ...(groups !== undefined ? { groups } : {}),
      ...(editGlobs !== undefined ? { editGlobs } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(maxTurns !== undefined ? { maxTurns } : {}),
    };
  }
  return out;
}

export function parseModels(root: Table): ModelsConfig | undefined {
  if (root.models === undefined) return undefined;
  const t = section(root, "models");
  rejectUnknown(t, "models", ["fast", "strong"]);
  const fast = optString(t, "models", "fast");
  const strong = optString(t, "models", "strong");
  return {
    ...(fast !== undefined && fast.trim() !== "" ? { fast } : {}),
    ...(strong !== undefined && strong.trim() !== "" ? { strong } : {}),
  };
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
  rejectUnknown(t, "telegram", ["token_env", "allowed_chat_ids", "allowed_user_ids", "cwd", "pairing", "accept_media", "max_file_mb"]);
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
  const pairing = optBool(t, "telegram", "pairing");
  const acceptMedia = optBool(t, "telegram", "accept_media");
  const maxFileMb = optNumber(t, "telegram", "max_file_mb", { min: 1, max: 20 });
  return {
    allowedChatIds,
    ...(allowedUserIds.length > 0 ? { allowedUserIds } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(pairing !== undefined ? { pairing } : {}),
    ...(acceptMedia !== undefined ? { acceptMedia } : {}),
    ...(maxFileMb !== undefined ? { maxFileMb } : {}),
  };
}

export function parseVerify(root: Table): VerifyConfig | undefined {
  if (root.verify === undefined) return undefined;
  const t = section(root, "verify");
  rejectUnknown(t, "verify", ["command", "timeout_s", "rules"]);
  const command = optString(t, "verify", "command");
  if (command !== undefined && command.trim() === "") fail("verify.command", "must not be empty (omit the table to disable).");
  const timeoutS = optNumber(t, "verify", "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
  if (timeoutS !== undefined && timeoutS <= 0) fail("verify.timeout_s", "must be greater than 0.");
  let rules: VerifyRuleConfig[] | undefined;
  if (t.rules !== undefined) {
    if (!Array.isArray(t.rules)) fail("verify.rules", "must be an array of tables ([[verify.rules]]).");
    rules = t.rules.map((r, i) => {
      const key = `verify.rules[${i}]`;
      if (!isTable(r)) fail(key, "must be a table.");
      rejectUnknown(r, key, ["glob", "command", "kind", "timeout_s"]);
      const glob = reqString(r, key, "glob");
      const cmd = optStrings(r, key, "command");
      if (!cmd || cmd.length === 0) fail(`${key}.command`, "is required (non-empty argv array).");
      const kind = optEnum(r, key, "kind", ["check", "format"] as const) ?? "check";
      const rTimeout = optNumber(r, key, "timeout_s", { min: 0, max: MAX_TIMEOUT_S });
      if (rTimeout !== undefined && rTimeout <= 0) fail(`${key}.timeout_s`, "must be greater than 0.");
      return { glob, command: cmd, kind, ...(rTimeout !== undefined ? { timeoutS: rTimeout } : {}) };
    });
  }
  return {
    ...(command !== undefined ? { command } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(rules !== undefined && rules.length > 0 ? { rules } : {}),
  };
}

export function parseStopGate(root: Table): StopGateConfig | undefined {
  if (root.stop_gate === undefined) return undefined;
  const t = section(root, "stop_gate");
  rejectUnknown(t, "stop_gate", ["todos", "verify", "max_nudges"]);
  return {
    todos: optBool(t, "stop_gate", "todos") ?? DEFAULT_STOP_GATE.todos,
    verify: optEnum(t, "stop_gate", "verify", STOP_GATE_VERIFY_MODES) ?? DEFAULT_STOP_GATE.verify,
    maxNudges: optNumber(t, "stop_gate", "max_nudges", { integer: true, min: 0 }) ?? DEFAULT_STOP_GATE.maxNudges,
  };
}

export function parseSecurity(root: Table): SecurityConfig | undefined {
  if (root.security === undefined) return undefined;
  const t = section(root, "security");
  rejectUnknown(t, "security", ["redact", "injection_scan"]);
  return {
    redact: optEnum(t, "security", "redact", REDACT_MODES) ?? DEFAULT_SECURITY.redact,
    injectionScan: optEnum(t, "security", "injection_scan", INJECTION_SCAN_MODES) ?? DEFAULT_SECURITY.injectionScan,
  };
}

export function parseDebug(root: Table): DebugConfig | undefined {
  if (root.debug === undefined) return undefined;
  const t = section(root, "debug");
  rejectUnknown(t, "debug", ["trace"]);
  return { trace: optBool(t, "debug", "trace") ?? DEFAULT_DEBUG.trace };
}

export function parseSearch(root: Table): SearchConfig | undefined {
  if (root.search === undefined) return undefined;
  const t = section(root, "search");
  rejectUnknown(t, "search", ["backend"]);
  return { backend: optEnum(t, "search", "backend", SEARCH_BACKENDS) ?? DEFAULT_SEARCH.backend };
}

export function parseSessions(root: Table): SessionsConfig | undefined {
  if (root.sessions === undefined) return undefined;
  const t = section(root, "sessions");
  rejectUnknown(t, "sessions", ["retention_days", "max_spill_mb", "history_tool", "durability"]);
  const historyTool = optBool(t, "sessions", "history_tool");
  const durability = optEnum(t, "sessions", "durability", LOG_DURABILITY_MODES);
  return {
    ...(historyTool !== undefined ? { historyTool } : {}),
    ...(durability !== undefined ? { durability } : {}),
    retentionDays: optNumber(t, "sessions", "retention_days", { integer: true, min: 0 }) ?? DEFAULT_SESSIONS.retentionDays,
    maxSpillMb: optNumber(t, "sessions", "max_spill_mb", { min: 1 }) ?? DEFAULT_SESSIONS.maxSpillMb,
  };
}

export function parseCheckpoints(root: Table): CheckpointsConfig | undefined {
  if (root.checkpoints === undefined) return undefined;
  const t = section(root, "checkpoints");
  rejectUnknown(t, "checkpoints", ["surfaces", "max_untracked_mb"]);
  return {
    surfaces: optStrings(t, "checkpoints", "surfaces") ?? [...DEFAULT_CHECKPOINTS.surfaces],
    maxUntrackedMb: optNumber(t, "checkpoints", "max_untracked_mb", { min: 0 }) ?? DEFAULT_CHECKPOINTS.maxUntrackedMb,
  };
}

export function parseSandbox(root: Table): SandboxConfig | undefined {
  if (root.sandbox === undefined) return undefined;
  const t = section(root, "sandbox");
  rejectUnknown(t, "sandbox", ["mode", "network", "extra_writable"]);
  return {
    mode: optEnum(t, "sandbox", "mode", SANDBOX_MODES) ?? DEFAULT_SANDBOX.mode,
    network: optBool(t, "sandbox", "network") ?? DEFAULT_SANDBOX.network,
    extraWritable: optStrings(t, "sandbox", "extra_writable") ?? [],
  };
}

export function parseWeb(root: Table): WebConfig | undefined {
  if (root.web === undefined) return undefined;
  const t = section(root, "web");
  rejectUnknown(t, "web", ["enabled", "max_chars", "search", "search_url", "api_key_env"]);
  const searchUrl = optString(t, "web", "search_url");
  if (searchUrl !== undefined && searchUrl.trim() !== "") {
    if (!URL.canParse(searchUrl)) fail("web.search_url", "must be a valid URL.");
    const proto = new URL(searchUrl).protocol;
    if (proto !== "http:" && proto !== "https:") fail("web.search_url", "must be an http:// or https:// URL.");
  }
  const apiKeyEnv = optString(t, "web", "api_key_env");
  if (apiKeyEnv !== undefined && apiKeyEnv !== "" && !isEnvVarName(apiKeyEnv)) {
    fail("web.api_key_env", "must be the NAME of an environment variable, not the key itself.");
  }
  return {
    enabled: optBool(t, "web", "enabled") ?? DEFAULT_WEB.enabled,
    maxChars: optNumber(t, "web", "max_chars", { integer: true, min: 500 }) ?? DEFAULT_WEB.maxChars,
    search: optEnum(t, "web", "search", WEB_SEARCH_PROVIDERS) ?? DEFAULT_WEB.search,
    ...(searchUrl !== undefined && searchUrl.trim() !== "" ? { searchUrl } : {}),
    ...(apiKeyEnv !== undefined && apiKeyEnv !== "" ? { apiKeyEnv } : {}),
  };
}

export function parseEdit(root: Table): EditConfig | undefined {
  if (root.edit === undefined) return undefined;
  const t = section(root, "edit");
  rejectUnknown(t, "edit", ["anchors", "patch_models"]);
  return {
    anchors: optBool(t, "edit", "anchors") ?? DEFAULT_EDIT.anchors,
    patchModels: optStrings(t, "edit", "patch_models") ?? [],
  };
}

export function parseHooks(root: Table): UserHookConfig[] | undefined {
  const raw = root.hooks;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) fail("hooks", "must be an array of tables ([[hooks]]).");
  return raw.map((r, i) => {
    const key = `hooks[${i}]`;
    if (!isTable(r)) fail(key, "must be a table.");
    rejectUnknown(r, key, ["event", "match", "command", "timeout_s", "fail_closed", "rewake"]);
    const event = optEnum(r, key, "event", HOOK_EVENTS);
    if (event === undefined) fail(`${key}.event`, `is required (one of: ${HOOK_EVENTS.join(", ")}).`);
    const match = optString(r, key, "match");
    const command = optStrings(r, key, "command");
    if (!command || command.length === 0) fail(`${key}.command`, "is required (non-empty argv array).");
    const timeoutS = optNumber(r, key, "timeout_s", { min: 1, max: 300 }) ?? 60;
    return {
      event,
      ...(match !== undefined ? { match } : {}),
      command,
      timeoutS,
      failClosed: optBool(r, key, "fail_closed") ?? false,
      rewake: optBool(r, key, "rewake") ?? false,
    };
  });
}

export function parseSchedule(root: Table): ScheduleConfig | undefined {
  if (root.schedule === undefined) return undefined;
  const t = section(root, "schedule");
  rejectUnknown(t, "schedule", ["enabled", "max_runs_per_day", "heartbeat_every", "active_hours", "jobs"]);
  const hours = (table: Table, key: string): { activeHours?: ActiveHours } => {
    const spec = optString(table, key, "active_hours");
    if (spec === undefined) return {};
    const window = parseActiveHours(spec);
    if (!window) fail(`${key}.active_hours`, 'must be "<from>-<to>" in local hours, such as "8-22".');
    return { activeHours: window };
  };
  const heartbeatEvery = optString(t, "schedule", "heartbeat_every") ?? DEFAULT_SCHEDULE.heartbeatEvery;
  if (heartbeatEvery !== "off" && parseIntervalMs(heartbeatEvery) === undefined) {
    fail("schedule.heartbeat_every", 'must be an interval such as "30m" or "2h", or "off".');
  }
  let jobs: ScheduleJobConfig[] = [];
  if (t.jobs !== undefined) {
    if (!Array.isArray(t.jobs)) fail("schedule.jobs", "must be an array of tables ([[schedule.jobs]]).");
    jobs = t.jobs.map((r, i) => {
      const key = `schedule.jobs[${i}]`;
      if (!isTable(r)) fail(key, "must be a table.");
      rejectUnknown(r, key, ["id", "when", "prompt", "active_hours"]);
      return {
        id: reqString(r, key, "id"),
        when: reqString(r, key, "when"),
        prompt: reqString(r, key, "prompt"),
        ...hours(r, key),
      };
    });
  }
  const ids = jobs.map((j) => j.id);
  // `heartbeat` names the last-run time of HEARTBEAT.md.
  if (ids.includes("heartbeat") || new Set(ids).size !== ids.length) {
    fail("schedule.jobs", 'need distinct ids, and "heartbeat" is taken.');
  }
  return {
    enabled: optBool(t, "schedule", "enabled") ?? DEFAULT_SCHEDULE.enabled,
    maxRunsPerDay: optNumber(t, "schedule", "max_runs_per_day", { integer: true, min: 1 }) ?? DEFAULT_SCHEDULE.maxRunsPerDay,
    heartbeatEvery,
    ...hours(t, "schedule"),
    jobs,
  };
}

export function parseEngine(root: Table): EngineConfig | undefined {
  if (root.engine === undefined) return undefined;
  const t = section(root, "engine");
  rejectUnknown(t, "engine", ["kind", "claude_cli", "acp"]);
  return { kind: optEnum(t, "engine", "kind", ENGINE_KINDS) ?? "karsa", claudeCli: parseClaudeCli(t), acp: parseAcpEngine(t) };
}

function parseClaudeCli(engine: Table): ClaudeCliConfig {
  const c = engine.claude_cli ?? {};
  if (!isTable(c)) fail("engine.claude_cli", "must be a table.");
  const prefix = "engine.claude_cli";
  rejectUnknown(c, prefix, ["command", "model", "use_api_key", "env_passthrough"]);
  const command = optString(c, prefix, "command") ?? DEFAULT_CLAUDE_CLI.command;
  if (command.trim() === "") fail(`${prefix}.command`, "must not be empty.");
  const model = optString(c, prefix, "model");
  return {
    command,
    ...(model !== undefined && model.trim() !== "" ? { model } : {}),
    useApiKey: optBool(c, prefix, "use_api_key") ?? DEFAULT_CLAUDE_CLI.useApiKey,
    envPassthrough: optStrings(c, prefix, "env_passthrough") ?? [],
  };
}

function parseAcpEngine(engine: Table): AcpEngineConfig {
  const c = engine.acp ?? {};
  if (!isTable(c)) fail("engine.acp", "must be a table.");
  const prefix = "engine.acp";
  rejectUnknown(c, prefix, ["name", "command", "args", "use_api_key", "env_passthrough"]);
  const name = optString(c, prefix, "name") ?? DEFAULT_ACP_ENGINE.name;
  if (name.trim() === "") fail(`${prefix}.name`, "must not be empty.");
  // Another product's name is not Karsa's to put on its own front ends.
  if (/claude\s*code/i.test(name)) fail(`${prefix}.name`, 'must not be "Claude Code".');
  const command = optString(c, prefix, "command") ?? DEFAULT_ACP_ENGINE.command;
  if (command.trim() === "") fail(`${prefix}.command`, "must not be empty.");
  return {
    name,
    command,
    args: optStrings(c, prefix, "args") ?? [...DEFAULT_ACP_ENGINE.args],
    useApiKey: optBool(c, prefix, "use_api_key") ?? DEFAULT_ACP_ENGINE.useApiKey,
    envPassthrough: optStrings(c, prefix, "env_passthrough") ?? [],
  };
}
