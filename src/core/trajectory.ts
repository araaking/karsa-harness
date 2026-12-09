// Trajectory views over a replayed session. Pure: a ReplayResult in, plain data out.

import type { Content, Message } from "../llm/types";
import type { ReplayResult } from "./replay";

export interface ShareGptTurn {
  from: "system" | "human" | "gpt" | "tool";
  value: string;
}

/** One ShareGPT record (the `trajectory_samples.jsonl` shape of hermes-agent). */
export interface ShareGptEntry {
  conversations: ShareGptTurn[];
  model: string;
  session_id: string;
  /** The last prompt of the session ended normally (`end_turn`). */
  completed: boolean;
  /** ISO time of the log header, so exporting twice gives the same bytes. */
  timestamp: string;
}

function textOf(content: readonly Content[], separator: string): string {
  return content
    .filter((c): c is Extract<Content, { type: "text" }> => c.type === "text")
    .map((c) => c.text)
    .join(separator);
}

function isoOf(ms: number): string {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString();
}

function toolResponse(message: Extract<Message, { role: "tool" }>, names: Map<string, string>): string {
  const body: Record<string, unknown> = {
    tool_call_id: message.toolCallId,
    name: names.get(message.toolCallId) ?? "",
    content: textOf(message.content, "\n"),
  };
  if (message.isError) body.is_error = true;
  return `<tool_response>${JSON.stringify(body)}</tool_response>`;
}

/**
 * ShareGPT view: `system` (when the log recorded it), `human` (context blocks and text, as the
 * model saw them), `gpt` (text plus `<tool_call>` blocks) and `tool` (consecutive results merged,
 * one `<tool_response>` each). Opaque provider blocks such as thinking are dropped.
 */
export function toShareGpt(replay: ReplayResult): ShareGptEntry {
  const conversations: ShareGptTurn[] = [];
  const names = new Map<string, string>();
  if (typeof replay.header.system === "string" && replay.header.system !== "") {
    conversations.push({ from: "system", value: replay.header.system });
  }

  let toolBatch: string[] = [];
  const flushTools = (): void => {
    if (toolBatch.length > 0) conversations.push({ from: "tool", value: toolBatch.join("\n") });
    toolBatch = [];
  };

  for (const m of replay.messages) {
    if (m.role === "tool") {
      toolBatch.push(toolResponse(m, names));
      continue;
    }
    flushTools();
    if (m.role === "user") {
      conversations.push({ from: "human", value: textOf(m.content, "\n\n") });
      continue;
    }
    const parts: string[] = [];
    const text = textOf(m.content, "");
    if (text !== "") parts.push(text);
    for (const c of m.content) {
      if (c.type !== "tool_call") continue;
      names.set(c.id, c.name);
      parts.push(`<tool_call>${JSON.stringify({ name: c.name, arguments: c.args })}</tool_call>`);
    }
    conversations.push({ from: "gpt", value: parts.join("\n") });
  }
  flushTools();

  return {
    conversations,
    model: replay.header.model,
    session_id: replay.header.id,
    completed: replay.lastReason === "end_turn",
    timestamp: isoOf(replay.header.createdAt),
  };
}

/** The replayed `Message[]` with the session's identity, as one JSON-ready document. */
export function toMessagesDocument(replay: ReplayResult): {
  session_id: string;
  model: string;
  system?: string;
  messages: Message[];
} {
  return {
    session_id: replay.header.id,
    model: replay.header.model,
    ...(typeof replay.header.system === "string" ? { system: replay.header.system } : {}),
    messages: replay.messages,
  };
}
