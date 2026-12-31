// Writes `config.toml`.

import { formatActiveHours } from "../shared/schedule";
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
  DEFAULT_ACP_ENGINE,
  DEFAULT_CLAUDE_CLI,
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
      if (f.maxTokens !== undefined) entry.max_tokens = f.maxTokens;
      if (f.maxTokensParam !== undefined) entry.max_tokens_param = f.maxTokensParam;
      if (f.effort !== undefined) entry.effort = f.effort;
      return entry;
    });
  }

  const limits: Table = { max_turns: config.limits.maxTurns };
  if (config.limits.maxCostUsd !== undefined) limits.max_cost_usd = config.limits.maxCostUsd;
  if (config.limits.maxCostUsdPerDay !== undefined) limits.max_cost_usd_per_day = config.limits.maxCostUsdPerDay;
  if (config.limits.maxCostUsdPerMonth !== undefined) limits.max_cost_usd_per_month = config.limits.maxCostUsdPerMonth;
  if (config.limits.parallelTools !== undefined) limits.parallel_tools = config.limits.parallelTools;
  if (config.limits.toolConcurrency !== undefined) limits.tool_concurrency = config.limits.toolConcurrency;
  if (config.limits.maxParallel !== undefined) limits.max_parallel = config.limits.maxParallel;
  if (config.limits.lengthContinuations !== undefined) limits.length_continuations = config.limits.lengthContinuations;
  if (config.limits.repetitionGuard !== undefined) limits.repetition_guard = config.limits.repetitionGuard;
  if (config.limits.maxWallS !== undefined) limits.max_wall_s = config.limits.maxWallS;
  if (config.limits.maxTotalTokens !== undefined) limits.max_total_tokens = config.limits.maxTotalTokens;
  if (config.limits.wrapUpAt !== undefined) limits.wrap_up_at = config.limits.wrapUpAt;
  if (config.limits.loopGuard !== undefined) limits.loop_guard = config.limits.loopGuard;

  const bash: Table = {};
  if (config.bash.shell !== undefined) bash.shell = config.bash.shell;
  bash.timeout_s = config.bash.timeoutS;
  bash.max_timeout_s = config.bash.maxTimeoutS;
  bash.env_passthrough = config.bash.envPassthrough;
  if (!config.bash.condense) bash.condense = false;
  if (config.bash.background !== undefined) bash.background = config.bash.background;
  if (config.bash.promoteOnTimeout !== undefined) bash.promote_on_timeout = config.bash.promoteOnTimeout;
  if (config.bash.maxJobs !== undefined) bash.max_jobs = config.bash.maxJobs;
  if (config.bash.ringKb !== undefined) bash.ring_kb = config.bash.ringKb;

  const memory: Table = { provider: config.memory.provider };
  for (const [name, settings] of Object.entries(config.memory.settings)) memory[name] = settings;

  const out: Table = { llm: llmTable, limits, bash, memory };
  const instructions: Table = {};
  if (config.instructions.files.join("\0") !== DEFAULT_INSTRUCTIONS.files.join("\0")) instructions.files = config.instructions.files;
  if (config.instructions.maxChars !== DEFAULT_INSTRUCTIONS.maxChars) instructions.max_chars = config.instructions.maxChars;
  if (config.instructions.user !== undefined) instructions.user = config.instructions.user;
  if (config.instructions.nested !== undefined) instructions.nested = config.instructions.nested;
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
  const hasPermExtras = config.permissions.diffPreview !== undefined || config.permissions.diffPreviewLines !== undefined;
  if (config.permissions.rules.length > 0 || hasDefaultMode || hasPermExtras) {
    const perm: Table = {};
    if (hasDefaultMode) perm.default_mode = config.permissions.defaultMode;
    if (config.permissions.diffPreview !== undefined) perm.diff_preview = config.permissions.diffPreview;
    if (config.permissions.diffPreviewLines !== undefined) perm.diff_preview_lines = config.permissions.diffPreviewLines;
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
  if (r.memoryFlush !== undefined) review.memory_flush = r.memoryFlush;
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
    if (s.denyTools !== undefined && s.denyTools.length > 0) t.deny_tools = s.denyTools;
    if (s.maxResultChars !== undefined) t.max_result_chars = s.maxResultChars;
    if (s.batch !== undefined) t.batch = s.batch;
    if (s.persist !== undefined) t.persist = s.persist;
    if (s.maxResumes !== undefined) t.max_resumes = s.maxResumes;
    if (s.maxRunning !== undefined) t.max_running = s.maxRunning;
    if (s.maxQueued !== undefined) t.max_queued = s.maxQueued;
    if (s.background !== undefined) t.background = s.background;
    if (s.maxWakes !== undefined) t.max_wakes = s.maxWakes;
    if (s.stallIdleS !== undefined) t.stall_idle_s = s.stallIdleS;
    if (s.stallToolS !== undefined) t.stall_tool_s = s.stallToolS;
    if (s.timeoutS !== undefined) t.timeout_s = s.timeoutS;
    if (s.worktree !== undefined) t.worktree = s.worktree;
    if (s.btw !== undefined) t.btw = s.btw;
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
    if (config.telegram.pairing !== undefined) t.pairing = config.telegram.pairing;
    if (config.telegram.acceptMedia !== undefined) t.accept_media = config.telegram.acceptMedia;
    if (config.telegram.maxFileMb !== undefined) t.max_file_mb = config.telegram.maxFileMb;
    out.telegram = t;
  }
  if (config.verify !== undefined) {
    const t: Table = {};
    if (config.verify.command !== undefined) t.command = config.verify.command;
    if (config.verify.timeoutS !== undefined) t.timeout_s = config.verify.timeoutS;
    if (config.verify.rules !== undefined && config.verify.rules.length > 0) {
      t.rules = config.verify.rules.map((vr) => ({
        glob: vr.glob,
        command: vr.command,
        kind: vr.kind,
        ...(vr.timeoutS !== undefined ? { timeout_s: vr.timeoutS } : {}),
      }));
    }
    out.verify = t;
  }
  if (config.mcp !== undefined) {
    const t: Table = { enabled: config.mcp.enabled };
    if (config.mcp.deferred !== undefined) t.deferred = config.mcp.deferred;
    if (config.mcp.deferredThreshold !== undefined) t.deferred_threshold = config.mcp.deferredThreshold;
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
      if (s.shared !== undefined) entry.shared = s.shared;
      servers[name] = entry;
    }
    if (Object.keys(servers).length > 0) t.servers = servers;
    out.mcp = t;
  }
  if (config.modes !== undefined && Object.keys(config.modes).length > 0) {
    const modes: Table = {};
    for (const [name, m] of Object.entries(config.modes)) {
      const entry: Table = {};
      if (m.groups !== undefined) entry.groups = m.groups;
      if (m.editGlobs !== undefined) entry.edit_globs = m.editGlobs;
      if (m.model !== undefined) entry.model = m.model;
      if (m.prompt !== undefined) entry.prompt = m.prompt;
      if (m.maxTurns !== undefined) entry.max_turns = m.maxTurns;
      modes[name] = entry;
    }
    out.modes = modes;
  }
  if (config.models !== undefined) {
    const t: Table = {};
    if (config.models.fast !== undefined) t.fast = config.models.fast;
    if (config.models.strong !== undefined) t.strong = config.models.strong;
    out.models = t;
  }
  if (config.stopGate !== undefined) {
    out.stop_gate = { todos: config.stopGate.todos, verify: config.stopGate.verify, max_nudges: config.stopGate.maxNudges };
  }
  if (config.security !== undefined) {
    out.security = { redact: config.security.redact, injection_scan: config.security.injectionScan };
  }
  if (config.debug !== undefined) out.debug = { trace: config.debug.trace };
  if (config.search !== undefined) out.search = { backend: config.search.backend };
  if (config.sessions !== undefined) {
    out.sessions = {
      retention_days: config.sessions.retentionDays,
      max_spill_mb: config.sessions.maxSpillMb,
      ...(config.sessions.historyTool !== undefined ? { history_tool: config.sessions.historyTool } : {}),
      ...(config.sessions.durability !== undefined ? { durability: config.sessions.durability } : {}),
    };
  }
  if (config.checkpoints !== undefined) {
    out.checkpoints = { surfaces: config.checkpoints.surfaces, max_untracked_mb: config.checkpoints.maxUntrackedMb };
  }
  if (config.sandbox !== undefined) {
    out.sandbox = { mode: config.sandbox.mode, network: config.sandbox.network, extra_writable: config.sandbox.extraWritable };
  }
  if (config.web !== undefined) {
    const t: Table = { enabled: config.web.enabled, max_chars: config.web.maxChars, search: config.web.search };
    if (config.web.searchUrl !== undefined) t.search_url = config.web.searchUrl;
    if (config.web.apiKeyEnv !== undefined) t.api_key_env = config.web.apiKeyEnv;
    out.web = t;
  }
  if (config.edit !== undefined) {
    out.edit = { anchors: config.edit.anchors, patch_models: config.edit.patchModels };
  }
  if (config.hooks !== undefined && config.hooks.length > 0) {
    out.hooks = config.hooks.map((h) => ({
      event: h.event,
      ...(h.match !== undefined ? { match: h.match } : {}),
      command: h.command,
      timeout_s: h.timeoutS,
      fail_closed: h.failClosed,
      rewake: h.rewake,
    }));
  }
  if (config.schedule !== undefined) {
    out.schedule = {
      enabled: config.schedule.enabled,
      max_runs_per_day: config.schedule.maxRunsPerDay,
      heartbeat_every: config.schedule.heartbeatEvery,
      ...(config.schedule.activeHours ? { active_hours: formatActiveHours(config.schedule.activeHours) } : {}),
      ...(config.schedule.jobs.length > 0
        ? {
            jobs: config.schedule.jobs.map(({ activeHours, ...job }) => ({
              ...job,
              ...(activeHours ? { active_hours: formatActiveHours(activeHours) } : {}),
            })),
          }
        : {}),
    };
  }
  if (config.engine !== undefined) {
    const { kind, claudeCli: c, acp: a } = config.engine;
    const cli: Table = {};
    if (c.command !== DEFAULT_CLAUDE_CLI.command) cli.command = c.command;
    if (c.model !== undefined) cli.model = c.model;
    if (c.useApiKey !== DEFAULT_CLAUDE_CLI.useApiKey) cli.use_api_key = c.useApiKey;
    if (c.envPassthrough.length > 0) cli.env_passthrough = c.envPassthrough;
    const acp: Table = {};
    if (a.name !== DEFAULT_ACP_ENGINE.name) acp.name = a.name;
    if (a.command !== DEFAULT_ACP_ENGINE.command) acp.command = a.command;
    if (JSON.stringify(a.args) !== JSON.stringify(DEFAULT_ACP_ENGINE.args)) acp.args = a.args;
    if (a.useApiKey !== DEFAULT_ACP_ENGINE.useApiKey) acp.use_api_key = a.useApiKey;
    if (a.envPassthrough.length > 0) acp.env_passthrough = a.envPassthrough;
    out.engine = {
      ...(kind !== "karsa" ? { kind } : {}),
      ...(Object.keys(cli).length > 0 ? { claude_cli: cli } : {}),
      ...(Object.keys(acp).length > 0 ? { acp } : {}),
    };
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
