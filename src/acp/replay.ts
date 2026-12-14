// Turns a stored conversation into the `session/update`s that `session/load` replays.

import { INTERRUPTED_TEXT, type ConversationItem, type Tool } from "../core";
import { callLocations, callTitle, describeCall, isReadOnlyTool, toolKind } from "./tool-meta";
import { textBlock, toolContent, type PlanEntry, type SessionUpdate } from "./updates";

/**
 * One update per item. A tool call is replayed once, with its final status and content (looked up by
 * id in the results that follow); a call with no result (a log cut off mid-turn) is `failed`.
 * Only the user's own text is replayed as `user_message_chunk`; injected context blocks never are.
 */
export function conversationToUpdates(items: readonly ConversationItem[], tools: readonly Tool[], cwd: string): SessionUpdate[] {
  const results = new Map<string, { isError: boolean; text: string }>();
  for (const item of items) if (item.kind === "tool_result") results.set(item.id, item);

  const out: SessionUpdate[] = [];
  for (const item of items) {
    switch (item.kind) {
      case "user":
        out.push({ sessionUpdate: "user_message_chunk", content: textBlock(item.text) });
        break;
      case "assistant_text":
        out.push({ sessionUpdate: "agent_message_chunk", content: textBlock(item.text) });
        break;
      case "tool_call": {
        const description = describeCall(tools, item.name, item.args);
        const locations = callLocations(description, cwd);
        const result = results.get(item.id);
        out.push({
          sessionUpdate: "tool_call",
          toolCallId: item.id,
          title: callTitle(item.name, description),
          name: item.name,
          kind: toolKind(item.name, isReadOnlyTool(tools, item.name)),
          status: result && !result.isError ? "completed" : "failed",
          rawInput: item.args,
          ...(locations ? { locations } : {}),
          content: toolContent(result ? result.text : INTERRUPTED_TEXT),
        });
        break;
      }
      case "tool_result":
        break; // shown with its call
    }
  }
  return out;
}

const TODO_MARKER = "[karsa:todo] ";
const CODE_STATUS: PlanEntry["status"][] = ["pending", "in_progress", "completed"];
const CODE_PRIORITY: (PlanEntry["priority"] | undefined)[] = ["high", "medium", "low", undefined];

function decodeReplayTodo(raw: unknown): PlanEntry[] | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  const validStatus = (s: unknown): s is PlanEntry["status"] =>
    s === "pending" || s === "in_progress" || s === "completed";
  const validPriority = (p: unknown): p is NonNullable<PlanEntry["priority"]> =>
    p === "high" || p === "medium" || p === "low";
  if (Array.isArray(rec.e)) {
    const out: PlanEntry[] = [];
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
    const out: PlanEntry[] = [];
    for (const item of rec.entries) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
      const e = item as Record<string, unknown>;
      if (typeof e.content !== "string" || e.content.trim() === "" || !validStatus(e.status)) return undefined;
      if (e.priority !== undefined && !validPriority(e.priority)) return undefined;
      out.push({ content: e.content.trim(), status: e.status, ...(e.priority ? { priority: e.priority } : {}) });
    }
    return out;
  }
  return undefined;
}

/** Extracts the last valid `todo` checklist from a stored conversation for `session/load` replay. */
export function replayPlanEntries(items: readonly ConversationItem[]): PlanEntry[] | undefined {
  const todoIds = new Set<string>();
  for (const item of items) {
    if (item.kind === "tool_call" && item.name === "todo") todoIds.add(item.id);
  }
  let last: PlanEntry[] | undefined;
  for (const item of items) {
    if (item.kind !== "tool_result" || item.isError || !todoIds.has(item.id)) continue;
    const lines = item.text.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!;
      if (!line.startsWith(TODO_MARKER)) continue;
      try {
        const parsed = decodeReplayTodo(JSON.parse(line.slice(TODO_MARKER.length).trim()));
        if (parsed !== undefined) {
          last = parsed;
          break;
        }
      } catch {
        // ignore non-JSON line
      }
    }
  }
  return last;
}
