// Context window breakdown report (F1-14 / `/context`). Pure estimation, optionally calibrated
// to the provider's most recent reported usage.

import type { Message, ToolSpec, Usage } from "../llm/types";
import { contextTokens } from "./usage";

export interface ContextReportRow {
  label: string;
  tokens: number;
  hint?: string;
}

export interface ContextReport {
  total: number;
  window?: number;
  calibrated: boolean;
  rows: ContextReportRow[];
}

function approxTokens(chars: number): number {
  return Math.max(0, Math.round(chars / 4));
}

function messageTextLen(message: Message): number {
  let len = 0;
  for (const c of message.content) {
    if (c.type === "text") len += c.text.length;
    else if (c.type === "thinking") len += c.text.length;
    else if (c.type === "tool_call") len += c.name.length + JSON.stringify(c.args ?? {}).length;
    else if (c.type === "image") len += 1200; // rough placeholder token budget in chars
  }
  return len;
}

/** A memory provider's block, whatever the provider: `<memory…>`, `<name-context>` or `<name-recall>`. */
const MEMORY_BLOCK = /^<(?:memory\b|[\w-]{1,64}-(?:context|recall)[\s>])/;

function classifyUserBlock(text: string): "instructions" | "skills" | "memory" | "environment" | "user" {
  const head = text.trimStart();
  if (head.startsWith("<project_instructions") || head.startsWith("<instructions")) return "instructions";
  if (head.startsWith("<skills")) return "skills";
  if (head.startsWith("<environment")) return "environment";
  if (MEMORY_BLOCK.test(head)) return "memory";
  return "user";
}

export function contextReport(input: {
  system: string;
  tools: readonly ToolSpec[];
  messages: readonly Message[];
  lastUsage?: Usage;
  window?: number;
}): ContextReport {
  const buckets = {
    system: approxTokens(input.system.length),
    tools: approxTokens(JSON.stringify(input.tools).length),
    instructions: 0,
    skills: 0,
    memory: 0,
    environment: 0,
    user: 0,
    assistant: 0,
    toolResults: 0,
  };

  for (const m of input.messages) {
    if (m.role === "tool") {
      buckets.toolResults += approxTokens(messageTextLen(m));
    } else if (m.role === "assistant") {
      buckets.assistant += approxTokens(messageTextLen(m));
    } else {
      for (const c of m.content) {
        if (c.type === "text") {
          const cat = classifyUserBlock(c.text);
          buckets[cat] += approxTokens(c.text.length);
        } else if (c.type === "image") {
          buckets.user += 300;
        }
      }
    }
  }

  const rawRows: ContextReportRow[] = [
    { label: "system prompt", tokens: buckets.system },
    { label: "tool schemas", tokens: buckets.tools, hint: "reduce active tools or enable [mcp] deferred" },
    { label: "instructions", tokens: buckets.instructions },
    { label: "skills index", tokens: buckets.skills },
    { label: "memory", tokens: buckets.memory },
    { label: "environment", tokens: buckets.environment },
    { label: "user messages", tokens: buckets.user, hint: "use /compact to summarize older turns" },
    { label: "assistant turns", tokens: buckets.assistant, hint: "use /compact to summarize older turns" },
    { label: "tool results", tokens: buckets.toolResults, hint: "use /compact or read smaller ranges" },
  ].filter((r) => r.tokens > 0);

  const estTotal = rawRows.reduce((s, r) => s + r.tokens, 0);
  const measured = input.lastUsage ? contextTokens(input.lastUsage) : 0;
  let rows = rawRows;
  let calibrated = false;
  if (measured > 0 && estTotal > 0) {
    calibrated = true;
    const scale = measured / estTotal;
    rows = rawRows.map((r) => ({ ...r, tokens: Math.round(r.tokens * scale) }));
    const scaledSum = rows.reduce((s, r) => s + r.tokens, 0);
    const diff = measured - scaledSum;
    if (diff !== 0 && rows.length > 0) {
      // Absorb rounding delta on the largest bucket so row sum equals total exactly.
      let maxIdx = 0;
      for (let i = 1; i < rows.length; i++) {
        if (rows[i]!.tokens > rows[maxIdx]!.tokens) maxIdx = i;
      }
      rows[maxIdx] = { ...rows[maxIdx]!, tokens: Math.max(0, rows[maxIdx]!.tokens + diff) };
    }
  }
  const total = rows.reduce((s, r) => s + r.tokens, 0);
  return {
    total,
    ...(input.window !== undefined ? { window: input.window } : {}),
    calibrated,
    rows,
  };
}
