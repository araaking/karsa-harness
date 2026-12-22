// The shape of `config.toml`, its allowed values and its defaults.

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

export type SessionModeName = (typeof MODES)[number];

export const PERMISSION_MODES = ["strict", "ask", "auto-edit", "auto"] as const;

export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** How a role's (subagent, review, compaction) LLM client gets its fallback chain: the main chain, or none. */
export const FALLBACK_POLICIES = ["inherit", "none"] as const;

export type FallbackPolicy = (typeof FALLBACK_POLICIES)[number];

export const LOOP_GUARD_MODES = ["advisory", "strict"] as const;

export type LoopGuardMode = (typeof LOOP_GUARD_MODES)[number];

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
}

export interface Config {
  llm: LlmConfig;
  limits: {
    maxTurns: number;
    maxCostUsd?: number;
    maxCostUsdPerDay?: number;
    maxCostUsdPerMonth?: number;
    parallelTools?: boolean;
    loopGuard?: LoopGuardMode;
  };
  bash: { shell?: string; timeoutS: number; maxTimeoutS: number; envPassthrough: string[]; condense: boolean };
  instructions: InstructionsConfig;
  memory: {
    provider: string;
    /** Every `[memory.<name>]` table, opaque to this module; the CLI hands the active one to its provider. */
    settings: Record<string, Record<string, unknown>>;
  };
  permissions: { rules: ConfigRule[]; defaultMode?: PermissionMode };
  pricing: Record<string, PriceEntry>;
  skills: SkillsConfig;
  review: ReviewConfig;
  /** Absent unless a `[compaction]` table is present; runtime defaults apply. */
  compaction?: CompactionConfig;
  /** Absent unless a `[mode]` table is present; the runtime default is `standard`. */
  mode?: ModeConfig;
  /** Absent unless a `[ui]` table is present; thinking stays hidden by default. */
  ui?: UiConfig;
  /** Absent unless a `[subagent]` table is present; runtime defaults apply. */
  subagent?: SubagentConfig;
  /** Absent unless a `[telegram]` table is present (used by `karsa telegram`). */
  telegram?: TelegramConfig;
  /** Absent unless a `[verify]` table with a command is present: post-edit verify reflect-loop. */
  verify?: VerifyConfig;
  /** Absent unless an `[mcp]` table is present. */
  mcp?: McpConfig;
  /** Absent unless a `[notify]` table is present; {@link DEFAULT_NOTIFY} applies then. */
  notify?: NotifyConfig;
}

export interface InstructionsConfig {
  /** File names of project instructions, in order of preference. */
  files: string[];
  maxChars: number;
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
  /** HTTP headers of a `url` server. A value `env:NAME` is read from the environment variable NAME. */
  headers?: Record<string, string>;
}

export interface McpConfig {
  enabled: boolean;
  servers: Record<string, McpServerConfig>;
}

export interface VerifyConfig {
  /** Shell command run after each successful write/edit; its output is appended to the tool result. */
  command?: string;
  /** Seconds before the verify command is killed. Default 120. */
  timeoutS?: number;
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
