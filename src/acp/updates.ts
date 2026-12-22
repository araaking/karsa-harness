// Translates the agent's events into ACP `session/update` payloads for one session.
//
// Tool call life: `tool_call` (pending) as soon as the call is known (the model started streaming it,
// or at the latest when the loop announces it) -> `in_progress` only once the permission gate has
// allowed it -> `completed` or `failed`. The loop announces `tool_execution_start` BEFORE it asks the
// gate, so "execution starts" is not an event: the wiring layer calls `executionApproved` after an allow.
// Every call that was announced is closed (`failed` if nothing better is known) before a turn ends.

import { contextTokens, type AgentEvent, type Tool, type ToolResult, type Usage } from "../core";
import { stripTerminalControlsMultiline } from "../shared/terminal-text";
import { callLocations, callTitle, describeCall, isReadOnlyTool, toolKind, type ToolKind } from "./tool-meta";

export interface SessionUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

export type SendUpdate = (update: SessionUpdate) => void | Promise<void>;

export interface PlanEntry {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority?: "high" | "medium" | "low";
}

export interface ToolCallSnapshot {
  toolCallId: string;
  title: string;
  kind: ToolKind;
  locations?: { path: string }[];
}

export interface TranslatorOptions {
  tools: readonly Tool[];
  /** The session's working directory (relative tool paths are shown against it). */
  cwd: string;
  /** Model context window; without it no `usage_update` is sent (`size` is required by the protocol). */
  contextWindow: number | undefined;
  /** Usage of the last model call and the cumulative cost, read when a model call ends. */
  usage(): { lastCall: Usage | undefined; cost: number | undefined };
  send: SendUpdate;
  /** Forward thinking deltas as `agent_thought_chunk` updates. Default false. */
  showThinking?: boolean;
  /**
   * The client advertised `plan` in `clientCapabilities` (ACP: supplying `{}` enables
   * `plan_update`/`plan_removed`). Without it, plans MUST go out as the sticky `plan` update.
   */
  clientAdvertisesPlan?: boolean;
  /** The client advertised `session.compaction`; without it no `compaction_update` may be sent. */
  clientAdvertisesCompaction?: boolean;
  /** The client advertised `session.notices`; without it no `notice` may be sent. */
  clientAdvertisesNotices?: boolean;
}

interface CallState extends ToolCallSnapshot {
  name: string;
  status: "pending" | "in_progress";
}

function textOf(result: ToolResult): string {
  return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** The typed ACP diff item(s) from a tool result's `details.diff`/`details.diffs` (edit/write). */
function diffContent(
  result: ToolResult,
  isError: boolean,
): { type: "diff"; path: string; oldText?: string; newText: string }[] {
  if (isError) return [];
  const one = (diff: unknown): { type: "diff"; path: string; oldText?: string; newText: string } | undefined =>
    isRecord(diff) && typeof diff.path === "string" && typeof diff.newText === "string"
      ? {
          type: "diff",
          path: diff.path,
          ...(typeof diff.oldText === "string" ? { oldText: diff.oldText } : {}),
          newText: diff.newText,
        }
      : undefined;
  const details = isRecord(result.details) ? result.details : undefined;
  if (Array.isArray(details?.diffs)) {
    return details.diffs.flatMap((d) => {
      const item = one(d);
      return item ? [item] : [];
    });
  }
  const single = one(details?.diff);
  return single ? [single] : [];
}

/** The todo entries from a todo result's `details.entries`, when well-formed. */
function todoEntriesOf(result: ToolResult): PlanEntry[] | undefined {
  const raw = isRecord(result.details) ? result.details.entries : undefined;
  if (!Array.isArray(raw)) return undefined;
  const entries: PlanEntry[] = [];
  for (const e of raw) {
    if (!isRecord(e) || typeof e.content !== "string") return undefined;
    const status = e.status === "failed" ? "completed" : e.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") {
      return undefined;
    }
    entries.push({
      content: e.status === "failed" ? `[failed] ${e.content}` : e.content,
      status,
      ...(e.priority === "high" || e.priority === "medium" || e.priority === "low"
        ? { priority: e.priority }
        : {}),
    });
  }
  return entries;
}

