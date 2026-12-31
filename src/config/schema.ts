// The shape of `config.toml`, its allowed values and its defaults.

import type { ActiveHours } from "../shared/schedule";

export type LlmProviderName = "openai-compat" | "anthropic";

export const LLM_PROVIDERS: readonly LlmProviderName[] = ["openai-compat", "anthropic"];

export const MAX_TOKENS_PARAMS = ["max_tokens", "max_completion_tokens"] as const;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

export interface LlmConfig {
  provider: LlmProviderName;
  model: string;
  /** Required for `openai-compat`; optional for `anthropic`. */
  baseUrl?: string;
  /** Name of the environment variable holding the key. Empty means "no key" (local server). */
  apiKeyEnv: string;
  contextWindow?: number;
  maxTokens?: number;
  maxTokensParam?: (typeof MAX_TOKENS_PARAMS)[number];
  effort?: (typeof EFFORTS)[number];
  autoCache?: boolean;
  eagerInputStreaming?: boolean;
  anthropicVersion?: string;
  /** Seconds to wait for the response headers of one attempt. Default 180 (applied by the adapters); 0 disables. */
  connectTimeoutS?: number;
  /** Longest gap in seconds between two chunks of the response. Default 300 (applied by the adapters); 0 disables. */
  idleTimeoutS?: number;
  /** Ordered fallbacks (`[[llm.fallback]]`): tried when the primary fails before answering. */
  fallbacks?: LlmFallbackConfig[];
}

export interface LlmFallbackConfig {
  provider: LlmProviderName;
  model: string;
  baseUrl?: string;
  /** Defaults to the primary's `api_key_env` when absent. */
  apiKeyEnv?: string;
  maxTokens?: number;
  maxTokensParam?: (typeof MAX_TOKENS_PARAMS)[number];
  effort?: (typeof EFFORTS)[number];
}

