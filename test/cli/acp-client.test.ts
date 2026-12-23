// The ACP client against the fake agent as a real subprocess: framing over pipes, noise on stdout,
// a whole prompt, cancel and close. (src/acp never spawns; the wiring layer does.)

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpClient, type AcpClientOptions } from "../../src/acp";
import type { AgentEvent } from "../../src/core";
import { textChunk, type FakeAcpScript } from "../support/fake-acp-agent";
import { until } from "../acp/helpers";

const AGENT = join(import.meta.dir, "../support/fake-acp-agent.ts");
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function linesOf(stream: ReadableStream<Uint8Array>): Promise<AsyncIterable<string>> {
  async function* gen(): AsyncGenerator<string> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let end = buffer.indexOf("\n");
      for (; end >= 0; end = buffer.indexOf("\n")) {
        yield buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
      }
    }
  }
  return gen();
}

async function start(script: FakeAcpScript, over: Partial<AcpClientOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "karsa-acp-client-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const record = join(dir, "received.jsonl");
  const proc = Bun.spawn([process.execPath, AGENT], {
    env: { PATH: process.env.PATH ?? "", FAKE_ACP_SCRIPT: JSON.stringify({ ...script, record }) },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  cleanups.push(() => proc.kill());
  const events: AgentEvent[] = [];
  const noise: string[] = [];
  const client = createAcpClient({
    lines: await linesOf(proc.stdout),
    write: (line) => {
      proc.stdin.write(`${line}\n`);
      void proc.stdin.flush();
    },
    clientInfo: { name: "karsa", title: "Karsa", version: "0.0.0" },
    onEvent: (event) => void events.push(event),
    ask: async () => ({ outcome: "selected", optionId: "allow" }),
    onNoise: (line) => noise.push(line),
    ...over,
  });
  return { client, proc, events, noise, received: async () => (await Bun.file(record).text()).trim().split("\n").map((l) => JSON.parse(l)) };
}

describe("acp client with the fake agent as a subprocess", () => {
  test("noise, resume, a prompt with a permission question and a diff, cancel, close", async () => {
    const t = await start({
      capabilities: { resume: true, close: true },
      noise: ["npm warn exec The following package was not found and will be installed"],
      prompts: [
        [
          { update: textChunk("Editing. ☕", "m1") },
          { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit a", kind: "edit", status: "pending" } },
          {
            permission: {
              toolCall: { toolCallId: "t1" },
              allowed: [
                {
                  update: {
                    sessionUpdate: "tool_call_update",
                    toolCallId: "t1",
                    status: "completed",
                    content: [{ type: "diff", path: "/a", oldText: "1", newText: "2" }],
                  },
                },
              ],
            },
          },
        ],
        [{ update: textChunk("thinking…") }, { waitForCancel: true }],
      ],
    });
    await t.client.initialize();
    const session = await t.client.openSession({ cwd: "/work", sessionId: "stored" });
    expect(session).toMatchObject({ sessionId: "stored", via: "resume" });

    expect(await t.client.prompt("edit a")).toEqual({ stopReason: "end_turn" });
    expect(t.noise).toEqual(["npm warn exec The following package was not found and will be installed"]);
    const end = t.events.find((e) => e.type === "tool_execution_end");
    expect(end).toMatchObject({ result: { details: { diffs: [{ path: "/a", oldText: "1", newText: "2" }] } } });
    const first = t.events.find((e) => e.type === "message_end" && e.message.role === "assistant");
    expect(first?.type === "message_end" && first.message.content[0]).toEqual({ type: "text", text: "Editing. ☕" });

    t.events.length = 0;
    const running = t.client.prompt("again");
    await until(() => t.events.some((e) => e.type === "message_update"), "text");
    t.client.cancel();
    expect(await running).toEqual({ stopReason: "cancelled" });

    await t.client.close();
    t.proc.stdin.end();
    await t.client.closed;
    expect(await t.proc.exited).toBe(0);
    const methods = (await t.received()).flatMap((m) => (m.method !== undefined ? [m.method] : []));
    expect(methods).toEqual(["initialize", "session/resume", "session/prompt", "session/prompt", "session/cancel", "session/close"]);
  });

  test("an agent that exits mid prompt ends it with an error", async () => {
    const t = await start({ prompts: [[{ update: textChunk("a") }, { exit: 3 }]] });
    await t.client.initialize();
    await t.client.openSession({ cwd: "/work" });
    expect((await t.client.prompt("x")).stopReason).toBe("error");
    expect(await t.proc.exited).toBe(3);
  });
});
