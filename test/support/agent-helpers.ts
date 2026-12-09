import { Agent, type AgentEvent, type AgentOptions, type Tool, type ToolResult } from "../../src/core";
import { createMemorySink, type MemorySink, type SessionEntry } from "../../src/core";
import type { Message } from "../../src/llm/types";
import { FakeLlmClient, type Turn } from "./fake-llm";

export interface Harness {
  agent: Agent;
  llm: FakeLlmClient;
  sink: MemorySink;
  events: AgentEvent[];
  errors: unknown[];
}

/** Builds an Agent over a scripted fake LLM with a memory sink and a deterministic clock. */
export function makeAgent(turns: Turn[], overrides: Partial<AgentOptions> = {}): Harness {
  const llm = new FakeLlmClient(turns);
  const sink = createMemorySink();
  const errors: unknown[] = [];
  let clock = 1000;
  const agent = new Agent({
    llm,
    model: "fake-model",
    system: "You are a test.",
    tools: [],
    sessionId: "sess-1",
    cwd: "/work",
    maxTokens: 1024,
    sink,
    now: () => clock++,
    onInternalError: (e) => errors.push(e),
    ...overrides,
  });
  const events: AgentEvent[] = [];
  agent.subscribe((e) => {
    events.push(e);
  });
  return { agent, llm, sink, events, errors };
}

export function textTool(name: string, run: (args: unknown) => string | Promise<string>): Tool {
  return {
    name,
    description: `tool ${name}`,
    parameters: { type: "object" },
    async execute(_id, params) {
      return { content: [{ type: "text", text: await run(params) }] };
    },
  };
}

export function toolWith(name: string, execute: Tool["execute"], extra: Partial<Tool> = {}): Tool {
  return { name, description: `tool ${name}`, parameters: { type: "object" }, execute, ...extra };
}

export function ok(text: string, extra: Partial<ToolResult> = {}): ToolResult {
  return { content: [{ type: "text", text }], ...extra };
}

export function entriesOfType(entries: SessionEntry[], type: string): SessionEntry[] {
  return entries.filter((e) => e.type === type);
}

export function textOfMessage(m: Message | undefined): string {
  if (!m) return "";
  return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

export function roles(messages: readonly Message[]): string[] {
  return messages.map((m) => m.role);
}
