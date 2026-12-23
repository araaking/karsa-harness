// What the server needs from the wiring layer (cli): the sessions it drives and the client features
// it hands to them.

import type { AgentListener, AskPermission, AskUser, Content, ConversationItem, GateDecision, PromptResult, Tool, ToolCallInfo, Usage } from "../core";
import type { Connection } from "./jsonrpc";
import type { McpServerSpec } from "./params";

/** Session mode ids, in display order (mirrors the wiring layer's mode names). */
export const MODE_IDS = ["minimal", "standard", "parallel"] as const;

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PAGE_SIZE = 50;

/** The part of `Agent` the server drives. */
export interface SessionAgent {
  prompt(text: string): Promise<PromptResult>;
  /** Rich prompt (text + images); falls back to `prompt(text)` when absent. */
  promptContent?(parts: Content[]): Promise<PromptResult>;
  abort(): void;
  subscribe(listener: AgentListener): () => void;
  readonly cost: number | undefined;
  readonly lastCallUsage: Usage | undefined;
}

export interface PlanEntryUpdate {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

/** The client's file system, when it advertised it in `initialize` (`fs/readTextFile` etc.). */
export interface ClientFs {
  /** The client advertised `readTextFile`. */
  canRead: boolean;
  /** The client advertised `writeTextFile`. */
  canWrite: boolean;
  readTextFile(path: string, signal?: AbortSignal): Promise<string>;
  writeTextFile(path: string, content: string, signal?: AbortSignal): Promise<void>;
}

export interface TerminalExitStatus {
  exitCode?: number | null;
  signal?: string | null;
}

/** The client's terminal, when it advertised it in `initialize` (`terminal: true`). */
export interface ClientTerminal {
  create(command: string, args: string[], cwd: string, signal?: AbortSignal): Promise<string>;
  output(terminalId: string, signal?: AbortSignal): Promise<{ output: string; exitStatus?: TerminalExitStatus | null; truncated?: boolean }>;
  waitForExit(terminalId: string, signal?: AbortSignal): Promise<TerminalExitStatus | null>;
  kill(terminalId: string, signal?: AbortSignal): Promise<void>;
  release(terminalId: string, signal?: AbortSignal): Promise<void>;
}

export interface AcpModel {
  modelId: string;
  name?: string;
}

/** A `SessionConfigOption` of ACP v1; only the `select` kind is used. `category` is a UX hint. */
export interface ConfigOptionDef {
  id: string;
  name: string;
  type: "select";
  category?: "mode" | "model" | "thought_level";
  currentValue: string;
  options: { value: string; name: string }[];
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string };
}

/** One open Karsa session, as the server sees it. */
export interface HostSession {
  id: string;
  agent: SessionAgent;
  tools: readonly Tool[];
  contextWindow: number | undefined;
  /** Forward thinking deltas as `agent_thought_chunk` updates. */
  showThinking?: boolean;
  /** Current session mode id (`minimal` | `standard` | `parallel`, or a custom one). */
  mode?: string;
  /** The mode ids `session/set_mode` accepts, when there are more than the built-in ones. */
  modeIds?: readonly string[];
  /** Current model id. */
  model?: string;
  /** Existing session title, if any. */
  title?: string;
  /** Models `session/set_model` may pick from. */
  availableModels?: readonly AcpModel[];
  /** Slash commands advertised via `available_commands_update`. */
  availableCommands?: readonly AvailableCommand[];
  setMode?(mode: string): void | Promise<void>;
  setModel?(modelId: string): void | Promise<void>;
  setShowThinking?(on: boolean): void | Promise<void>;
  setTitle?(title: string): void | Promise<void>;
  /** Runs the slash command a typed line names; `unknown` when it names none. */
  dispatchLine?(
    text: string,
  ): Promise<{ kind: "prompt"; text: string } | { kind: "output" | "exit"; output: string } | { kind: "unknown" }>;
  /** Deletes this session's stored log (called after the session was closed). */
  deleteStored?(): Promise<void>;
  /**
   * Ends the session: runs the post-session review (bounded), stops the session's MCP servers and
   * memory. Resolves when all of that is done; never throws.
   */
  close(): Promise<void>;
}