export interface ConfigRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** USD per million tokens. */
export interface PriceEntry {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export const MODES = ["minimal", "standard", "parallel"] as const;

/** A built-in mode, or the name of a `[modes.<name>]` table. */
export type SessionModeName = (typeof MODES)[number] | (string & {});

export const PERMISSION_MODES = ["strict", "ask", "auto-edit", "auto"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** How a role's (subagent, review, compaction) LLM client gets its fallback chain: the main chain, or none. */
export const FALLBACK_POLICIES = ["inherit", "none"] as const;

export type FallbackPolicy = (typeof FALLBACK_POLICIES)[number];

export const LOOP_GUARD_MODES = ["advisory", "strict"] as const;

export type LoopGuardMode = (typeof LOOP_GUARD_MODES)[number];

export const TOOL_CONCURRENCY_MODES = ["serial", "safe", "all"] as const;

export type ToolConcurrencyMode = (typeof TOOL_CONCURRENCY_MODES)[number];

export const REPETITION_GUARD_MODES = ["off", "abort"] as const;

export type RepetitionGuardMode = (typeof REPETITION_GUARD_MODES)[number];

export const STOP_GATE_VERIFY_MODES = ["off", "failed"] as const;

export type StopGateVerifyMode = (typeof STOP_GATE_VERIFY_MODES)[number];

export const REDACT_MODES = ["values", "values+patterns", "off"] as const;

export type RedactMode = (typeof REDACT_MODES)[number];

export const INJECTION_SCAN_MODES = ["off", "warn"] as const;

export type InjectionScanMode = (typeof INJECTION_SCAN_MODES)[number];

export const SEARCH_BACKENDS = ["builtin", "auto"] as const;

export type SearchBackend = (typeof SEARCH_BACKENDS)[number];

export const SANDBOX_MODES = ["off", "auto", "require"] as const;

export type SandboxMode = (typeof SANDBOX_MODES)[number];

export const WEB_SEARCH_PROVIDERS = ["off", "searxng", "brave"] as const;

export type WebSearchProvider = (typeof WEB_SEARCH_PROVIDERS)[number];

export const MCP_DEFERRED_MODES = ["off", "auto"] as const;

export type McpDeferredMode = (typeof MCP_DEFERRED_MODES)[number];

export const HOOK_EVENTS = ["pre_tool", "post_tool", "stop", "session_start"] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];

export const TOOL_GROUPS = ["read", "edit", "command", "mcp"] as const;

export type ToolGroup = (typeof TOOL_GROUPS)[number];

export interface CompactionConfig {
  enabled: boolean;
  thresholdFraction: number;
  keepRecent: number;
  /**
   * Token budget of the verbatim tail kept by compaction. Takes precedence over `keepRecent`
   * (a message count) when set. Absent = count-based, as before.
   */
  keepRecentTokens?: number;
  /** Model for the summarizer (a cheaper one); absent uses the main model. */
  model?: string;
  /** Fallback chain of the summarizer client. Absent = `inherit`. */
  fallback?: FallbackPolicy;
  /** Prune old tool output from the outgoing request (never from the history). Default true. */
  prune?: boolean;
  /** Structured LLM summarization when compaction triggers. Default true; false = deterministic only. */
  llmSummary?: boolean;
}

export interface ModeConfig {
  default: SessionModeName;
}

export interface CustomModeConfig {
  groups?: ToolGroup[];
  editGlobs?: string[];
  model?: string;
  prompt?: string;
  maxTurns?: number;
}

export interface ModelsConfig {
  fast?: string;
  strong?: string;
}

export interface UiConfig {
  /** Stream the model's thinking/reasoning to the terminal (and ACP thought chunks). */
  showThinking: boolean;
}

export interface SubagentConfig {
  enabled: boolean;
  /** Model override for sub-agents; absent uses the main model. */
  model?: string;
  /** Fallback chain of sub-agent clients. Absent = `inherit` (the main chain); `none` disables it. */
  fallback?: FallbackPolicy;
  maxTurns: number;
  /** Extra tool names denied to sub-agents (in addition to always-denied tools). */
  denyTools?: string[];
  /** Character cap on sub-agent results before spilling to session outputs (0 = unlimited). */
  maxResultChars?: number;
  /** Offer the `tasks` batch parameter (up to 8 children with `after` dependencies). Default false. */
  batch?: boolean;
  /** Persist child transcripts under `<sessionDir>/subagents/<id>.jsonl`. Default true. */
  persist?: boolean;
  /** Maximum times a persisted child transcript may be resumed. Default 3. */
  maxResumes?: number;
  /** Maximum concurrent children in batch/background pool. Default 3. */
  maxRunning?: number;
  /** Maximum queued children in batch/background pool. Default 8. */
  maxQueued?: number;
  /** Allow background child execution and status/steer/stop tool. Default false. */
  background?: boolean;
  /** Maximum automatic wake turns per prompt from background children. Default 5. */
  maxWakes?: number;
  /** Idle stall threshold in seconds. Default 450. */
  stallIdleS?: number;
  /** Tool-running stall threshold in seconds. Default 1200. */
  stallToolS?: number;
  /** Hard wall-clock timeout per child in seconds (0 = disabled). Default 0. */
  timeoutS?: number;
  /** Offer `isolation: "worktree"` (writer children in a git worktree; F2-18, deferred). Default false. */
  worktree?: boolean;
  /** Register the `/btw` side question (F2-18, deferred, K15). Default false. */
  btw?: boolean;
}

export interface TelegramConfig {
  /** Name of the env var holding the bot token. */
  tokenEnv?: string;
  /** Chat ids allowed to talk to the bot; empty denies everyone. */
  allowedChatIds: number[];
  /**
   * User ids allowed to talk in GROUP chats. A whitelisted group otherwise trusts every member,
   * so groups require the sender to be listed here (private chats are their own user already).
   */
  allowedUserIds?: number[];
  /** Working directory of Telegram sessions. */
  cwd?: string;
  /** Enable pairing codes for unknown private chats. Default false. */
  pairing?: boolean;
  /** Accept incoming photos/documents. Default false. */
  acceptMedia?: boolean;
  /** Maximum downloaded file size in MiB (capped at 20). Default 20. */
  maxFileMb?: number;
}

export interface StopGateConfig {
  todos: boolean;
  verify: StopGateVerifyMode;
  maxNudges: number;
}

export interface SecurityConfig {
  redact: RedactMode;
  injectionScan: InjectionScanMode;
}

export interface DebugConfig {
  trace: boolean;
}

export interface SearchConfig {
  backend: SearchBackend;
}

/** When the session log is flushed to disk: at turn boundaries (default), after every entry, or only on close. */
export const LOG_DURABILITY_MODES = ["turn", "entry", "close"] as const;

export interface SessionsConfig {
  retentionDays: number;
  maxSpillMb: number;
  /** Offer the model the read-only `history` search over this project's sessions. Default false. */
  historyTool?: boolean;
  durability?: (typeof LOG_DURABILITY_MODES)[number];
}

export interface CheckpointsConfig {
  surfaces: string[];
  maxUntrackedMb: number;
}

export interface SandboxConfig {
  mode: SandboxMode;
  network: boolean;
  extraWritable: string[];
}

export interface WebConfig {
  enabled: boolean;
  maxChars: number;
  search: WebSearchProvider;
  searchUrl?: string;
  apiKeyEnv?: string;
}

export interface EditConfig {
  anchors: boolean;
  patchModels: string[];
}

export interface UserHookConfig {
  event: HookEventName;
  match?: string;
  command: string[];
  timeoutS: number;
  failClosed: boolean;
  rewake: boolean;
}

export interface ScheduleJobConfig {
  id: string;
  when: string;
  prompt: string;
  /** Local hours the job may run in; absent uses `[schedule] active_hours`. */
  activeHours?: ActiveHours;
}

export interface ScheduleConfig {
  enabled: boolean;
  maxRunsPerDay: number;
  /** How often `<home>/HEARTBEAT.md` runs (`30m`, `2h`; `off` never). */
  heartbeatEvery: string;
  /** Local hours the heartbeat and jobs may run in; absent: any time. */
  activeHours?: ActiveHours;
  jobs: ScheduleJobConfig[];
}

export interface Config {
  llm: LlmConfig;
  limits: {
    maxTurns: number;
    maxCostUsd?: number;
    maxCostUsdPerDay?: number;
    maxCostUsdPerMonth?: number;
    parallelTools?: boolean;
    toolConcurrency?: ToolConcurrencyMode;
    maxParallel?: number;
    lengthContinuations?: number;
    repetitionGuard?: RepetitionGuardMode;
    maxWallS?: number;
    maxTotalTokens?: number;
    wrapUpAt?: number;
    loopGuard?: LoopGuardMode;
  };
  bash: {
    shell?: string;
    timeoutS: number;
    maxTimeoutS: number;
    envPassthrough: string[];
    condense: boolean;
    background?: boolean;
    promoteOnTimeout?: boolean;
    maxJobs?: number;
    ringKb?: number;
  };
  instructions: InstructionsConfig;
  memory: {
    provider: string;
    /** Every `[memory.<name>]` table, opaque to this module; the CLI hands the active one to its provider. */
    settings: Record<string, Record<string, unknown>>;
  };
  permissions: {
    rules: ConfigRule[];
    defaultMode?: PermissionMode;
    diffPreview?: boolean;
    diffPreviewLines?: number;
  };
  pricing: Record<string, PriceEntry>;
  skills: SkillsConfig;
  review: ReviewConfig;
  /** Absent unless a `[compaction]` table is present; runtime defaults apply. */
  compaction?: CompactionConfig;
  /** Absent unless a `[mode]` table is present; the runtime default is `standard`. */
  mode?: ModeConfig;
  /** Absent unless a `[modes]` table is present. */
  modes?: Record<string, CustomModeConfig>;
  /** Absent unless a `[models]` table is present. */
  models?: ModelsConfig;
  /** Absent unless a `[ui]` table is present; thinking stays hidden by default. */
  ui?: UiConfig;
  /** Absent unless a `[subagent]` table is present; runtime defaults apply. */
  subagent?: SubagentConfig;
  /** Absent unless a `[telegram]` table is present (used by `karsa telegram`). */
  telegram?: TelegramConfig;
  /** Absent unless a `[verify]` table with a command or rules is present. */
  verify?: VerifyConfig;
  /** Absent unless an `[mcp]` table is present. */
  mcp?: McpConfig;
  /** Absent unless a `[notify]` table is present; {@link DEFAULT_NOTIFY} applies then. */
  notify?: NotifyConfig;
  stopGate?: StopGateConfig;
  security?: SecurityConfig;
  debug?: DebugConfig;
  search?: SearchConfig;
  sessions?: SessionsConfig;
  checkpoints?: CheckpointsConfig;
  sandbox?: SandboxConfig;
  web?: WebConfig;
  edit?: EditConfig;
  hooks?: UserHookConfig[];
  schedule?: ScheduleConfig;
  /** Absent unless an `[engine]` table is present; Karsa's own engine then. */
  engine?: EngineConfig;
}

/** Who does a session's work: Karsa's own agent, or an external engine (off by default). */
export const ENGINE_KINDS = ["karsa", "claude-cli", "acp"] as const;

export type EngineKind = (typeof ENGINE_KINDS)[number];

export interface ClaudeCliConfig {
  /** The `claude` program. It gets no extra arguments from the config, so Claude Code runs unmodified. */
  command: string;
  /** `--model`; absent leaves Claude's own choice. */
  model?: string;
  /** Hand ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN to `claude` instead of its subscription login. */
  useApiKey: boolean;
  envPassthrough: string[];
}

export interface AcpEngineConfig {
  /** The label of the engine shown to the user. */
  name: string;
  /** The program that speaks ACP on stdin/stdout, and its arguments. */
  command: string;
  args: string[];
  /** Hand ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN to the agent instead of its own login. */
  useApiKey: boolean;
  envPassthrough: string[];
}

export interface EngineConfig {
  kind: EngineKind;
  claudeCli: ClaudeCliConfig;
  acp: AcpEngineConfig;
}

export const DEFAULT_CLAUDE_CLI: ClaudeCliConfig = { command: "claude", useApiKey: false, envPassthrough: [] };

/** The Claude adapter, pinned to the version Karsa was written against; `npx` fetches it on first use. */
export const DEFAULT_ACP_ENGINE: AcpEngineConfig = {
  name: "Claude (ACP)",
  command: "npx",
  args: ["-y", "@agentclientprotocol/claude-agent-acp@0.119.2"],
  useApiKey: false,
  envPassthrough: [],
};

export const DEFAULT_ENGINE: EngineConfig = { kind: "karsa", claudeCli: DEFAULT_CLAUDE_CLI, acp: DEFAULT_ACP_ENGINE };

export interface InstructionsConfig {
  /** File names of project instructions, in order of preference. */
  files: string[];
  maxChars: number;
  /** Load user-global `<home>/AGENTS.md` before project instructions. Default true. */
  user?: boolean;
  /** Load nested subfolder `AGENTS.md` lazily when files beneath them are touched. Default false. */
  nested?: boolean;
}

export interface NotifyConfig {
  /** Ring the terminal bell when a long prompt ends. */
  bell: boolean;
  /** Shell command to run instead of or besides the bell. */
  command?: string;
  /** Only prompts that took at least this long notify. */
  minSeconds: number;
}

export const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;

export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Where a stdio server starts: the project folder, or the empty folder `<home>/mcp-cwd`. */
export const MCP_CWDS = ["project", "home"] as const;

export type McpCwd = (typeof MCP_CWDS)[number];

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  transport?: McpTransport;
  enabled?: boolean;
  timeoutS?: number;
  /** Default: the project in a trusted folder, else `<home>/mcp-cwd`. */
  cwd?: McpCwd;
  /** One connection for all sessions of `karsa serve` that would start it the same way. Default: one per session. */
  shared?: boolean;
  /** HTTP headers of a `url` server. A value `env:NAME` is read from the environment variable NAME. */
  headers?: Record<string, string>;
}

