// `session/update` notifications of an external ACP agent -> Karsa's agent events. Pure and stateful:
// no I/O; the client feeds it in stream order. A turn has core's shape, one assistant message and the
// tool calls it made, but its `message_end` comes after those calls finished: ACP never says where a
// model response ends. A turn closes at the first new output after all its calls finished, when
// `messageId` changes with no call open, or with the prompt. Unknown and malformed updates are ignored.

import { INTERRUPTED_TEXT, type AgentEvent, type Content, type Message, type PromptResult, type StopReason, type ToolResult } from "../core";
import { isRecord } from "../shared/is-record";
import type { AcpConfigOption, AcpContextUsage, AcpDiff, AcpToolCall, AvailableCommand, PlanEntryUpdate } from "./types";

type AssistantMessage = Extract<Message, { role: "assistant" }>;
type ToolCallBlock = Extract<Content, { type: "tool_call" }>;

export interface AcpUpdateHandlers {
  /** The agent's whole plan (it replaces the previous one). */
  onPlan?(entries: PlanEntryUpdate[]): void;
  /** The agent's slash commands changed. */
  onCommands?(commands: AvailableCommand[]): void;
  /** An update changed the config options. */
  onConfigOptions?(options: AcpConfigOption[]): void;
}

interface CallState {
  info: AcpToolCall;
  block: ToolCallBlock;
  text: string;
  rawOutput?: unknown;
  result?: ToolResult;
}

interface Turn {
  content: Content[];
  messageId?: string;
  calls: Map<string, CallState>;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const present = (v: unknown): boolean => v !== undefined && v !== null;

/** A content block as text; what is not text is marked rather than dropped. */
function blockText(block: unknown): string {
  if (!isRecord(block)) return "";
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    case "resource_link":
      return `[resource_link ${str(block.name) ?? ""} ${str(block.uri) ?? ""}]`;
    case "resource": {
      const r = isRecord(block.resource) ? block.resource : {};
      return typeof r.text === "string" ? r.text : `[resource ${str(r.uri) ?? ""}]`;
    }
    default:
      return "";
  }
}

/** The text and the diffs of a tool call's `content`. */
export function readContent(content: unknown): { text: string; diffs: AcpDiff[] } {
  const text: string[] = [];
  const diffs: AcpDiff[] = [];
  for (const item of Array.isArray(content) ? content : []) {
    if (!isRecord(item)) continue;
    if (item.type === "content") text.push(blockText(item.content));
    else if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
      diffs.push({ path: item.path, ...(typeof item.oldText === "string" ? { oldText: item.oldText } : {}), newText: item.newText });
    }
  }
  return { text: text.filter((t) => t !== "").join("\n"), diffs };
}

/**
 * What an update (or a permission request's `toolCall`) says about a call, over what was known. The
 * name is the agent's `name`, else the Claude adapter's `_meta.claudeCode.toolName`, else the kind.
 * Diffs are kept when newer content has none, so a final text result does not lose them.
 */
export function mergeToolCall(toolCallId: string, fields: Record<string, unknown>, known?: AcpToolCall): AcpToolCall {
  const meta = isRecord(fields._meta) && isRecord(fields._meta.claudeCode) ? fields._meta.claudeCode : undefined;
  const kind = str(fields.kind) ?? known?.kind ?? "other";
  const rawInput = present(fields.rawInput) ? fields.rawInput : known?.rawInput;
  const locations = Array.isArray(fields.locations)
    ? fields.locations.flatMap((l) => (isRecord(l) && typeof l.path === "string" ? [{ path: l.path }] : []))
    : known?.locations;
  const sentDiffs = readContent(fields.content).diffs;
  const diffs = sentDiffs.length > 0 ? sentDiffs : known?.diffs;
  return {
    toolCallId,
    name: str(fields.name) ?? str(meta?.toolName) ?? (known !== undefined && known.name !== known.kind ? known.name : kind),
    kind,
    title: str(fields.title) ?? known?.title ?? "",
    ...(rawInput !== undefined ? { rawInput } : {}),
    ...(locations !== undefined ? { locations } : {}),
    ...(diffs !== undefined ? { diffs } : {}),
  };
}

/** The `select` options of a `configOptions` list. Grouped values are listed flat. */
function parseConfigOptions(value: unknown): AcpConfigOption[] {
  const choices = (list: unknown): { value: string; name: string }[] =>
    (Array.isArray(list) ? list : []).flatMap((o) => {
      if (!isRecord(o)) return [];
      if (Array.isArray(o.options)) return choices(o.options);
      return typeof o.value === "string" ? [{ value: o.value, name: str(o.name) ?? o.value }] : [];
    });
  return (Array.isArray(value) ? value : []).flatMap((o): AcpConfigOption[] => {
    if (!isRecord(o) || o.type !== "select" || typeof o.id !== "string" || typeof o.currentValue !== "string") return [];
    const category = str(o.category);
    return [
      {
        id: o.id,
        name: str(o.name) ?? o.id,
        ...(category !== undefined ? { category } : {}),
        currentValue: o.currentValue,
        options: choices(o.options),
      },
    ];
  });
}

