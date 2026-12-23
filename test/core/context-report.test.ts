// F1-14 and the review finding on memory blocks.

import { describe, expect, test } from "bun:test";
import { contextReport } from "../../src/core";
import type { Message } from "../../src/llm/types";

const user = (...texts: string[]): Message => ({ role: "user", content: texts.map((text) => ({ type: "text", text })) });
const block = (tag: string) => `<${tag}>\n${"m".repeat(400)}\n</${tag.split(" ")[0]}>`;

const input = {
  system: "s".repeat(400),
  tools: [{ name: "read", description: "Read", parameters: { type: "object" } }],
  messages: [
    user(block("environment"), block('project_instructions path="A"'), block("skills"), "hello"),
    user(block("memory-context"), block("acme-context"), block("acme-recall"), "next"),
    { role: "assistant" as const, content: [{ type: "text" as const, text: "a".repeat(400) }] },
    { role: "tool" as const, toolCallId: "c", content: [{ type: "text" as const, text: "t".repeat(400) }] },
  ],
};

const tokens = (r: ReturnType<typeof contextReport>, label: string) => r.rows.find((row) => row.label === label)?.tokens ?? 0;

describe("context report (F1-14)", () => {
  test("memory blocks, under any provider's tag, count as memory and not as user messages", () => {
    const r = contextReport(input);
    expect(tokens(r, "memory")).toBeGreaterThan(300);
    expect(tokens(r, "user messages")).toBeLessThan(10);
  });

  test("tool schemas, history and instructions are separate rows that add up to the total", () => {
    const r = contextReport(input);
    for (const label of ["system prompt", "tool schemas", "instructions", "skills index", "memory", "environment", "assistant turns", "tool results"]) {
      expect(tokens(r, label)).toBeGreaterThan(0);
    }
    expect(r.rows.reduce((s, row) => s + row.tokens, 0)).toBe(r.total);
    expect(r.calibrated).toBe(false);
  });

  test("calibrated to the last reported usage, rows still add up", () => {
    const r = contextReport({ ...input, lastUsage: { input: 100, output: 9, cacheRead: 5000, cacheWrite: 7 }, window: 100_000 });
    expect(r.total).toBe(5107);
    expect(r.rows.reduce((s, row) => s + row.tokens, 0)).toBe(5107);
    expect(r).toMatchObject({ calibrated: true, window: 100_000 });
  });
});