export interface McpConfig {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
  deferred?: McpDeferredMode;
  deferredThreshold?: number;
}

export interface VerifyRuleConfig {
  glob: string;
  command: string[];
  kind: "check" | "format";
  timeoutS?: number;
}

export interface VerifyConfig {
  /** Shell command run after each successful write/edit; its output is appended to the tool result. */
  command?: string;
  /** Seconds before the verify command is killed. Default 120. */
  timeoutS?: number;
  /** Optional per-glob check/format rules (run without a shell). */
  rules?: VerifyRuleConfig[];
}

export interface SkillsConfig {
  /** Index in the first message, `skill_view` and `skill_manage`. Default true. */
  enabled: boolean;
}

/** Background review ("self-improvement"). An interval of 0 turns that kind off. */
export interface ReviewConfig {
  enabled: boolean;
  /** Review memory after this many user prompts that ended normally. */
  memoryInterval: number;
  /** Review skills after this many tool-calling model calls in prompts that ended normally. */
  skillInterval: number;
  /** Model calls one review may make. */
  maxIterations: number;
  /** One last review when `chat` exits. */
  onExit: boolean;
  /** Seconds `chat` waits for that review (and for one already running) before giving up. */
  exitTimeoutS: number;
  /** Fallback chain of the review client when it uses the main provider. Absent = `inherit`; `none` disables it. */
  fallback?: FallbackPolicy;
  /** Model override for review agents; absent uses the main model. */
  model?: string;
  provider?: LlmProviderName;
  baseUrl?: string;
  /** Name of the env var holding the review provider's API key. */
  apiKeyEnv?: string;
  contextWindow?: number;
  /** Skill reviews between curator (consolidation) runs; absent uses the runtime default. */
  curatorInterval?: number;
  /** Skills written by a review are used without the user accepting them first. Default false. */
  autoAcceptSkills: boolean;
  /** Run a memory flush review before compaction. Default false. */
  memoryFlush?: boolean;
}