function parseCommands(value: unknown): AvailableCommand[] {
  return (Array.isArray(value) ? value : []).flatMap((c): AvailableCommand[] => {
    if (!isRecord(c) || typeof c.name !== "string") return [];
    const hint = isRecord(c.input) ? str(c.input.hint) : undefined;
    return [
      { name: c.name, description: typeof c.description === "string" ? c.description : "", ...(hint !== undefined ? { input: { hint } } : {}) },
    ];
  });
}

function parsePlan(value: unknown): PlanEntryUpdate[] {
  return (Array.isArray(value) ? value : []).flatMap((e): PlanEntryUpdate[] => {
    if (!isRecord(e) || typeof e.content !== "string") return [];
    const { status, priority } = e;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return [];
    const known = priority === "high" || priority === "medium" || priority === "low";
    return [{ content: e.content, status, ...(known ? { priority } : {}) }];
  });
}

/** How the model stopped the last response of a prompt that ended this way. */
function lastStopReason(stop: StopReason): AssistantMessage["stopReason"] {
  return stop === "end_turn" || stop === "max_tokens" || stop === "refusal" ? stop : undefined;
}

export class AcpUpdateTranslator {
  private turn: Turn | undefined;
  private prompting = false;
  /** Calls of closed turns: a late update of one changes nothing. */
  private readonly closedCalls = new Set<string>();
  private commandList: AvailableCommand[] = [];
  private options: AcpConfigOption[] = [];
  private contextUsage: AcpContextUsage | undefined;

  constructor(private readonly handlers: AcpUpdateHandlers = {}) {}

  get active(): boolean {
    return this.prompting;
  }
  get commands(): readonly AvailableCommand[] {
    return this.commandList;
  }
  get configOptions(): readonly AcpConfigOption[] {
    return this.options;
  }
  get usage(): AcpContextUsage | undefined {
    return this.contextUsage;
  }

  /** Forgets everything about the previous session. */
  reset(): void {
    this.turn = undefined;
    this.prompting = false;
    this.closedCalls.clear();
    this.commandList = [];
    this.options = [];
    this.contextUsage = undefined;
  }

  /** The config options a response carried (no handler runs: the caller asked for them). */
  setConfigOptions(value: unknown): void {
    this.options = parseConfigOptions(value);
  }

  /** A call of the current turn. */
  toolCall(toolCallId: string): AcpToolCall | undefined {
    return this.turn?.calls.get(toolCallId)?.info;
  }

  /** A prompt begins; `content` is the user's message. */
  start(content?: Content[]): AgentEvent[] {
    this.prompting = true;
    this.turn = undefined;
    const out: AgentEvent[] = [{ type: "agent_start" }];
    if (content !== undefined) {
      const message: Message = { role: "user", content };
      out.push({ type: "message_start", message }, { type: "message_end", message });
    }
    return out;
  }

  /** The prompt ended: closes the turn (unfinished calls are interrupted) and reports the outcome. */
  end(result: PromptResult): AgentEvent[] {
    if (!this.prompting) return [];
    const out: AgentEvent[] = [];
    this.closeTurn(out, lastStopReason(result.stopReason));
    this.prompting = false;
    out.push({ type: "agent_end", ...result });
    return out;
  }

