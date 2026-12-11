import { join } from "node:path";
import type { FetchFn, FetchInit, SleepFn } from "../../src/llm/http";
import type { LlmClient, LlmRequest, StreamEvent } from "../../src/llm/types";

const FIXTURE_DIR = join(import.meta.dir, "..", "fixtures", "llm");
const enc = new TextEncoder();

export async function fixture(name: string): Promise<string> {
  return Bun.file(join(FIXTURE_DIR, name)).text();
}

/** Splits text into byte chunks of `size` (may cut inside a multi-byte character). */
export function byteChunks(text: string, size: number): Uint8Array[] {
  const bytes = enc.encode(text);
  const out: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size));
  return out;
}

export function sseResponse(chunks: Array<string | Uint8Array>, init: { status?: number } = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(typeof c === "string" ? enc.encode(c) : c);
      controller.close();
    },
  });
  return new Response(stream, { status: init.status ?? 200, headers: { "content-type": "text/event-stream" } });
}

export async function fixtureResponse(name: string, chunkSize?: number): Promise<Response> {
  const text = await fixture(name);
  return sseResponse(chunkSize ? byteChunks(text, chunkSize) : [text]);
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** One chunk, then the stream stays open until cancelled (a server that stalls mid-answer). */
export function hangingResponse(firstChunk: string): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(firstChunk));
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** One chunk, then a connection error. */
export function brokenResponse(firstChunk: string): Response {
  let sent = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(enc.encode(firstChunk));
      } else {
        controller.error(new Error("socket hang up"));
      }
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

export type Step = (() => Response | Promise<Response>) | Error;

export interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, any>;
  signal: AbortSignal;
}

/** Fake fetch: plays the steps in order (the last one repeats) and records every call. */
export function fakeFetch(...steps: Step[]): { fetch: FetchFn; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetch: FetchFn = async (url: string, init: FetchInit) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body ?? "{}"), signal: init.signal });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)]!;
    if (step instanceof Error) throw step;
    return step();
  };
  return { fetch, calls };
}

export function fakeSleep(): { sleep: SleepFn; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    sleep: async (ms) => {
      delays.push(ms);
    },
  };
}

export const REQUEST: LlmRequest = {
  model: "test-model",
  system: "You are a test.",
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  tools: [],
  maxTokens: 1000,
};

export async function collect(client: LlmClient, request: LlmRequest = REQUEST, signal?: AbortSignal): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const e of client.stream(request, signal ?? new AbortController().signal)) events.push(e);
  return events;
}

export const READ_TOOL = {
  name: "read",
  description: "Read a file",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
};
export const GREP_TOOL = {
  name: "grep",
  description: "Search files",
  parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
};
