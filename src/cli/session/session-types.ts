// Types of a wired session (see session.ts `openSession`).

import type { Config, EngineKind, PermissionMode, SessionModeName } from "../../config";
import type { Agent, AgentLike, AskPermission, AskUser, FileStateStore, GateDecision, Tool, ToolCallInfo } from "../../core";
import type { costOf } from "../../llm";
import type { McpPromptRef, McpServerPool, McpTools } from "../../mcp";
import type { MemorySession } from "../../memory";
import type { Skills } from "../../skills";
import type { CliDeps } from "../deps";
import type { ReviewKit } from "./review";
import type { ProviderSwitch } from "./session-providers";
import type { RedoneRewind, RewindRecord, UndoOptions, UndoResult } from "./session-checkpoints";
import type { PlanUpdate } from "./session-subagent";
import type { SpendSurface } from "../store/spend";
import type { FolderTrust } from "./session-toolset";
import type { StoredSession } from "../store/session-store";

export interface LoadedConfig {
  config: Config;
  home: string;
  path: string;
}

export interface SessionOptions {
  mode: "interactive" | "unattended";
  deps: CliDeps;
  /** Which front-end this is, for the spend ledger. Default: `run` when unattended, else `chat`. */
  surface?: SpendSurface;
  loaded: LoadedConfig;
  /** Values of `--allow`. */
  allow: string[];
  allowAll: boolean;
  /** Initial permission posture (`strict`, `ask`, `auto-edit`, `auto`). */
  permissionMode?: PermissionMode;
  /** Permission questions show the whole change (20,000 lines) and not the configured preview. */
  fullDiffPreview?: boolean;
  /** The conversation already wrote into `.git`: no git command is allowed without asking. */
  repoConfigTouched?: boolean;
  /** `--model`. */
  model?: string;
  /** Required for `interactive`. */
  ask?: AskPermission;
  /** Structured question callback for the `ask_user` tool (omit for unattended runs). */
  askUser?: AskUser;
  onWarning: (message: string) => void;
  /** Continue this stored session (same folder, same id, same log) instead of starting a new one. */
  resume?: StoredSession;
  /** Working directory of the session. Default: `deps.cwd` (ACP sessions bring their own). */
  cwd?: string;
  /**
   * Tools added to the main agent only (for example from MCP servers the ACP client handed us).
   * They get no default permission: they ask like any unknown tool. A background review never gets them.
   */
  extraTools?: Tool[];
  /**
   * Connects further MCP servers (the ones an ACP client handed us) next to the configured ones.
   * Their tools are added like `extraTools`; the session stops them.
   */
  connectExtraMcp?: (ctx: { outputsDir: string; takenNames: Iterable<string> }) => Promise<McpTools>;
  /** Called after the permission gate decided a call, before the call runs. A throw is reported as a warning. */
  gateObserver?: (call: ToolCallInfo, decision: GateDecision) => void | Promise<void>;
  /**
   * Session mode for this session: `minimal` offers only read-only tools, `standard` is the
   * usual tool set, `parallel` is standard with every approved call of a reply run at once.
   * Default: `[mode] default` from the config, else `standard`.
   */
  sessionMode?: SessionModeName;
  /** `--max-turns` of a run: wins over a mode's `max_turns` and `[limits] max_turns`. */
  maxTurns?: number;
  /** Extra folders a `read` may use without asking (ACP `additionalDirectories`). */
  additionalCwds?: string[];
  /** Replaces the static system prompt (ACP unstable `systemPrompt`); memory guidance is appended. */
  systemPrompt?: string;
  /** Live plan updates for the client (ACP `plan_update`), currently from the subagent runner. */
  onPlan?: PlanUpdate;
  /**
   * Tools replacing the built-in ones of the same name (ACP client-fs / client-terminal delegation).
   * Called once per agent (the main one, each sub-agent, the reviewer) with that agent's own record of
   * what it has read, which delegated read/write tools must record into.
   */
  toolOverrides?: (fileState: FileStateStore) => Tool[];
  /** Take shadow-git workspace checkpoints at each prompt start (true for interactive `chat`). */
  checkpoints?: boolean;
  /** Optional per-run wall-clock limit in seconds (`karsa run --max-time`). */
  maxWallS?: number;
  /** True when the ACP client overrides read/write tools (disables local `[verify]` shell checks). */
  clientDelegatedFs?: boolean;
  /** `--engine`. A resumed session keeps the engine its log names; another one is refused. */
  engine?: EngineKind;
  /** Why this front end is shared with other people; an external engine then needs an API key. */
  shared?: string;
  /** MCP servers this process keeps for all its sessions (`shared = true`). Whoever made it closes it. */
  mcpPool?: McpServerPool;
}