  /** The events one `update` object of a `session/update` makes (often none). */
  apply(update: unknown): AgentEvent[] {
    if (!isRecord(update)) return [];
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        return this.chunk("text", update);
      case "agent_thought_chunk":
        return this.chunk("thinking", update);
      case "tool_call":
      case "tool_call_update":
        return this.call(update);
      case "usage_update":
        this.readUsage(update);
        break;
      case "available_commands_update":
        if (!Array.isArray(update.availableCommands)) break;
        this.commandList = parseCommands(update.availableCommands);
        this.handlers.onCommands?.(this.commandList);
        break;
      case "config_option_update":
        if (!Array.isArray(update.configOptions)) break;
        this.setConfigOptions(update.configOptions);
        this.handlers.onConfigOptions?.(this.options);
        break;
      case "plan":
        if (Array.isArray(update.entries)) this.handlers.onPlan?.(parsePlan(update.entries));
        break;
      default:
        break;
    }
    return [];
  }

  private readUsage(update: Record<string, unknown>): void {
    const { used, size, cost } = update;
    if (typeof used !== "number" || typeof size !== "number") return;
    const sent =
      isRecord(cost) && typeof cost.amount === "number" && typeof cost.currency === "string"
        ? { amount: cost.amount, currency: cost.currency }
        : undefined;
    const total = sent ?? this.contextUsage?.cost;
    this.contextUsage = { used, size, ...(total !== undefined ? { cost: total } : {}) };
  }

  /** The turn new output belongs to, after closing the previous one if it is over. */
  private turnFor(out: AgentEvent[], messageId?: string): Turn {
    if (this.turn) {
      const calls = [...this.turn.calls.values()];
      const open = calls.some((c) => c.result === undefined);
      const nextMessage = messageId !== undefined && this.turn.messageId !== undefined && messageId !== this.turn.messageId;
      // While a call is open the turn goes on, so a result never ends up after another message.
      if (!open && (calls.length > 0 || nextMessage)) this.closeTurn(out, "end_turn");
    }
    if (!this.turn) {
      this.turn = { content: [], calls: new Map() };
      out.push({ type: "turn_start" }, { type: "message_start", message: { role: "assistant", content: [] } });
    }
    if (messageId !== undefined) this.turn.messageId = messageId;
    return this.turn;
  }

  private chunk(type: "text" | "thinking", update: Record<string, unknown>): AgentEvent[] {
    const text = blockText(update.content);
    if (!this.prompting || text === "") return [];
    const out: AgentEvent[] = [];
    const turn = this.turnFor(out, str(update.messageId));
    const last = turn.content.at(-1);
    if (last?.type === type) last.text += text;
    else turn.content.push({ type, text });
    out.push(this.messageUpdate(turn, { type: `${type}_delta`, text }));
    return out;
  }

  private messageUpdate(turn: Turn, delta: Extract<AgentEvent, { type: "message_update" }>["delta"]): AgentEvent {
    return { type: "message_update", message: { role: "assistant", content: turn.content.map((c) => ({ ...c })) }, delta };
  }

  /** `tool_call` and `tool_call_update`: an unknown id is announced, a known one updated. */
  private call(update: Record<string, unknown>): AgentEvent[] {
    const id = str(update.toolCallId);
    if (!this.prompting || id === undefined || this.closedCalls.has(id)) return [];
    const out: AgentEvent[] = [];
    let state = this.turn?.calls.get(id);
    const announce = state === undefined;
    if (state?.result !== undefined) return [];
    if (state === undefined) {
      const turn = this.turnFor(out);
      const info = mergeToolCall(id, update);
      state = { info, block: { type: "tool_call", id, name: info.name, args: info.rawInput ?? {} }, text: "" };
      turn.calls.set(id, state);
      turn.content.push(state.block);
    } else {
      state.info = mergeToolCall(id, update, state.info);
      state.block.name = state.info.name;
      state.block.args = state.info.rawInput ?? {};
    }
    const before = state.text;
    if (Array.isArray(update.content)) state.text = readContent(update.content).text;
    if (present(update.rawOutput)) state.rawOutput = update.rawOutput;
    const { name } = state.info;
    if (announce) {
      out.push(
        this.messageUpdate(this.turn!, { type: "tool_call_start", id, name }),
        this.messageUpdate(this.turn!, { type: "tool_call_end", id }),
        { type: "tool_execution_start", toolCallId: id, toolName: name, args: state.block.args },
      );
    }
    if (update.status === "completed" || update.status === "failed") this.finishCall(out, state, update.status === "failed");
    else if (update.status === "in_progress" || (!announce && state.text !== before)) {
      out.push({ type: "tool_execution_update", toolCallId: id, toolName: name, partialResult: { output: state.text } });
    }
    return out;
  }

  private finishCall(out: AgentEvent[], state: CallState, isError: boolean, note?: string): void {
    const raw = state.rawOutput;
    const text = state.text !== "" || raw === undefined ? state.text : typeof raw === "string" ? raw : JSON.stringify(raw);
    const diffs = isError ? undefined : state.info.diffs;
    const result: ToolResult = {
      content: [text, note ?? ""].filter((t) => t !== "").map((t) => ({ type: "text" as const, text: t })),
      isError,
      ...(diffs !== undefined ? { details: { diffs } } : {}),
    };
    state.result = result;
    out.push({ type: "tool_execution_end", toolCallId: state.info.toolCallId, toolName: state.info.name, result, isError });
  }

  private closeTurn(out: AgentEvent[], stopReason: AssistantMessage["stopReason"]): void {
    const turn = this.turn;
    if (!turn) return;
    const calls = [...turn.calls.values()];
    for (const state of calls) if (state.result === undefined) this.finishCall(out, state, true, INTERRUPTED_TEXT);
    this.turn = undefined;
    const reason = calls.length > 0 ? "tool_use" : stopReason;
    const message: AssistantMessage = {
      role: "assistant",
      content: turn.content.map((c) => ({ ...c })),
      ...(reason !== undefined ? { stopReason: reason } : {}),
    };
    out.push({ type: "message_end", message });
    const toolResults: ToolResult[] = [];
    for (const state of calls) {
      const result = state.result!;
      toolResults.push(result);
      this.closedCalls.add(state.info.toolCallId);
      const tool: Message = { role: "tool", toolCallId: state.info.toolCallId, content: result.content, isError: result.isError === true };
      out.push({ type: "message_start", message: tool }, { type: "message_end", message: tool });
    }
    out.push({ type: "turn_end", message, toolResults });
  }
}