/** What the host needs to build a session whose permission questions go to the ACP client. */
export interface OpenParams {
  cwd: string;
  mcpServers: McpServerSpec[];
  /** The gate's way of asking (`session/request_permission`). */
  ask: AskPermission;
  /** Structured question callback (`elicitation/create` when supported, else `request_permission`). */
  askUser?: AskUser;
  /** Called after the gate decided a call (before it runs); lets the server report `in_progress`. */
  onGateDecision(call: ToolCallInfo, decision: GateDecision): Promise<void>;
  /** The client's fs, when advertised; the host delegates read/write tools to it. */
  clientFs?: ClientFs | null;
  /** The client's terminal, when advertised; the host delegates the bash tool to it. */
  clientTerminal?: ClientTerminal | null;
  /** Extra folders the session may read in (`additionalDirectories`). */
  additionalDirectories?: string[];
  /** Client-supplied system prompt (unstable ACP field); replaces the static one. */
  systemPrompt?: string;
  /**
   * A warning of this session. Sent as a `notice` update when the client advertised
   * `session.notices` (else dropped here: the wiring layer also writes it to stderr).
   */
  onWarning?(message: string): void;
  /** Plan updates to forward as `plan` / `plan_update` notifications. */
  onPlan?(entries: PlanEntryUpdate[], planId?: string): void | Promise<void>;
}

export interface SessionSummary {
  sessionId: string;
  cwd: string;
  title?: string;
  /** ISO 8601. */
  updatedAt?: string;
}

export interface SessionHost {
  /** Opens a new session. */
  create(params: OpenParams): Promise<HostSession>;
  /** Opens a stored session and continues it in the same log. Throws `sessionNotFound` for an unknown id. */
  open(sessionId: string, params: OpenParams): Promise<{ session: HostSession; conversation: ConversationItem[] }>;
  /** The conversation of a stored session, read from disk (for a session that is already open). */
  readConversation(sessionId: string, cwd: string): Promise<ConversationItem[]>;
  /** Newest first. `hasMore` says whether a further page exists. */
  list(params: { cwd?: string; offset: number; limit: number }): Promise<{ sessions: SessionSummary[]; hasMore: boolean }>;
  /** Deletes a stored session's log by id (for `session/delete` of a session that is not open). */
  delete?(sessionId: string): Promise<void>;
}

export interface AcpServerOptions {
  lines: AsyncIterable<string>;
  write(line: string): void | Promise<void>;
  host: SessionHost;
  agentInfo: { name: string; title: string; version: string };
  pageSize?: number;
  /** Removes secrets from an error text before it goes to the client. */
  redact?(text: string): string;
  onDiagnostic?(message: string): void;
  /** Largest accepted prompt image in bytes (the wiring layer knows the provider). Default: the strictest limit. */
  maxImageBytes?: number;
}

export interface AcpServer {
  /** Serves until the input ends, then cleans up (cancels prompts, closes every session in parallel). */
  run(): Promise<void>;
  readonly connection: Connection;
  /** What the client said it supports in `initialize` (`undefined` before that). */
  readonly clientCapabilities: Record<string, unknown> | undefined;
}

// ---- The client side: Karsa drives an external ACP agent (client.ts) ----

/** What the agent said it can do in `initialize`. An absent capability is `false`. */
export interface AcpAgentCapabilities {
  loadSession: boolean;
  resumeSession: boolean;
  closeSession: boolean;
  authStatus: boolean;
  mcpHttp: boolean;
  mcpSse: boolean;
  promptImage: boolean;
}

export interface AcpAgentInfo {
  protocolVersion: number;
  name?: string;
  title?: string;
  version?: string;
  capabilities: AcpAgentCapabilities;
  authMethods: { id: string; name: string }[];
}

/** The answer of `auth/status`. A state Karsa does not know is `unknown`. */
export interface AcpAuthStatus {
  state: "authenticated" | "unauthenticated" | "not_required" | "unknown";
  accounts: { label: string; active?: boolean }[];
}

/** A `select` config option of an external agent (the only kind it may send to Karsa). */
export interface AcpConfigOption {
  id: string;
  name: string;
  /** `model`, `mode`, `thought_level`, … A UX hint only. */
  category?: string;
  currentValue: string;
  /** Grouped options are listed flat. */
  options: { value: string; name: string }[];
}

/** The last `usage_update`: tokens in context, the window's size and the session's cumulative cost. */
export interface AcpContextUsage {
  used: number;
  size: number;
  cost?: { amount: number; currency: string };
}

export interface AcpDiff {
  path: string;
  oldText?: string;
  newText: string;
}

/** What is known about one tool call of an external agent. Its text is untrusted. */
export interface AcpToolCall {
  toolCallId: string;
  /** The agent's tool name, else the ACP kind. */
  name: string;
  kind: string;
  title: string;
  rawInput?: unknown;
  locations?: { path: string }[];
  diffs?: AcpDiff[];
}

/** A permission answer, in the shape of the session log's `permission/decision` entry. */
export interface AcpPermissionDecision {
  toolCallId: string;
  name: string;
  decision: "allow" | "deny";
  /** `rule`: the emergency stop; `user`: the answer of the injected ask. */
  source: "rule" | "user";
  reason?: string;
}
