// Turns a stored conversation into the `session/update`s that `session/load` replays.

import { INTERRUPTED_TEXT, type ConversationItem, type Tool } from "../core";
import { callLocations, callTitle, describeCall, isReadOnlyTool, toolKind } from "./tool-meta";
import { textBlock, toolContent, type SessionUpdate } from "./updates";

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