/** Who does the session's work. */
export interface SessionEngine {
  kind: EngineKind;
  /** "Karsa", "Claude (via Claude CLI)", "Claude (ACP)". */
  label: string;
  /** The external engine's id of the conversation. */
  readonly externalId?: string;
}

export interface Session {
  agent: AgentLike;
  /** Karsa's own agent; `undefined` when an external engine does the work. */
  native?: Agent | undefined;
  engine: SessionEngine;
  sessionId: string;
  dir: string;
  /** Whether the session's folder is trusted, decided once when the session opened. */
  trust: FolderTrust;
  model: string;
  /** The session mode currently in effect (see `setMode`). */
  readonly mode: SessionModeName;
  /** Switches the session mode live: filters the agent's tools and its parallel setting. */
  setMode(mode: SessionModeName): void;
  /** Optional MCP prompt references (`/<server>:<prompt>`, F2-17). */
  mcpPrompts?: McpPromptRef[];
  /** When true, the permission gate refuses all mutating tool calls. */
  readonly planMode: boolean;
  setPlanMode(on: boolean): void;
  /** Active permission posture (`strict`, `ask`, `auto-edit`, `auto`). */
  readonly permissionMode: PermissionMode;
  setPermissionMode(mode: PermissionMode): void;
  /** A gate of this session saw `.git` written; an external engine has no such gate. */
  readonly repoConfigTouched?: boolean;
  config: Config;
  contextWindow: number | undefined;
  /** Effective context window for `modelId` (explicit config for primary model -> models.dev -> built-in). */
  windowOf: (modelId: string) => number | undefined;
  /** True when the config or the model catalog knows `modelId`. */
  knowsModel: (modelId: string) => boolean;
  /**
   * Switches the model, with that model's context window, max_tokens and effort; `providerId` also
   * moves to that configured provider. Without it, a model only one provider names goes there.
   * Throws why it cannot.
   */
  setModel: (modelId: string, providerId?: string) => void;
  /** The configured providers and the one in use; none with an external engine. */
  providers?: ProviderSwitch | undefined;
  /** The model the user last picked, here or before the session was resumed. */
  modelChoice?: (() => { model: string; provider?: { id: string; name: string } } | undefined) | undefined;
  /** For an external engine whose model Karsa switches (ACP); else `/model` is the engine's own command. */
  setEngineModel?: ((model: string) => Promise<void>) | undefined;
  memory: MemorySession;
  tools: Tool[];
  /** Skills, or `undefined` when `[skills] enabled = false`. */
  skills: Skills | undefined;
  /** What a background reviewer builds its agents from; none with an external engine. */
  reviewKit?: ReviewKit | undefined;
  /** Messages restored from a stored session (0 for a new one). */
  resumedMessages: number;
  /** Cost of one model call with the config's price overrides; `undefined` means unknown. */
  costOf: (usage: Parameters<typeof costOf>[1], model?: string) => number | undefined;
  /** Why a spend cap (`[limits] max_cost_usd_per_day` / `_per_month`) allows no more model calls now, if it does. */
  overSpendCap: () => Promise<string | undefined>;
  /** Puts a model call made outside the agent (`/handoff`) into the spend ledger. */
  recordSpend: (model: string, usage: Parameters<typeof costOf>[1], cost: number | undefined) => Promise<void>;
  /** One-line summary of a tool call, from the tool's own `describe`. */
  describe: (toolName: string, args: unknown) => string | undefined;
  /** Writes to the ledger what was spent outside a prompt (`/btw`). */
  flushSpend: () => Promise<void>;
  /** Stops the memory and MCP sessions, then closes the session log. Safe to call more than once; never throws. */
  stop: () => Promise<void>;
  /** Called after `/rewind` or its redo: instructions injected once into dropped messages are injected again. */
  historyRewritten: () => void;
  /** True when the session takes workspace checkpoints (`/undo`, `/diff`, `/rewind`). */
  readonly checkpointing: boolean;
  /** Workspace checkpoints taken at each prompt start (shadow git), newest first. */
  listCheckpoints: () => Promise<{ ref: string; label: string; time?: number }[]>;
  /** Restores the workspace to before the last prompt; throws with a clear message when impossible. */
  undo: (opts?: UndoOptions) => Promise<UndoResult>;
  /** Remembers the last `/rewind` until the next prompt. */
  noteRewind: (record: RewindRecord) => void;
  /** Takes the last rewind's files back, once. `undefined`: nothing to redo. */
  redoRewind: () => Promise<RedoneRewind | undefined>;
}
