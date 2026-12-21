import { describe, expect, test } from "bun:test";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import type { LlmRequest, Message, StreamEvent } from "../../src/llm/types";
import { sseResponse } from "./helpers";

const chunk = (delta: object, finish?: string) => `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish ?? null }] })}\n\n`;

async function turn(baseUrl: string, field: "reasoning_content" | "reasoning") {
  const bodies: { messages: Record<string, unknown>[] }[] = [];
  const client = createOpenAiCompatClient({
    baseUrl,
    apiKey: "k",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(init.body!));
      return sseResponse([chunk({ [field]: "because" }), chunk({ content: "hi" }, "stop"), "data: [DONE]\n\n"]);
    },
  });
  const request: LlmRequest = { model: "m", system: "", messages: [{ role: "user", content: [{ type: "text", text: "q" }] }], tools: [] };
  const run = async (messages: Message[]) => {
    const events: StreamEvent[] = [];
    for await (const ev of client.stream({ ...request, messages }, new AbortController().signal)) events.push(ev);
    const done = events.find((e) => e.type === "done");
    if (done?.type !== "done") throw new Error("no done event");
    return done.message;
  };
  const first = await run(request.messages);
  await run([...request.messages, first]);
  return bodies[1]!.messages[1]!;
}

describe("DeepSeek thinking mode", () => {
  test("reasoning_content is sent back to DeepSeek", async () => {
    expect(await turn("https://api.deepseek.com/v1", "reasoning_content")).toEqual({ role: "assistant", content: "hi", reasoning_content: "because" });
  });

  test("no other server gets it, and neither does the `reasoning` field", async () => {
    expect(await turn("https://api.openai.com/v1", "reasoning_content")).toEqual({ role: "assistant", content: "hi" });
    expect(await turn("https://api.deepseek.com", "reasoning")).toEqual({ role: "assistant", content: "hi" });
  });
});