export function textBlock(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

export function toolContent(text: string): { type: "content"; content: { type: "text"; text: string } }[] {
  return text === "" ? [] : [{ type: "content", content: textBlock(text) }];
}

/** Longest `title` of a notice; the whole text goes into `description` when it does not fit. */
const NOTICE_TITLE_CHARS = 100;

export const UNFINISHED_CALL_TEXT = "The model's response ended before this call could run.";

export class TurnTranslator {
  private readonly calls = new Map<string, CallState>();
  private readonly plans = new Map<string, PlanEntry[]>();

  constructor(private readonly opts: TranslatorOptions) {}

  /** Handler for `agent.subscribe`. */
  readonly listener = async (event: AgentEvent): Promise<void> => {
    switch (event.type) {
      case "agent_start":
        this.calls.clear();
        break;
      case "message_update":
        if (event.delta.type === "text_delta") {
          if (event.delta.text !== "") {
            await this.send({ sessionUpdate: "agent_message_chunk", content: textBlock(event.delta.text) });
          }
        } else if (event.delta.type === "thinking_delta") {
          // Thought chunks go out only when thinking was explicitly opted into (config or the
          // client's own `thinking` config option) — never by default.
          if (this.opts.showThinking === true && event.delta.text !== "") {
            await this.send({ sessionUpdate: "agent_thought_chunk", content: textBlock(event.delta.text) });
          }
        } else if (event.delta.type === "tool_call_start") {
          await this.announce(event.delta.id, event.delta.name);
        }
        break;
      case "message_end":
        // A message with `usage` is a complete model response (a partial one has none).
        if (event.message.role === "assistant" && event.message.usage !== undefined) await this.reportUsage();
        break;
      case "tool_execution_start":
        await this.refine(event.toolCallId, event.toolName, event.args);
        break;
      case "tool_execution_end":
        await this.complete(event.toolCallId, event.toolName, event.result, event.isError);
        break;
      case "compaction":
        if (this.opts.clientAdvertisesCompaction === true) {
          // The id must never be used again in this session, also not by a later process that
          // resumes it, so it is random rather than a counter.
          await this.send({ sessionUpdate: "compaction_update", compactionId: crypto.randomUUID(), status: "completed" });
        }
        break;
      case "turn_end":
      case "agent_end":
        await this.finish();
        break;
      default:
        break;
    }
  };

  /** What a permission request shows about a call: the current title, kind, input and locations. */
  snapshot(toolCallId: string, fallbackTitle: string): ToolCallSnapshot {
    const s = this.calls.get(toolCallId);
    if (!s) return { toolCallId, title: fallbackTitle, kind: "other" };
    return {
      toolCallId,
      title: s.title,
      kind: s.kind,
      ...(s.locations ? { locations: s.locations } : {}),
    };
  }

  /** The gate allowed this call: it is about to run. */
  async executionApproved(toolCallId: string): Promise<void> {
    const s = this.calls.get(toolCallId);
    if (!s) return;
    s.status = "in_progress";
    await this.send({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "in_progress",
      title: s.title,
      ...(s.locations ? { locations: s.locations } : {}),
    });
  }

  /** Calls that were announced and have no final status yet. */
  get open(): string[] {
    return [...this.calls.keys()];
  }

  /** Gives every announced call that is still open the final status `failed`. */
  async finish(): Promise<void> {
    for (const id of [...this.calls.keys()]) {
      this.calls.delete(id);
      await this.send({
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "failed",
        content: toolContent(UNFINISHED_CALL_TEXT),
      });
    }
  }

  /** Whether thinking deltas are being forwarded right now. */
  get showThinkingOn(): boolean {
    return this.opts.showThinking === true;
  }

  /** Turns thought forwarding on/off live (the `thinking` config option). */
  setShowThinking(enabled: boolean): void {
    this.opts.showThinking = enabled;
  }

  /**
   * Report a complete plan (full replace, never a delta). Spec: `plan_update`/`plan_removed`
   * MUST NOT be sent unless the client advertised `plan`; then each identified plan is replaced
   * wholesale by id and an empty list removes it. Without the capability the sticky `plan`
   * update carries the list (empty clears/hides it).
   */
  async planUpdate(entries: readonly PlanEntry[], planId = "karsa-plan"): Promise<void> {
    const mapped: PlanEntry[] = entries.map((e) => ({
      content: e.content,
      priority: e.priority ?? "medium",
      status: e.status,
    }));
    if (mapped.length === 0) this.plans.delete(planId);
    else this.plans.set(planId, mapped);
    if (this.opts.clientAdvertisesPlan === true) {
      if (mapped.length === 0) {
        await this.send({ sessionUpdate: "plan_removed", planId });
      } else {
        await this.send({
          sessionUpdate: "plan_update",
          plan: { type: "items", planId, entries: mapped },
        });
      }
      return;
    }
    const merged = [...this.plans.values()].flat();
    await this.send({ sessionUpdate: "plan", entries: merged });
  }

  /** A warning as a `notice` update, for a client that advertised them. */
  async notice(message: string): Promise<void> {
    const text = stripTerminalControlsMultiline(message).trim();
    if (this.opts.clientAdvertisesNotices !== true || text === "") return;
    const line = text.split("\n")[0]!;
    const title = line.length > NOTICE_TITLE_CHARS ? `${line.slice(0, NOTICE_TITLE_CHARS - 3)}...` : line;
    await this.send({ sessionUpdate: "notice", severity: "warning", title, ...(title !== text ? { description: text } : {}) });
  }

  /** `usage_update` for the last model call; nothing when the context window is unknown. */
  async reportUsage(): Promise<void> {
    const size = this.opts.contextWindow;
    if (size === undefined) return;
    const { lastCall, cost } = this.opts.usage();
    if (!lastCall) return;
    await this.send({
      sessionUpdate: "usage_update",
      used: contextTokens(lastCall),
      size,
      ...(cost !== undefined ? { cost: { amount: cost, currency: "USD" } } : {}),
    });
  }

  private async send(update: SessionUpdate): Promise<void> {
    await this.opts.send(update);
  }

  private async announce(id: string, name: string): Promise<void> {
    if (this.calls.has(id)) return;
    const kind = toolKind(name, isReadOnlyTool(this.opts.tools, name));
    this.calls.set(id, { toolCallId: id, name, title: name, kind, status: "pending" });
    await this.send({ sessionUpdate: "tool_call", toolCallId: id, title: name, name, kind, status: "pending" });
  }

  /** The loop announced a call with its arguments: shows the final title, input and locations. */
  private async refine(id: string, name: string, args: unknown): Promise<void> {
    const description = describeCall(this.opts.tools, name, args);
    const title = callTitle(name, description);
    const locations = callLocations(description, this.opts.cwd);
    const known = this.calls.get(id);
    if (!known) {
      const kind = toolKind(name, isReadOnlyTool(this.opts.tools, name));
      this.calls.set(id, {
        toolCallId: id,
        name,
        title,
        kind,
        ...(locations ? { locations } : {}),
        status: "pending",
      });
      await this.send({
        sessionUpdate: "tool_call",
        toolCallId: id,
        title,
        name,
        kind,
        status: "pending",
        rawInput: args,
        ...(locations ? { locations } : {}),
      });
      return;
    }
    known.title = title;
    if (locations) known.locations = locations;
    await this.send({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      title,
      rawInput: args,
      ...(locations ? { locations } : {}),
    });
  }

  private async complete(id: string, name: string, result: ToolResult, isError: boolean): Promise<void> {
    if (!this.calls.has(id)) await this.announce(id, name);
    this.calls.delete(id);
    const terminalId =
      isRecord(result.details) && typeof result.details.terminalId === "string" && result.details.terminalId !== ""
        ? result.details.terminalId
        : undefined;
    await this.send({
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: isError ? "failed" : "completed",
      content: [
        ...(terminalId !== undefined ? [{ type: "terminal", terminalId }] : []),
        ...diffContent(result, isError),
        ...toolContent(textOf(result)),
      ],
    });
    // The todo tool's whole list is the session plan, reported right after its card closes.
    if (name === "todo" && !isError) {
      const entries = todoEntriesOf(result);
      if (entries !== undefined) await this.planUpdate(entries, "karsa-todo");
    }
  }
}
