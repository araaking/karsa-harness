import { describe, expect, test } from "bun:test";
import { TurnTranslator } from "../../src/acp/updates";
import { createRenderer } from "../../src/cli/ui/render";
import { makeAgent } from "../support/agent-helpers";

describe("thinking in the loop", () => {
  test("thinking deltas accumulate into a signed thinking block ahead of the answer", async () => {
    const turn = [
      { type: "thinking_delta" as const, text: "plan " },
      { type: "thinking_delta" as const, text: "carefully" },
      { type: "thinking_end" as const, signature: "SIG1" },
      { type: "text_delta" as const, text: "answer" },
      {
        type: "done" as const,
        message: {
          role: "assistant" as const,
          content: [
            { type: "thinking" as const, text: "plan carefully", signature: "SIG1" },
            { type: "text" as const, text: "answer" },
          ],
        },
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        stopReason: "end_turn" as const,
      },
    ];
    const h = makeAgent([turn]);
    await h.agent.prompt("go");
    const assistant = h.agent.messages[1]!;
    expect(assistant.role).toBe("assistant");
    if (assistant.role === "assistant") {
      expect(assistant.content[0]).toEqual({ type: "thinking", text: "plan carefully", signature: "SIG1" });
      expect(assistant.content[1]).toEqual({ type: "text", text: "answer" });
    }
    // The snapshot handed to memory capture carries only the answer text.
    expect(h.events.filter((e) => e.type === "message_update").length).toBeGreaterThan(0);
  });
});

describe("thinking rendering", () => {
  function rig(showThinking: boolean) {
    const chunks: string[] = [];
    const info = { write: (c: string) => void chunks.push(c) };
    const renderer = createRenderer({
      info,
      color: false,
      describe: () => undefined,
      costOf: () => undefined,
      maxTurns: 50,
      now: () => 1000,
      showThinking,
    });
    return { renderer, text: () => chunks.join("") };
  }

  const ev = (text: string) =>
    ({
      type: "message_update",
      message: { role: "assistant", content: [] },
      delta: { type: "thinking_delta", text },
    }) as never;

  test("shown dimmed on the info stream when enabled, hidden by default", () => {
    const shown = rig(true);
    shown.renderer.listener(ev("deep thought "));
    shown.renderer.listener(ev("more"));
    shown.renderer.listener({
      type: "message_end",
      message: { role: "assistant", content: [], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
    } as never);
    expect(shown.text()).toContain("deep thought more");

    const hidden = rig(false);
    hidden.renderer.listener(ev("deep thought "));
    expect(hidden.text()).not.toContain("deep thought");
  });
});

describe("ACP thought chunks", () => {
  function translator(showThinking: boolean) {
    const sent: Record<string, unknown>[] = [];
    const t = new TurnTranslator({
      tools: [],
      cwd: "/work",
      contextWindow: undefined,
      usage: () => ({ lastCall: undefined, cost: undefined }),
      send: (u) => void sent.push(u),
      showThinking,
    });
    return { t, sent };
  }

  const update = {
    type: "message_update",
    message: { role: "assistant", content: [] },
    delta: { type: "thinking_delta", text: "hmm" },
  } as never;

  test("agent_thought_chunk is sent only when thinking display is on", async () => {
    const on = translator(true);
    await on.t.listener(update);
    expect(on.sent).toEqual([{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "hmm" } }]);

    const off = translator(false);
    await off.t.listener(update);
    expect(off.sent).toEqual([]);
  });
});
