// The session todo list: one checklist the model replaces wholesale. State lives in a store
// owned by the tools factory; the result carries the entries in `details` (for ACP plan
// updates and UIs) and a machine-readable marker line in its text, so a resumed session can
// reseed the store from the replayed tool result. Full-replace matches the ACP `plan` update.

import { Type } from "@sinclair/typebox";
import type { Message } from "../core";
import type { Tool, ToolResult } from "../core/types";
import { errorResult, textResult, validate } from "./util";

export const TODO_TOOL = "todo";
export const TODO_MARKER = "[karsa:todo] ";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoEntry {
  content: string;
  status: TodoStatus;
  priority?: "high" | "medium" | "low";
}

const MAX_ENTRIES = 100;

export class TodoStore {
  private current: TodoEntry[] = [];

  constructor(seed?: readonly TodoEntry[]) {
    if (seed) this.current = seed.map((e) => ({ ...e }));
  }

  get entries(): readonly TodoEntry[] {
    return this.current.map((e) => ({ ...e }));
  }

  replace(entries: readonly TodoEntry[]): void {
    this.current = entries.map((e) => ({ ...e }));
  }
}

const entrySchema = Type.Object({
  content: Type.String({ minLength: 1, description: "One short step, in imperative form." }),
  status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
  priority: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("medium"), Type.Literal("low")])),
});

const schema = Type.Object({
  entries: Type.Array(entrySchema, {
    description:
      "The COMPLETE todo list (this replaces the previous one). Empty array clears the list. " +
      "Keep exactly one entry in_progress where possible.",
  }),
});

function checkbox(status: TodoStatus): string {
  return status === "completed" ? "[x]" : status === "in_progress" ? "[~]" : "[ ]";
}

const STATUS_CODE: Record<TodoStatus, number> = { pending: 0, in_progress: 1, completed: 2 };
const CODE_STATUS: TodoStatus[] = ["pending", "in_progress", "completed"];
const PRIORITY_CODE: Record<NonNullable<TodoEntry["priority"]>, number> = { high: 0, medium: 1, low: 2 };
const CODE_PRIORITY: (TodoEntry["priority"] | undefined)[] = ["high", "medium", "low", undefined];

/** Compact `[content, statusCode, priorityCode|null]` tuples: the marker rides in history, so it stays tiny. */
export function encodeTodoMarker(entries: readonly TodoEntry[]): string {
  return JSON.stringify({
    e: entries.map((e) => [e.content, STATUS_CODE[e.status], e.priority ? PRIORITY_CODE[e.priority] : null]),
  });
}

function decodeTodoMarker(raw: unknown): TodoEntry[] | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const validStatus = (s: unknown): s is TodoStatus => s === "pending" || s === "in_progress" || s === "completed";
  const validPriority = (p: unknown): p is NonNullable<TodoEntry["priority"]> =>
    p === "high" || p === "medium" || p === "low";
  if (Array.isArray(rec.e)) {
    if (rec.e.length > MAX_ENTRIES) return undefined;
    const out: TodoEntry[] = [];
    for (const row of rec.e) {
      if (!Array.isArray(row) || typeof row[0] !== "string" || row[0].trim() === "") return undefined;
      const status = CODE_STATUS[row[1] as number];
      if (!validStatus(status)) return undefined;
      const priority = row[2] === null || row[2] === undefined ? undefined : CODE_PRIORITY[row[2] as number];
      if (row[2] !== null && row[2] !== undefined && !validPriority(priority)) return undefined;
      out.push({ content: row[0], status, ...(priority ? { priority } : {}) });
    }
    return out;
  }
  if (Array.isArray(rec.entries)) {
    if (rec.entries.length > MAX_ENTRIES) return undefined;
    const out: TodoEntry[] = [];
    for (const item of rec.entries) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
      const e = item as Record<string, unknown>;
      if (typeof e.content !== "string" || e.content.trim() === "" || !validStatus(e.status)) return undefined;
      if (e.priority !== undefined && !validPriority(e.priority)) return undefined;
      out.push({
        content: e.content.trim(),
        status: e.status,
        ...(e.priority !== undefined ? { priority: e.priority } : {}),
      });
    }
    return out; // legacy verbose format
  }
  return undefined;
}

export function renderTodoText(entries: readonly TodoEntry[]): string {
  const marker = `${TODO_MARKER}${encodeTodoMarker(entries)}`;
  if (entries.length === 0) return `Todo list cleared.\n${marker}`;
  const lines = entries.map(
    (e) => `${checkbox(e.status)} ${e.content}${e.priority ? ` (${e.priority})` : ""}`,
  );
  return `Todo list:\n${lines.join("\n")}\n${marker}`;
}

/** The last todo state recorded in a replayed history (for resume seeding), or undefined. */
export function todoEntriesFromMessages(messages: readonly Message[]): TodoEntry[] | undefined {
  const callNames = new Map<string, string>();
  for (const m of messages) {
    if (m.role !== "assistant") continue;
    for (const c of m.content) {
      if (c.type === "tool_call") callNames.set(c.id, c.name);
    }
  }
  let last: TodoEntry[] | undefined;
  for (const m of messages) {
    if (m.role !== "tool" || m.isError === true) continue;
    // In real histories with tool_call records, only trust results of actual `todo` tool calls
    // so read/grep/bash/MCP outputs cannot spoof the session checklist on resume.
    if (callNames.size > 0 && callNames.get(m.toolCallId) !== TODO_TOOL) continue;
    const text = m.content.map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const lines = text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.startsWith(TODO_MARKER)) continue;
      try {
        const decoded = decodeTodoMarker(JSON.parse(line.slice(TODO_MARKER.length).trim()));
        if (decoded !== undefined) {
          last = decoded;
          break;
        }
      } catch {
        // not a valid marker; keep scanning upward
      }
    }
  }
  return last;
}

export function createTodoTool(options?: { store?: TodoStore }): Tool {
  const store = options?.store ?? new TodoStore();
  return {
    name: TODO_TOOL,
    // In-memory planning state only: it changes no file and needs no permission question.
    readOnly: true,
    description:
      "Replace the todo list with the COMPLETE checklist (empty clears). Multi-step tasks: one in_progress at a time.",
    parameters: schema,
    describe(params): { action: string; resource: string; summary: string } {
      const v = validate(TODO_TOOL, schema, params);
      const n = v.ok ? v.value.entries.length : 0;
      return { action: "todo", resource: "", summary: `Set todo list (${n} entr${n === 1 ? "y" : "ies"})` };
    },
    async execute(_id, params): Promise<ToolResult> {
      const v = validate(TODO_TOOL, schema, params);
      if (!v.ok) return errorResult(v.error);
      if (v.value.entries.length > MAX_ENTRIES) {
        return errorResult(`Too many todo entries (${v.value.entries.length}); the limit is ${MAX_ENTRIES}.`);
      }
      const entries: TodoEntry[] = v.value.entries.map((e) => ({
        content: e.content.trim(),
        status: e.status,
        ...(e.priority !== undefined ? { priority: e.priority } : {}),
      }));
      if (entries.some((e) => e.content === "")) return errorResult("Every todo entry needs non-empty content.");
      store.replace(entries);
      return textResult(renderTodoText(entries), { entries });
    },
  };
}