export const DEFAULT_SKILLS: SkillsConfig = { enabled: true };

export const DEFAULT_COMPACTION: CompactionConfig = { enabled: true, thresholdFraction: 0.85, keepRecent: 20, llmSummary: true };

export const DEFAULT_MODE: ModeConfig = { default: "standard" };

export const DEFAULT_UI: UiConfig = { showThinking: false };

export const DEFAULT_SUBAGENT: SubagentConfig = { enabled: true, maxTurns: 10 };

/** Skill reviews between curator runs when `[review] curator_interval` is absent. */
export const DEFAULT_CURATOR_INTERVAL = 5;

export const DEFAULT_REVIEW: ReviewConfig = {
  enabled: true,
  memoryInterval: 10,
  skillInterval: 10,
  maxIterations: 8,
  onExit: true,
  exitTimeoutS: 60,
  autoAcceptSkills: false,
};

export const DEFAULT_INSTRUCTIONS: InstructionsConfig = { files: ["AGENTS.md", "CLAUDE.md"], maxChars: 40_000 };

export const DEFAULT_NOTIFY: NotifyConfig = { bell: false, minSeconds: 20 };

export const DEFAULT_STOP_GATE: StopGateConfig = { todos: false, verify: "off", maxNudges: 2 };

export const DEFAULT_SECURITY: SecurityConfig = { redact: "values", injectionScan: "off" };

