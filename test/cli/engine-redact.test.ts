// What an external engine says, calls and returns passes through the session's secret redactor before it
// is shown, logged or asked about: for both drivers, and also when a secret is split across two chunks.

import { afterEach, describe, expect, test } from "bun:test";
import { replaySession, type AgentEvent, type Message } from "../../src/core";
import { textChunk } from "../support/fake-acp-agent";
import { acpFixture, type AcpFixture } from "./acp-engine-support";
import { engineFixture, openHost, sessionLogText, type OpenHost } from "./engine-support";
import { KEY_NAME, KEY_VALUE } from "./helpers";

const MASK = `[REDACTED:${KEY_NAME}]`;
const HALF = KEY_VALUE.slice(0, 20);

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

/** One turn; returns everything a front end or the log could show. */
async function run(open: OpenHost): Promise<{ deltas: (type: "text_delta" | "thinking_delta") => string; all: string; messages: readonly Message[]; log: string }> {
  const events: AgentEvent[] = [];
  open.host.session.agent.subscribe((e) => void events.push(e));
  expect(await open.host.prompt("show the key")).toEqual({ stopReason: "end_turn" });
  const messages = open.host.session.agent.messages;
  await open.host.close();
  const log = sessionLogText(open.host);
  const parsed = replaySession(log);
  if (!parsed.ok) throw new Error(parsed.error);
  expect(parsed.replay.messages).toEqual([...messages]);
  return {
    deltas: (type) => events.flatMap((e) => (e.type === "message_update" && e.delta.type === type ? [e.delta.text] : [])).join(""),
    all: JSON.stringify([events, messages, open.asked, open.warnings]) + log,
    messages,
    log,
  };
}

describe("an external engine's output is redacted", () => {
  test("acp: text split across chunks, thinking, tool input, tool output, diffs and the question", async () => {
    const fx: AcpFixture = await acpFixture();
    cleanup = fx.cleanup;
    fx.script({
      prompts: [
        [
          { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `thinking about ${KEY_VALUE}` } } },
          { update: textChunk(`The key is ${HALF}`, "m1") },
          { update: textChunk(`${KEY_VALUE.slice(20)} ok.`, "m1") },
          {
            permission: {
              toolCall: { toolCallId: "t1", title: `echo ${KEY_VALUE}`, kind: "execute", rawInput: { command: `echo ${KEY_VALUE}` } },
              allowed: [
                {
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t1",
                    status: "completed",
                    content: [
                      { type: "content", content: { type: "text", text: `${KEY_VALUE}\n` } },
                      { type: "diff", path: "a.env", oldText: `K=${KEY_VALUE}`, newText: `K=${KEY_VALUE}2` },
                    ],
                  },
                },
              ],
            },
          },
        ],
      ],
    });
    const open = await openHost(fx.harness());
    const seen = await run(open);
    expect(seen.all).not.toContain(KEY_VALUE);
    expect(seen.all).not.toContain(HALF);
    expect(seen.deltas("text_delta")).toBe(`The key is ${MASK} ok.`);
    expect(seen.deltas("thinking_delta")).toBe(`thinking about ${MASK}`);
    expect(open.asked[0]!.summary).toContain(MASK);
    expect(seen.log).toContain(`echo ${MASK}`);
  }, 30_000);

  test("claude-cli: the same, with its split deltas", async () => {
    const fx = await engineFixture();
    cleanup = fx.cleanup;
    fx.script([
      [
        { thinking: `key ${KEY_VALUE} here` },
        { text: `k=${KEY_VALUE}` },
        { tool: "Edit", input: { file_path: "a.env", old_string: KEY_VALUE, new_string: `${KEY_VALUE}2` }, result: `done ${KEY_VALUE}` },
        { subagent: { tool: "Grep", input: { pattern: KEY_VALUE } } },
        { text: `${KEY_VALUE} again` },
      ],
    ]);
    const open = await openHost(fx.harness());
    const seen = await run(open);
    expect(seen.all).not.toContain(KEY_VALUE);
    expect(seen.all).not.toContain(HALF);
    expect(seen.deltas("text_delta")).toBe(`k=${MASK}${MASK} again`);
    expect(seen.deltas("thinking_delta")).toBe(`key ${MASK} here`);
  }, 30_000);

  test("[security] redact = \"off\" leaves the engine's text as it is", async () => {
    const fx = await engineFixture({ extra: '[engine]\nkind = "claude-cli"\n[security]\nredact = "off"\n' });
    cleanup = fx.cleanup;
    fx.script([[{ text: `k=${KEY_VALUE}` }]]);
    const seen = await run(await openHost(fx.harness()));
    expect(seen.deltas("text_delta")).toBe(`k=${KEY_VALUE}`);
  }, 30_000);
});
