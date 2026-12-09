import { describe, expect, test } from "bun:test";
import { replaySession, toMessagesDocument, toShareGpt, type SessionEntry } from "../../src/core";
import { makeAgent, textTool } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

function logText(entries: readonly SessionEntry[]): string {
  return entries.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

async function replayed(turns: Parameters<typeof makeAgent>[0], overrides: Parameters<typeof makeAgent>[1] = {}, prompts = ["go"]) {
  const h = makeAgent(turns, overrides);
  for (const p of prompts) await h.agent.prompt(p);
  const r = replaySession(logText(h.sink.entries));
  if (!r.ok) throw new Error(r.error);
  return r.replay;
}

describe("toShareGpt", () => {
  test("system, human, gpt with a tool call, tool response, gpt", async () => {
    const replay = await replayed(
      [toolCallTurn([{ id: "c1", name: "read", args: { path: "a.txt" } }], { text: "let me look" }), textReply("it says hi")],
      { tools: [textTool("read", () => "hi")], contextProviders: [{ blocks: async () => ["<environment>cwd</environment>"] }] },
      ["what is in a.txt?"],
    );
    const e = toShareGpt(replay);
    expect(e.conversations.map((t) => t.from)).toEqual(["system", "human", "gpt", "tool", "gpt"]);
    expect(e.conversations[0]!.value).toBe("You are a test.");
    // The context blocks are what the model saw, so they stay in the first human turn.
    expect(e.conversations[1]!.value).toBe("<environment>cwd</environment>\n\nwhat is in a.txt?");
    expect(e.conversations[2]!.value).toBe(
      'let me look\n<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>',
    );
    expect(e.conversations[3]!.value).toBe(
      '<tool_response>{"tool_call_id":"c1","name":"read","content":"hi"}</tool_response>',
    );
    expect(e.conversations[4]!.value).toBe("it says hi");
    expect(e.model).toBe("fake-model");
    expect(e.session_id).toBe("sess-1");
    expect(e.completed).toBe(true);
    expect(e.timestamp).toBe(new Date(1000).toISOString());
  });

  test("results of several calls merge into one tool turn; errors are flagged", async () => {
    const replay = await replayed(
      [toolCallTurn([{ id: "a", name: "t", args: {} }, { id: "b", name: "missing", args: {} }]), textReply("ok")],
      { tools: [textTool("t", () => "x")] },
    );
    const e = toShareGpt(replay);
    const tool = e.conversations.filter((t) => t.from === "tool");
    expect(tool).toHaveLength(1);
    const lines = tool[0]!.value.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('"is_error":true');
    expect(lines[1]).toContain('"name":"missing"');
  });

  test("opaque blocks (thinking) are dropped", async () => {
    const replay = await replayed([textReply("answer")]);
    replay.messages[1] = {
      role: "assistant",
      content: [{ type: "opaque", provider: "anthropic", data: { thinking: "secret plan" } }, { type: "text", text: "answer" }],
    };
    const e = toShareGpt(replay);
    expect(JSON.stringify(e)).not.toContain("secret plan");
    expect(e.conversations.find((t) => t.from === "gpt")!.value).toBe("answer");
  });

  test("a log without a recorded system prompt has no system turn; completed follows the last turn", async () => {
    const replay = await replayed([textReply("a")]);
    delete (replay.header as { system?: string }).system;
    expect(toShareGpt(replay).conversations[0]!.from).toBe("human");
    replay.lastReason = "cancelled";
    expect(toShareGpt(replay).completed).toBe(false);
    delete replay.lastReason;
    expect(toShareGpt(replay).completed).toBe(false);
  });

  test("is deterministic: the same replay gives the same bytes", async () => {
    const replay = await replayed([textReply("a")]);
    expect(JSON.stringify(toShareGpt(replay))).toBe(JSON.stringify(toShareGpt(replay)));
  });
});

describe("toMessagesDocument", () => {
  test("carries the replayed messages and the session identity", async () => {
    const replay = await replayed([textReply("a")]);
    const doc = toMessagesDocument(replay);
    expect(doc.messages).toEqual(replay.messages);
    expect(doc.session_id).toBe("sess-1");
    expect(doc.system).toBe("You are a test.");
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
  });
});
