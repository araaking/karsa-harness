// Shared helpers of the sub-agent tests: a scripted model that answers by who is asking (the parent
// or a child), so concurrent children get deterministic turns.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createSessionHost, type HostTransport, type SessionHost } from "../../src/cli/session/session-host";
import type { LlmRequest, StreamEvent } from "../../src/llm/types";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { sessionFolder, type Harness, type Sandbox } from "./helpers";

export const call = (id: string, name: string, args: unknown): StreamEvent[] => toolCallTurn([{ id, name, args }]);

/** The text of the first user message: a child's is exactly its task. */
export const taskOf = (req: LlmRequest): string =>
  (req.messages.find((m) => m.role === "user")?.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");

/** How many turns the model has already had in this conversation. */
export const turnsSoFar = (req: LlmRequest): number => req.messages.filter((m) => m.role === "assistant").length;

export const isChild = (req: LlmRequest): boolean => !req.tools.some((t) => t.name === "subagent");

async function* play(events: StreamEvent[]): AsyncGenerator<StreamEvent> {
  for (const ev of events) {
    await Promise.resolve();
    yield ev;
  }
}

/** `n` turns that all ask `answer` what to say. */
export function routed(
  answer: (req: LlmRequest, signal: AbortSignal) => StreamEvent[] | AsyncIterable<StreamEvent>,
  n = 40,
): Turn[] {
  const turn: Turn = (req, signal) => {
    const out = answer(req, signal);
    return Array.isArray(out) ? play(out) : out;
  };
  return Array.from({ length: n }, () => turn);
}

/** The usual two-level script: the parent makes `parentCalls`, one per turn; children follow `child`. */
export function script(
  parentCalls: StreamEvent[][],
  child: (req: LlmRequest, signal: AbortSignal) => StreamEvent[] | AsyncIterable<StreamEvent>,
): Turn[] {
  return routed((req, signal) => {
    if (isChild(req)) return child(req, signal);
    return parentCalls[turnsSoFar(req)] ?? textReply("parent done");
  });
}

/** Text of the result the model got for tool call `id` (the last request that carries it). */
export function resultOf(h: Harness, id: string): string {
  for (const req of [...h.llm.requests].reverse()) {
    for (const m of req.messages) {
      if (m.role === "tool" && m.toolCallId === id) return m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    }
  }
  throw new Error(`no result for tool call ${id}`);
}

export function errorOf(h: Harness, id: string): boolean {
  for (const req of [...h.llm.requests].reverse()) {
    for (const m of req.messages) if (m.role === "tool" && m.toolCallId === id) return m.isError === true;
  }
  throw new Error(`no result for tool call ${id}`);
}

export function transcripts(sb: Sandbox): { id: string; path: string; text: string }[] {
  const dir = join(sessionFolder(sb), "subagents");
  return readdirSync(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .sort()
    .map((n) => ({ id: n.replace(/\.jsonl$/, ""), path: join(dir, n), text: readFileSync(join(dir, n), "utf8") }));
}

export async function openHost(
  h: Harness,
  transport: Partial<HostTransport> = {},
  session: Partial<Parameters<typeof createSessionHost>[0]["session"]> = {},
): Promise<{ host: SessionHost; warnings: string[] }> {
  const warnings: string[] = [];
  const loaded = await loadCliConfig(h.deps);
  const host = await createSessionHost({
    deps: h.deps,
    loaded,
    session: { mode: transport.ask ? "interactive" : "unattended", allow: [], allowAll: false, ...session },
    transport: { notice: () => {}, warn: (m) => void warnings.push(m), ...transport },
    features: { checkpoints: false, review: false, steering: true },
  });
  return { host, warnings };
}
