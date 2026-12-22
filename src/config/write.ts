// Writes `config.toml`.

import { stringify } from "smol-toml";
import { writePrivateFile } from "../shared/atomic-file";
import {
  type Config,
  DEFAULT_SKILLS,
  DEFAULT_COMPACTION,
  DEFAULT_MODE,
  DEFAULT_UI,
  DEFAULT_SUBAGENT,
  DEFAULT_REVIEW,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_NOTIFY,
} from "./schema";
import type { Table } from "./toml";

/** The config as the plain object that is written to TOML (snake_case keys, no undefined values). */
export function toToml(config: Config): Table {
  const { llm } = config;
  const llmTable: Table = { provider: llm.provider, model: llm.model };
  if (llm.baseUrl !== undefined) llmTable.base_url = llm.baseUrl;
  llmTable.api_key_env = llm.apiKeyEnv;
  if (llm.contextWindow !== undefined) llmTable.context_window = llm.contextWindow;
  if (llm.maxTokens !== undefined) llmTable.max_tokens = llm.maxTokens;
  if (llm.maxTokensParam !== undefined) llmTable.max_tokens_param = llm.maxTokensParam;
  if (llm.effort !== undefined) llmTable.effort = llm.effort;
  if (llm.autoCache !== undefined) llmTable.auto_cache = llm.autoCache;
  if (llm.eagerInputStreaming !== undefined) llmTable.eager_input_streaming = llm.eagerInputStreaming;
  if (llm.anthropicVersion !== undefined) llmTable.anthropic_version = llm.anthropicVersion;
  if (llm.connectTimeoutS !== undefined) llmTable.connect_timeout_s = llm.connectTimeoutS;
  if (llm.idleTimeoutS !== undefined) llmTable.idle_timeout_s = llm.idleTimeoutS;
  if (llm.fallbacks !== undefined && llm.fallbacks.length > 0) {
    llmTable.fallback = llm.fallbacks.map((f) => {
      const entry: Table = { provider: f.provider, model: f.model };
      if (f.baseUrl !== undefined) entry.base_url = f.baseUrl;
      if (f.apiKeyEnv !== undefined) entry.api_key_env = f.apiKeyEnv;
      return entry;
    });
  }

  const limits: Table = { max_turns: config.limits.maxTurns };
  if (config.limits.maxCostUsd !== undefined) limits.max_cost_usd = config.limits.maxCostUsd;
  if (config.limits.maxCostUsdPerDay !== undefined) limits.max_cost_usd_per_day = config.limits.maxCostUsdPerDay;
  if (config.limits.maxCostUsdPerMonth !== undefined) limits.max_cost_usd_per_month = config.limits.maxCostUsdPerMonth;
  if (config.limits.parallelTools !== undefined) limits.parallel_tools = config.limits.parallelTools;
  if (config.limits.loopGuard !== undefined) limits.loop_guard = config.limits.loopGuard;

  const bash: Table = {};
  if (config.bash.shell !== undefined) bash.shell = config.bash.shell;
  bash.timeout_s = config.bash.timeoutS;
  bash.max_timeout_s = config.bash.maxTimeoutS;
  bash.env_passthrough = config.bash.envPassthrough;
  if (!config.bash.condense) bash.condense = false;

  const memory: Table = { provider: config.memory.provider };
  for (const [name, settings] of Object.entries(config.memory.settings)) memory[name] = settings;

  const out: Table = { llm: llmTable, limits, bash, memory };
  const instructions: Table = {};
  if (config.instructions.files.join("\0") !== DEFAULT_INSTRUCTIONS.files.join("\0")) instructions.files = config.instructions.files;
  if (config.instructions.maxChars !== DEFAULT_INSTRUCTIONS.maxChars) instructions.max_chars = config.instructions.maxChars;
  if (Object.keys(instructions).length > 0) out.instructions = instructions;
  if (config.notify !== undefined) {
    const n = config.notify;
    out.notify = {
      ...(n.bell !== DEFAULT_NOTIFY.bell ? { bell: n.bell } : {}),
      ...(n.command !== undefined ? { command: n.command } : {}),
      ...(n.minSeconds !== DEFAULT_NOTIFY.minSeconds ? { min_seconds: n.minSeconds } : {}),
    };
  }
  const hasDefaultMode = config.permissions.defaultMode !== undefined && config.permissions.defaultMode !== "ask";
  if (config.permissions.rules.length > 0 || hasDefaultMode) {
    const perm: Table = {};
    if (hasDefaultMode) perm.default_mode = config.permissions.defaultMode;
    if (config.permissions.rules.length > 0) perm.rules = config.permissions.rules.map((r) => ({ ...r }));
    out.permissions = perm;
  }
  const pricing: Table = {};
  for (const [model, p] of Object.entries(config.pricing)) {
    const entry: Table = { input: p.input, output: p.output };
    if (p.cacheRead !== undefined) entry.cache_read = p.cacheRead;
    if (p.cacheWrite !== undefined) entry.cache_write = p.cacheWrite;
    pricing[model] = entry;
  }
  if (Object.keys(pricing).length > 0) out.pricing = pricing;
  // Only what differs from the defaults is written, so a fresh config stays short.
  if (config.skills.enabled !== DEFAULT_SKILLS.enabled) out.skills = { enabled: config.skills.enabled };
  const review: Table = {};
  const r = config.review;
  const d = DEFAULT_REVIEW;
  if (r.enabled !== d.enabled) review.enabled = r.enabled;
  if (r.memoryInterval !== d.memoryInterval) review.memory_interval = r.memoryInterval;
  if (r.skillInterval !== d.skillInterval) review.skill_interval = r.skillInterval;
  if (r.maxIterations !== d.maxIterations) review.max_iterations = r.maxIterations;
  if (r.onExit !== d.onExit) review.on_exit = r.onExit;
  if (r.exitTimeoutS !== d.exitTimeoutS) review.exit_timeout_s = r.exitTimeoutS;
  if (r.model !== undefined) review.model = r.model;
  if (r.provider !== undefined) review.provider = r.provider;
  if (r.baseUrl !== undefined) review.base_url = r.baseUrl;
  if (r.apiKeyEnv !== undefined) review.api_key_env = r.apiKeyEnv;
  if (r.contextWindow !== undefined) review.context_window = r.contextWindow;
  if (r.curatorInterval !== undefined) review.curator_interval = r.curatorInterval;
  if (r.fallback !== undefined) review.fallback = r.fallback;
  if (r.autoAcceptSkills !== d.autoAcceptSkills) review.auto_accept_skills = r.autoAcceptSkills;
  if (Object.keys(review).length > 0) out.review = review;
  // Optional sections: written (possibly empty) whenever the object is present, so a config
  // that carries one round-trips; absent stays absent.
  if (config.compaction !== undefined) {
    const c = config.compaction;
    const t: Table = {};
    if (c.enabled !== DEFAULT_COMPACTION.enabled) t.enabled = c.enabled;
    if (c.thresholdFraction !== DEFAULT_COMPACTION.thresholdFraction) t.threshold_fraction = c.thresholdFraction;
    if (c.keepRecent !== DEFAULT_COMPACTION.keepRecent) t.keep_recent = c.keepRecent;
    if (c.llmSummary === false) t.llm = false;
    if (c.keepRecentTokens !== undefined) t.keep_recent_tokens = c.keepRecentTokens;
    if (c.model !== undefined) t.model = c.model;
    if (c.fallback !== undefined) t.fallback = c.fallback;
    if (c.prune !== undefined) t.prune = c.prune;
    out.compaction = t;
  }
  if (config.mode !== undefined) {
    const t: Table = {};
    if (config.mode.default !== DEFAULT_MODE.default) t.default = config.mode.default;
    out.mode = t;
  }
  if (config.ui !== undefined) {
    const t: Table = {};
    if (config.ui.showThinking !== DEFAULT_UI.showThinking) t.show_thinking = config.ui.showThinking;
    out.ui = t;
  }
  if (config.subagent !== undefined) {
    const s = config.subagent;
    const t: Table = {};
    if (s.enabled !== DEFAULT_SUBAGENT.enabled) t.enabled = s.enabled;
    if (s.model !== undefined) t.model = s.model;
    if (s.fallback !== undefined) t.fallback = s.fallback;
    if (s.maxTurns !== DEFAULT_SUBAGENT.maxTurns) t.max_turns = s.maxTurns;
    out.subagent = t;
  }
  if (config.telegram !== undefined) {
    const t: Table = {};
    if (config.telegram.tokenEnv !== undefined) t.token_env = config.telegram.tokenEnv;
    if (config.telegram.allowedChatIds.length > 0) t.allowed_chat_ids = config.telegram.allowedChatIds;
    if (config.telegram.allowedUserIds !== undefined && config.telegram.allowedUserIds.length > 0) {
      t.allowed_user_ids = config.telegram.allowedUserIds;
    }
    if (config.telegram.cwd !== undefined) t.cwd = config.telegram.cwd;
    out.telegram = t;
  }
  if (config.verify !== undefined) {
    const t: Table = {};
    if (config.verify.command !== undefined) t.command = config.verify.command;
    if (config.verify.timeoutS !== undefined) t.timeout_s = config.verify.timeoutS;
    out.verify = t;
  }
  if (config.mcp !== undefined) {
    const t: Table = { enabled: config.mcp.enabled };
    const servers: Table = {};
    for (const [name, s] of Object.entries(config.mcp.servers)) {
      const entry: Table = {};
      if (s.command !== undefined) entry.command = s.command;
      if (s.args !== undefined) entry.args = s.args;
      if (s.env !== undefined) entry.env = s.env;
      if (s.url !== undefined) entry.url = s.url;
      if (s.transport !== undefined) entry.transport = s.transport;
      if (s.enabled !== undefined) entry.enabled = s.enabled;
      if (s.timeoutS !== undefined) entry.timeout_s = s.timeoutS;
      if (s.headers !== undefined) entry.headers = s.headers;
      if (s.cwd !== undefined) entry.cwd = s.cwd;
      servers[name] = entry;
    }
    if (Object.keys(servers).length > 0) t.servers = servers;
    out.mcp = t;
  }
  return out;
}

export function stringifyConfig(config: Config): string {
  return `${stringify(toToml(config))}\n`;
}

/** Writes the config (creating the folder). The file holds names of env vars, never keys. */
export async function writeConfig(path: string, config: Config): Promise<void> {
  await writePrivateFile(path, stringifyConfig(config));
}
