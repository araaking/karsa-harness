import type { Content, JsonSchema } from "../llm/types";
import type { CompactionSettings } from "./compaction";
import type { PruneSettings } from "./prune";

export type { JsonSchema };

/**
 * Agent-level outcome of one `prompt()` call. Not to be confused with `LlmStopReason`
 * (llm/types), which says why the model stopped a single response.
 */
export type StopReason =
  | "end_turn"
  | "max_tokens"
  | "max_turn_requests"
  | "refusal"
  | "cancelled"
  | "error";

/** Pure data describing what a tool call would do; used by permission gates. */
export interface ToolDescription {
  action: string;
  resource: string;
  summary: string;
  /** The complete text of what will run or change, when `summary` does not show all of it. */
  detail?: string;
  /** Removes something (a patch that deletes a file): only an explicit answer or rule for it allows it. */
  destructive?: boolean;
  /**
   * Set by a wrapper tool (`mcp_call`): the tool this call really runs. Permissions judge the call as
   * that tool: its name, its arguments and its flags.
   */
  delegate?: { name: string; args: unknown; irreversible?: boolean; readOnly?: boolean };
}

/** Diff/summary preview computed without touching disk, attached to permission prompts (F1-01). */
export interface ToolPreview {
  diff: string;
  files: string[];
  truncated: boolean;
}

/** `content` is visible to the model; `details` is for UIs and logs only. */
export interface ToolResult {
  content: Content[];
  details?: unknown;
  isError?: boolean;
}

export interface Tool {
  name: string;
  description: string;
  /** TypeBox schema, or JSON Schema from an MCP server. Core never validates against it. */
  parameters: JsonSchema;
  describe?(params: unknown): ToolDescription;
  /** Optional multi-target resources (e.g. `apply_patch`), each evaluated by permission policy. */
  resources?(params: unknown): ToolDescription[];
  /**
   * Optional side-effect-free preview shown when the gate must ask the user. `redact` masks the session's
   * secrets; apply it to the file text before any line is cut.
   */
  preview?(params: unknown, signal?: AbortSignal, redact?: (text: string) => string): Promise<ToolPreview | undefined>;
  /** Concurrency hint for barrier scheduling (`safe` mode). Default: `"shared"` iff `readOnly`. */
  concurrency?(params: unknown): "shared" | "exclusive";
  /** Cannot be undone; permission policy treats it more strictly. */
  irreversible?: boolean;
  /** The call spends its time waiting for the user (`ask_user`): it does not count against `maxWallS`. */
  waitsForUser?: boolean;
  /** Changes nothing (it only reads); used to tell what a background review actually saved. */
  readOnly?: boolean;
  execute(
    toolCallId: string,
    params: unknown,
    signal?: AbortSignal,
    onUpdate?: (partial: unknown) => void,
  ): Promise<ToolResult>;
}

export interface AgentLimits {
  /** Maximum model calls per `prompt()`. Default 50. */
  maxTurns?: number;
  /** Stop once the known cumulative cost reaches this. Not enforced while cost is unknown. */
  maxCostUsd?: number;
  /** Model context window in tokens; enables the context guard and compaction. */
  contextWindow?: number;
  /**
   * Context compaction: at the threshold fraction of the window the older history is replaced
   * by a summary instead of stopping. Partial settings merge over the defaults (enabled, 85%,
   * keep 20). Set `enabled: false` for the old stop-at-the-limit behaviour.
   */
  compaction?: Partial<CompactionSettings>;
  /** Run one turn's tool calls concurrently (asks still stay sequential). Default false. */
  parallelTools?: boolean;
  /**
   * Barrier scheduling mode: `serial`, `safe` (read-only calls run together, any other call alone) or
   * `all`. Overrides `parallelTools` when set. Default: `all` with `parallelTools`, else `safe`.
   */
  toolConcurrency?: "serial" | "safe" | "all";
  /** Cap on simultaneous tool calls in `safe`/`all` modes. Default 8. */
  maxParallel?: number;
  /** Maximum automatic continuations when the model stops with `max_tokens` on text output. Default 0. */
  lengthContinuations?: number;
  /** Degenerate repetition stream guard (`off` | `abort`). Default `off`. */
  repetitionGuard?: "off" | "abort";
  /** Optional wall-clock limit per prompt in seconds (pauses during interactive waits). */
  maxWallS?: number;
  /** Optional total-token limit per prompt (input + output). */
  maxTotalTokens?: number;
  /** Fraction of wall-clock or token budget where a wrap-up trailer is injected once. Default 0.8. */
  wrapUpAt?: number;
  /**
   * Pruning of old tool output from each outgoing request (the history itself is never changed).
   * Partial settings merge over the defaults (on, protect 3 assistant turns, soft trim 4000 chars,
   * stubs from 50% of the window, steps of a tenth of the window). `{ enabled: false }` turns it off.
   */
  prune?: Partial<PruneSettings>;
  /**
   * Loop detection (repeats, A-B cycles, failure spirals). `advisory` (default) only adds reminders to
   * tool results; `strict` also ends the prompt (`max_turn_requests`, detail `loop_detected`).
   */
  loopGuard?: "advisory" | "strict";
}

export interface PromptResult {
  stopReason: StopReason;
  detail?: string;
  error?: string;
}
