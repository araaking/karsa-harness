// Prompt-cache correctness (BUG-02 / P0-2): the ephemeral status line must never be part of the
// cached prefix. Two consecutive requests of a real Agent over the Anthropic adapter (fake fetch)
// must share an identical prefix up to the cache breakpoint of the earlier request.
import { describe, expect, test } from "bun:test";
import { Agent, createMemorySink } from "../../src/core";
import { createAnthropicClient } from "../../src/llm/anthropic";
import type { Tool } from "../../src/core";
import { fakeFetch, fakeSleep, fixtureResponse, type RecordedCall } from "./helpers";

type WireBlock = Record<string, any>;
type WireMsg = { role: string; content: WireBlock[] };

function stripCacheControl<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => stripCacheControl(x)) as T;
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) if (k !== "cache_control") out[k] = stripCacheControl(val);
    return out as T;
  }
  return v;
}

/** Flat (role, block) sequence of the wire messages: the unit Anthropic's cache prefix is built from. */
function flatten(messages: WireMsg[]): { role: string; block: WireBlock }[] {
  return messages.flatMap((m) => m.content.map((block) => ({ role: m.role, block })));
}

/** Index in the flat sequence of the last block carrying an explicit breakpoint, or -1. */
function breakpointIndex(messages: WireMsg[]): number {
  const flat = flatten(messages);
  let k = -1;
  flat.forEach((f, i) => {
    if (f.block.cache_control !== undefined) k = i;
  });
  return k;
}

const echo: Tool = {
  name: "echo",
  description: "echo",
  parameters: { type: "object", properties: { x: { type: "string" } } },
  async execute() {
    return { content: [{ type: "text", text: "echoed" }] };
  },
};

async function twoRequests(): Promise<RecordedCall[]> {
  const f = fakeFetch(
    () => fixtureResponse("anthropic-tool-one.sse"),
    () => fixtureResponse("anthropic-text.sse"),
    () => fixtureResponse("anthropic-text.sse"),
    () => fixtureResponse("anthropic-text.sse"),
  );
  const llm = createAnthropicClient({ apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
  const agent = new Agent({
    llm,
    model: "claude-sonnet-5-5",
    system: "SYS",
    tools: [{ ...echo, name: "read" }],
    sessionId: "s",
    cwd: "/w",
    sink: createMemorySink(),
    limits: { maxTurns: 50, contextWindow: 200_000 },
  });
  await agent.prompt("first question");
  await agent.prompt("second question");
  return f.calls;
}

describe("prompt-cache prefix stability (Anthropic)", () => {
  test("request N's cached prefix is byte-identical in request N+1 and excludes the status line", async () => {
    const calls = await twoRequests();
    expect(calls.length).toBeGreaterThanOrEqual(3);
    // Request index 1 is the first one that carries a status line (usage of call 0 is known).
    for (let n = 1; n + 1 < calls.length; n++) {
      const a = calls[n]!.body;
      const b = calls[n + 1]!.body;
      const k = breakpointIndex(a.messages);
      expect(k).toBeGreaterThanOrEqual(0); // an explicit breakpoint on a real block
      expect("cache_control" in a).toBe(false); // no top-level auto breakpoint when a trailer rides along
      const flatA = flatten(a.messages);
      const flatB = flatten(b.messages);
      // The trailer is the last block of the last message and sits AFTER the breakpoint.
      expect(flatA.at(-1)!.block.text).toContain("[karsa status:");
      expect(k).toBeLessThan(flatA.length - 1);
      const prefixA = stripCacheControl(flatA.slice(0, k + 1));
      expect(JSON.stringify(prefixA)).not.toContain("karsa status");
      expect(prefixA).toEqual(stripCacheControl(flatB.slice(0, k + 1)));
      expect(stripCacheControl(a.tools)).toEqual(stripCacheControl(b.tools));
      expect(stripCacheControl(a.system)).toEqual(stripCacheControl(b.system));
    }
  });

  test("never more than 4 cache breakpoints in a request", async () => {
    const calls = await twoRequests();
    for (const c of calls) {
      const count = (JSON.stringify(c.body).match(/"cache_control"/g) ?? []).length;
      expect(count).toBeLessThanOrEqual(4);
    }
  });
});

describe("pruning keeps the cache prefix stable (P1-6)", () => {
  test("over 10 consecutive calls the sent prefix changes at most once per chunk of pruned history", async () => {
    let n = 0;
    const big: Tool = {
      ...echo,
      name: "read",
      async execute() {
        n++;
        return { content: [{ type: "text", text: `${n}:${"y".repeat(20000)}` }] };
      },
    };
    const steps = Array.from({ length: 12 }, (_, i) => () => fixtureResponse(i % 2 === 0 ? "anthropic-tool-one.sse" : "anthropic-text.sse"));
    const f = fakeFetch(...steps);
    const llm = createAnthropicClient({ apiKey: "k", fetch: f.fetch, sleep: fakeSleep().sleep });
    const agent = new Agent({
      llm,
      model: "claude-sonnet-5-5",
      system: "SYS",
      tools: [big],
      sessionId: "s",
      cwd: "/w",
      sink: createMemorySink(),
      limits: { maxTurns: 50, contextWindow: 200_000 },
    });
    for (let i = 0; i < 6; i++) await agent.prompt(`question ${i}`);
    const calls = f.calls.slice(0, 12);
    expect(calls.length).toBeGreaterThanOrEqual(10);
    let changes = 0;
    let pruned = 0;
    for (let i = 0; i + 1 < calls.length; i++) {
      const a = stripCacheControl(flatten(calls[i]!.body.messages));
      const b = stripCacheControl(flatten(calls[i + 1]!.body.messages));
      const prefixA = a.slice(0, -1); // the last block carries the per-turn status line (after the breakpoint)
      if (JSON.stringify(prefixA) !== JSON.stringify(b.slice(0, prefixA.length))) changes++;
    }
    for (const c of calls) if (JSON.stringify(c.body.messages).includes("trimmed to fit")) pruned++;
    expect(pruned).toBeGreaterThan(0); // pruning really happened in this scenario
    // The history here is ~30k estimated tokens, i.e. under 4 chunks of 8000: a prefix change needs a chunk step.
    expect(changes).toBeLessThanOrEqual(4);
    expect(changes).toBeLessThan(calls.length - 1);
  });
});
