// F1-07: the loop guard is kept across prompts (halved, never reset to zero), and it may only remind
// on the first call of a new prompt.

import { describe, expect, test } from "bun:test";
import { makeAgent, ok, textOfMessage, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

const failing = toolWith("probe", async () => ({ content: [{ type: "text" as const, text: "ENOENT: no such file" }], isError: true }));
const call = (id: string) => toolCallTurn([{ id, name: "probe", args: { path: "/missing" } }]);
const results = (h: ReturnType<typeof makeAgent>) => h.agent.messages.filter((m) => m.role === "tool").map(textOfMessage);

describe("loop memory across prompts (F1-07)", () => {
  test("two identical failures, then one in the next prompt: a reminder", async () => {
    const h = makeAgent([call("a"), call("b"), textReply("stop"), call("c"), textReply("stop")], { tools: [failing] });
    await h.agent.prompt("one");
    await h.agent.prompt("two");
    expect(results(h)[2]).toContain("[loop-guard:");
    expect(results(h)[2]).toContain("2 times");
  });

  test("strict mode never stops on the first call of a new prompt", async () => {
    const turns = Array.from({ length: 7 }, (_, i) => call(`p${i}`));
    const h = makeAgent([...turns, textReply("stop"), call("q"), textReply("stop")], {
      tools: [failing],
      limits: { loopGuard: "strict", maxTurns: 40 },
    });
    expect((await h.agent.prompt("one")).stopReason).toBe("end_turn");
    const r = await h.agent.prompt("two");
    expect(r.stopReason).toBe("end_turn");
    expect(results(h).at(-1)).not.toContain("stopping this run");
  });

  test("a successful mutation still resets the failure count", async () => {
    const write = toolWith("write", async () => ok("written"));
    const h = makeAgent(
      [call("a"), call("b"), toolCallTurn([{ id: "w", name: "write", args: {} }]), call("c"), textReply("stop")],
      { tools: [failing, write] },
    );
    await h.agent.prompt("go");
    expect(results(h)[3]).not.toContain("[loop-guard:");
  });
});
