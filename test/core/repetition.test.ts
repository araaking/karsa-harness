// F1-06 and the review finding on JSON tool arguments and long rows.

import { describe, expect, test } from "bun:test";
import { createRepetitionDetector } from "../../src/core";
import { entriesOfType, makeAgent } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";
import type { StreamEvent } from "../../src/llm/types";

const lines = (period: number, times: number) =>
  Array.from({ length: period * times }, (_, i) => `line ${i % period}`).join("\n") + "\n";

describe("repetition detector", () => {
  test("cycles of period 1 and 8 are detected", () => {
    expect(createRepetitionDetector().push("text", lines(1, 16))).toBe("repeat");
    expect(createRepetitionDetector().push("thinking", lines(8, 16))).toBe("repeat");
  });

  test("similar but not exact rows are not", () => {
    const table = Array.from({ length: 64 }, (_, i) => `| row ${i} | ok |`).join("\n") + "\n";
    const code = Array.from({ length: 64 }, (_, i) => `  case ${i}: return "x";`).join("\n") + "\n";
    expect(createRepetitionDetector().push("text", table)).toBeUndefined();
    expect(createRepetitionDetector().push("text", code)).toBeUndefined();
    expect(createRepetitionDetector().push("text", lines(1, 15))).toBeUndefined();
    expect(createRepetitionDetector().push("text", "\n".repeat(100))).toBeUndefined();
  });

  test("different long rows that share their first 512 characters are not a repeat", () => {
    const prefix = "p".repeat(600);
    const rows = Array.from({ length: 20 }, (_, i) => `${prefix},row-${i}`).join("\n") + "\n";
    expect(createRepetitionDetector().push("text", rows)).toBeUndefined();
    // Also when the rows differ only at the start of a long line that arrives in pieces.
    const d = createRepetitionDetector();
    let hit: string | undefined;
    for (let i = 0; i < 20; i++) for (const piece of [`row-${i},`, prefix, "\n"]) hit ??= d.push("text", piece);
    expect(hit).toBeUndefined();
    const same = createRepetitionDetector();
    expect(same.push("text", `${prefix},row\n`.repeat(20))).toBe("repeat");
  });

  test("escaped newlines inside JSON tool arguments are line breaks, also split across deltas", () => {
    const d = createRepetitionDetector();
    const raw = `{"content":"${"same line\\n".repeat(40)}"}`;
    let hit: string | undefined;
    for (let i = 0; i < raw.length; i += 7) hit ??= d.push("args", raw.slice(i, i + 7));
    expect(hit).toBe("repeat");
  });

  test("an escaped backslash before n is not a line break", () => {
    const raw = `{"content":"${"a\\\\nb ".repeat(100)}"}`;
    expect(createRepetitionDetector().push("args", raw)).toBeUndefined();
  });
});

describe("repetition guard in the loop", () => {
  const looping = (kind: "text" | "args"): StreamEvent[] => {
    const piece = "again and again\n";
    if (kind === "text") return [...Array.from({ length: 40 }, () => ({ type: "text_delta" as const, text: piece })), textReply("never")[1]!];
    return [
      { type: "tool_call_start", id: "c1", name: "write" },
      { type: "tool_call_delta", id: "c1", argsDelta: `{"content":"` },
      ...Array.from({ length: 40 }, () => ({ type: "tool_call_delta" as const, id: "c1", argsDelta: "again\\n" })),
      textReply("never")[1]!,
    ];
  };

  for (const kind of ["text", "args"] as const) {
    test(`abort: a repeating ${kind} stream is cut and the history stays valid`, async () => {
      const h = makeAgent([looping(kind)], { limits: { repetitionGuard: "abort" } });
      const r = await h.agent.prompt("go");
      expect(r.stopReason).toBe("error");
      expect(r.detail).toBe("repetition");
      // No tool call is kept: only user and (for text) the partial text.
      expect(h.agent.messages.flatMap((m) => m.content.map((c) => c.type))).not.toContain("tool_call");
      expect(entriesOfType(h.sink.entries, "tool/call")).toHaveLength(0);
    });
  }

  test("off (the default): nothing changes", async () => {
    const h = makeAgent([looping("text")]);
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
  });
});
