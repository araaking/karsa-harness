// F1-04: continuing a cut-off answer is off by default (K6) and capped when on.

import { describe, expect, test } from "bun:test";
import { classifyLengthStop, replayEntries, type LogEnvelope } from "../../src/core";
import { entriesOfType, makeAgent, textOfMessage, textTool } from "../support/agent-helpers";
import { maxTokensTurn, textReply } from "../support/fake-llm";

const header = { type: "session" as const, version: 1 as const, id: "s", cwd: "/w", model: "m", createdAt: 0 };

describe("length stop (F1-04)", () => {
  test("classification", () => {
    const msg = (text: string) => ({ role: "assistant" as const, content: [{ type: "text" as const, text }] });
    expect(classifyLengthStop(msg("abc"), 0)).toBe("continue");
    expect(classifyLengthStop(msg("abc"), 1)).toBe("retry_tools");
    expect(classifyLengthStop(msg("  "), 0)).toBe("stop");
    expect(classifyLengthStop(undefined, 0)).toBe("stop");
  });

  test("default: stops at max_tokens without a continuation", async () => {
    const h = makeAgent([maxTokensTurn({ text: "abc" }), textReply("never")]);
    expect((await h.agent.prompt("go")).stopReason).toBe("max_tokens");
    expect(h.llm.calls).toBe(1);
  });

  test("length_continuations = 2: continues twice and ends normally, logged and replayed exactly", async () => {
    const h = makeAgent([maxTokensTurn({ text: "a" }), maxTokensTurn({ text: "b" }), textReply("c")], {
      limits: { lengthContinuations: 2 },
    });
    expect((await h.agent.prompt("go")).stopReason).toBe("end_turn");
    expect(h.agent.messages.filter((m) => m.role === "user").map(textOfMessage)).toHaveLength(3);
    expect(entriesOfType(h.sink.entries, "user/message")).toHaveLength(3);
    expect(replayEntries(header, h.sink.entries as LogEnvelope[]).messages).toEqual([...h.agent.messages]);
  });

  test("cut off again and again: stops after the cap", async () => {
    const h = makeAgent(Array.from({ length: 5 }, () => maxTokensTurn({ text: "x" })), { limits: { lengthContinuations: 2 } });
    expect((await h.agent.prompt("go")).stopReason).toBe("max_tokens");
    expect(h.llm.calls).toBe(3);
  });

  test("the turn guard still applies to continuations", async () => {
    const h = makeAgent(Array.from({ length: 5 }, () => maxTokensTurn({ text: "x" })), {
      limits: { lengthContinuations: 4, maxTurns: 2 },
      tools: [textTool("t", () => "r")],
    });
    expect((await h.agent.prompt("go")).stopReason).toBe("max_turn_requests");
    expect(h.llm.calls).toBe(2);
  });
});
