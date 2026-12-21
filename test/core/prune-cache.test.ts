import { describe, expect, test } from "bun:test";
import { DEFAULT_PRUNE_SETTINGS, planPrune } from "../../src/core/prune";
import { toWireMessages, withTrailer } from "../../src/llm/anthropic";
import type { Message } from "../../src/llm/types";

// Anthropic's prefix cache (https://platform.claude.com/docs/en/build-with-claude/prompt-caching):
// an entry is written at each breakpoint only, and each breakpoint looks back at most 20 positions
// for an earlier entry. A read costs 0.1x the input price, a write 1.25x.
const LOOKBACK = 20;

function rng(seed: number): () => number {
  let s = seed;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

/** Input cost of a 150-turn session in input-token units, plus the breakpoint count of the busiest request. */
function simulate(window: number, prune: boolean): { cost: number; breakpoints: number } {
  const rand = rng(7);
  const history: Message[] = [{ role: "user", content: [{ type: "text", text: "do the task ".repeat(50) }] }];
  const entries = new Set<string>();
  let cost = 0;
  let breakpoints = 0;
  for (let t = 0; t < 150; t++) {
    const plan = planPrune(history, { ...DEFAULT_PRUNE_SETTINGS, enabled: prune }, { contextWindow: window, overheadTokens: 8_000 });
    const wire = withTrailer(toWireMessages(plan.messages, plan.anchors), "status", true);
    const hashes: string[] = [];
    const sizes: number[] = [];
    const marks: number[] = [];
    let hash = 0n;
    let size = 0;
    for (const m of wire) {
      for (const block of m.content) {
        const { cache_control, ...plain } = block;
        const text = `${m.role}:${JSON.stringify(plain)}`;
        hash = BigInt(Bun.hash(text, hash));
        size += text.length / 4;
        if (cache_control) marks.push(hashes.length);
        hashes.push(`${hashes.length}:${hash}`);
        sizes.push(size);
      }
    }
    let hit = -1;
    for (const mark of marks) {
      for (let p = mark; p >= 0 && mark - p < LOOKBACK; p--) {
        if (!entries.has(hashes[p]!)) continue;
        hit = Math.max(hit, p);
        break;
      }
    }
    const end = marks.at(-1)!;
    const read = hit >= 0 ? sizes[hit]! : 0;
    cost += read * 0.1 + (sizes[end]! - read) * 1.25 + (size - sizes[end]!);
    for (const mark of marks) entries.add(hashes[mark]!);
    breakpoints = Math.max(breakpoints, marks.length);

    const len = rand() < 0.35 ? 5_000 + Math.floor(rand() * 9_000) : 300 + Math.floor(rand() * 2_500);
    history.push({
      role: "assistant",
      content: [
        { type: "thinking", text: "thinking ".repeat(40), signature: `sig${t}` },
        { type: "text", text: `Step ${t}` },
        { type: "tool_call", id: `c${t}`, name: "read", args: { path: `/src/f${t}.ts` } },
      ],
    });
    history.push({ role: "tool", toolCallId: `c${t}`, content: [{ type: "text", text: `f${t} ${"abcdefghij\n".repeat(Math.ceil(len / 11))}` }] });
  }
  return { cost, breakpoints };
}

describe("pruning and the Anthropic prompt cache", () => {
  test("costs less than not pruning on a 200k window", () => {
    expect(simulate(200_000, true).cost).toBeLessThan(simulate(200_000, false).cost);
  });

  test("costs at most 10% more than not pruning on a 1M window", () => {
    expect(simulate(1_000_000, true).cost).toBeLessThanOrEqual(simulate(1_000_000, false).cost * 1.1);
  });

  test("leaves the system block its slot: at most 3 message breakpoints", () => {
    expect(simulate(200_000, true).breakpoints).toBe(3);
  });
});