export const DEFAULT_DEBUG: DebugConfig = { trace: false };

export const DEFAULT_SEARCH: SearchConfig = { backend: "builtin" };

export const DEFAULT_SESSIONS: SessionsConfig = { retentionDays: 0, maxSpillMb: 256 };

export const DEFAULT_CHECKPOINTS: CheckpointsConfig = { surfaces: ["chat"], maxUntrackedMb: 2 };

export const DEFAULT_SANDBOX: SandboxConfig = { mode: "off", network: false, extraWritable: [] };

export const DEFAULT_WEB: WebConfig = { enabled: false, maxChars: 20_000, search: "off" };

export const DEFAULT_EDIT: EditConfig = { anchors: false, patchModels: [] };

export const DEFAULT_SCHEDULE: ScheduleConfig = { enabled: false, maxRunsPerDay: 24, heartbeatEvery: "30m", jobs: [] };

export type SettingType = "string" | "boolean" | "number" | "strings" | "table" | "cwd";

export interface ParseOptions {
  /** Provider used when `[memory] provider` is absent. config knows no providers itself. */
  defaultMemoryProvider: string;
  /**
   * The keys of each `[memory.<name>]` table and their types. A listed provider's table is checked
   * and unknown keys are rejected; a table of an unlisted provider is passed through as it is.
   */
  memoryKeys?: Readonly<Record<string, Readonly<Record<string, SettingType>>>>;
}

export const DEFAULT_MAX_TURNS = 50;

export const DEFAULT_TIMEOUT_S = 120;

export const DEFAULT_MAX_TIMEOUT_S = 600;
