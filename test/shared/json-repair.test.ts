// F1-08: narrow repairs of minor JSON defects, never of truncated input.

import { describe, expect, test } from "bun:test";
import { createAnthropicClient } from "../../src/llm/anthropic";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import type { LlmClient, StreamEvent } from "../../src/llm/types";
import { parseLenientJson } from "../../src/shared/json-repair";
import { collect, fakeFetch, fakeSleep, sseResponse } from "../llm/helpers";

describe("parseLenientJson", () => {
  test("repairs trailing commas, raw control characters and a code fence", () => {
    expect(parseLenientJson('{"a":[1,2,],}')).toEqual({ value: { a: [1, 2] }, repairs: ["trailing_comma"] });
    expect(parseLenientJson('{"a":"x\ny\tz"}')).toEqual({ value: { a: "x\ny\tz" }, repairs: ["control_chars"] });
    expect(parseLenientJson('```json\n{"a":1}\n```')).toEqual({ value: { a: 1 }, repairs: ["code_fence"] });
  });

  test("leaves commas and brackets inside strings alone", () => {
    expect(parseLenientJson('{"a":",}",}')!.value).toEqual({ a: ",}" });
  });

  test("never completes truncated input: every cut-off prefix is refused", () => {
    for (const full of ['{"a":[1,2,],"b":"x\ny",}', '```json\n{"a":"b",}\n```', '{"path":"a","content":"line\tz","n":[{"k":1,},],}']) {
      for (let i = 1; i < full.length; i++) {
        const prefix = full.slice(0, i);
        expect(parseLenientJson(prefix)).toBeUndefined();
      }
    }
  });
});

const done = (events: StreamEvent[]) => events.at(-1) as Extract<StreamEvent, { type: "done" }>;
const sse = (events: unknown[], named: boolean) =>
  events.map((e) => `${named ? `event: ${(e as { type: string }).type}\n` : ""}data: ${JSON.stringify(e)}\n\n`).join("") +
  (named ? "" : "data: [DONE]\n\n");

const anthropic = (args: string): LlmClient =>
  createAnthropicClient({
    apiKey: "k",
    sleep: fakeSleep().sleep,
    fetch: fakeFetch(() =>
      sseResponse([
        sse(
          [
            { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } },
            { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "read", input: {} } },
            { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: args } },
            { type: "content_block_stop", index: 0 },
            { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
            { type: "message_stop" },
          ],
          true,
        ),
      ]),
    ).fetch,
  });

const openai = (args: string): LlmClient =>
  createOpenAiCompatClient({
    baseUrl: "https://api.example.test/v1/",
    apiKey: "k",
    sleep: fakeSleep().sleep,
    fetch: fakeFetch(() =>
      sseResponse([
        sse(
          [
            { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: args } }] } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 2 } },
          ],
          false,
        ),
      ]),
    ).fetch,
  });

describe("tool arguments through the adapters", () => {
  for (const [name, client] of [
    ["anthropic", anthropic],
    ["openai-compat", openai],
  ] as const) {
    test(`${name}: a trailing comma is repaired, cut-off arguments stay an error`, async () => {
      const fixed = done(await collect(client('{"path":"a",}'))).message.content[0];
      expect(fixed).toMatchObject({ type: "tool_call", args: { path: "a" } });
      expect(fixed).not.toHaveProperty("argsError");
      const cut = done(await collect(client('{"path":"a'))).message.content[0] as { args: unknown; argsError?: string };
      expect(cut.args).toEqual({});
      expect(cut.argsError).toContain("Invalid JSON");
    });
  }
});
