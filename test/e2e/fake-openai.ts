// A scripted fake of the OpenAI Chat Completions streaming endpoint, for end-to-end tests.
// Each test gives it a list of responses; it records every request body and serves the next
// response for each request. It never talks to a real provider and listens on 127.0.0.1 only.

export interface ScriptedToolCall {
  id: string;
  name: string;
  /** Arguments as an object (sent as JSON) or as an already serialised string. */
  args: Record<string, unknown> | string;
}

export interface ScriptedResponse {
  /** Accept the request and never answer (until the client gives up). */
  hang?: boolean;
  /** Streamed as several text deltas. */
  text?: string;
  toolCalls?: ScriptedToolCall[];
  /** `stop` by default, `tool_calls` when there are tool calls. */
  finishReason?: string;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: ChatRequestBody;
}

export interface WireMessage {
  role: string;
  content?: string | null;
  tool_call_id?: string;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}

export interface ChatRequestBody {
  model: string;
  messages: WireMessage[];
  tools?: { type: string; function: { name: string; description: string; parameters: unknown } }[];
  stream?: boolean;
  [key: string]: unknown;
}

export interface FakeOpenAi {
  /** `http://127.0.0.1:<port>/v1`, for `base_url`. */
  baseUrl: string;
  requests: RecordedRequest[];
  /** How many scripted responses have not been served yet. */
  remaining(): number;
  stop(): Promise<void>;
}

/** Splits into pieces of `size` code points, so a multi-byte character is never cut. */
function pieces(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(""));
  return out;
}

function sse(chunks: unknown[]): string {
  return `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
}

/** The full SSE body for one scripted response. */
export function renderResponse(r: ScriptedResponse, n: number): string {
  const base = { id: `chatcmpl-fake-${n}`, object: "chat.completion.chunk", created: 1_700_000_000, model: "fake-model" };
  const chunks: unknown[] = [{ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }];
  if (r.text) {
    for (const part of pieces(r.text, 7)) {
      chunks.push({ ...base, choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
    }
  }
  (r.toolCalls ?? []).forEach((call, index) => {
    const args = typeof call.args === "string" ? call.args : JSON.stringify(call.args);
    chunks.push({
      ...base,
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index, id: call.id, type: "function", function: { name: call.name, arguments: "" } }] },
          finish_reason: null,
        },
      ],
    });
    for (const part of pieces(args, 9)) {
      chunks.push({
        ...base,
        choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: part } }] }, finish_reason: null }],
      });
    }
  });
  const finish = r.finishReason ?? ((r.toolCalls?.length ?? 0) > 0 ? "tool_calls" : "stop");
  chunks.push({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  const usage = r.usage ?? { prompt_tokens: 100 * n, completion_tokens: 20 };
  chunks.push({ ...base, choices: [], usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens } });
  return sse(chunks);
}

export function startFakeOpenAi(script: ScriptedResponse[]): FakeOpenAi {
  const requests: RecordedRequest[] = [];
  let served = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
        return new Response(JSON.stringify({ error: { message: `fake server: no route for ${req.method} ${url.pathname}` } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        });
      }
      const headers: Record<string, string> = {};
      req.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      const body = (await req.json()) as ChatRequestBody;
      requests.push({ method: req.method, path: url.pathname, headers, body });
      const next = script[served++];
      if (!next) {
        // 400 (not 5xx) so the client does not wait and retry.
        return new Response(JSON.stringify({ error: { message: "fake server: no scripted response left" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      if (next.hang) {
        return new Promise<Response>((resolve) => {
          req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true });
        });
      }
      return new Response(renderResponse(next, served), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    requests,
    remaining: () => script.length - served,
    stop: async () => {
      await server.stop(true);
    },
  };
}

/** The `tool` message that answers `toolCallId`, as text. */
export function toolResultText(body: ChatRequestBody, toolCallId: string): string | undefined {
  const m = body.messages.find((x) => x.role === "tool" && x.tool_call_id === toolCallId);
  return m === undefined ? undefined : (m.content ?? "");
}
