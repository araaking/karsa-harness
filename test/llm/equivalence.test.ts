import { describe, expect, test } from "bun:test";
import { createAnthropicClient } from "../../src/llm/anthropic";
import { createOpenAiCompatClient } from "../../src/llm/openai-compat";
import { collect, fakeFetch, fakeSleep, fixtureResponse } from "./helpers";

// The same content, in each provider's wire format, must give the same StreamEvent sequence.
import type { StreamEvent } from "../../src/llm/types";

/** Opaque provider blocks (thinking) are provider specific by design: compare everything else. */
function strip(events: StreamEvent[]): StreamEvent[] {
  return events.map((e) =>
    e.type === "done" ? { ...e, message: { ...e.message, content: e.message.content.filter((c) => c.type !== "opaque") } } : e,
  );
}

const PAIRS: Array<[string, string, string]> = [
  ["text with cached usage", "openai-text.sse", "anthropic-text.sse"],
  ["text then one tool call", "openai-tool-one.sse", "anthropic-tool-one.sse"],
  ["two tool calls", "openai-tool-two.sse", "anthropic-tool-two.sse"],
  ["output limit", "openai-length.sse", "anthropic-max-tokens.sse"],
  ["invalid tool arguments", "openai-bad-args.sse", "anthropic-bad-args.sse"],
  ["reasoning / thinking ignored", "openai-reasoning.sse", "anthropic-thinking.sse"],
];

describe("both adapters produce equivalent event sequences", () => {
  for (const [name, openai, anthropic] of PAIRS) {
    test(name, async () => {
      const o = fakeFetch(() => fixtureResponse(openai));
      const a = fakeFetch(() => fixtureResponse(anthropic));
      const oc = createOpenAiCompatClient({ baseUrl: "https://o.test/v1", apiKey: "k", fetch: o.fetch, sleep: fakeSleep().sleep });
      const ac = createAnthropicClient({ apiKey: "k", fetch: a.fetch, sleep: fakeSleep().sleep });
      const oe = await collect(oc);
      const ae = await collect(ac);
      expect(oe.at(-1)?.type).toBe("done");
      expect(strip(ae)).toEqual(strip(oe));
    });
  }
});
