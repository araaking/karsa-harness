// End to end: the REAL `karsa acp --engine acp` as a subprocess, with the fake ACP agent behind a stand-in
// `npx` on PATH. stdout carries only JSON-RPC (also with the agent's installer noise, the notice and the
// warnings), a permission question goes to the client, and nothing is left running at the end.

import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FAKE_NPX } from "../cli/acp-engine-support";
import { alive } from "../cli/engine-support";
import { fakeProgram, onlyFakes } from "../support/fake-program";
import { AcpProcClient } from "./acp-client";
import { startKarsa, type KarsaProcess } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, type Fixture } from "./support";

let fx: Fixture | undefined;
let live: { proc: KarsaProcess; client: AcpProcClient } | undefined;
afterEach(async () => {
  live?.client.close();
  live?.proc.kill();
  live = undefined;
  await fx?.cleanup();
  fx = undefined;
});

const chunk = (text: string, messageId: string) => ({ update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } } });

describe("e2e: karsa acp with the acp engine", () => {
  test("a turn with a permission round trip; only JSON-RPC on stdout; end of input ends the agent too", async () => {
    fx = makeFixture([]);
    fx.writeConfig("none");
    const bin = join(fx.root, "bin");
    fakeProgram(bin, "npx", FAKE_NPX, [fx.root]);
    const started = (name: string) => readFileSync(join(fx!.root, name), "utf8").trim().split("\n");
    const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" }, _meta: { claudeCode: { toolName: "Bash" } } };
    writeFileSync(
      join(fx.root, "script.json"),
      JSON.stringify({
        noise: ["{not json", "more installer output"],
        capabilities: { close: true },
        prompts: [
          [
            chunk("Listing.", "m1"),
            {
              permission: {
                toolCall: call,
                allowed: [{ update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", content: [{ type: "content", content: { type: "text", text: "a" } }] } }],
              },
            },
            chunk("Done.", "m2"),
          ],
        ],
      }),
    );
    const proc = startKarsa(["acp", "--engine", "acp"], {
      karsaHome: fx.home,
      cwd: fx.proj,
      memory: "none",
      env: { [KEY_NAME]: KEY_VALUE, PATH: onlyFakes(bin), npm_config_offline: "true" },
      timeoutMs: 60_000,
    });
    const client = new AcpProcClient(proc);
    live = { proc, client };
    client.handlers["session/request_permission"] = () => ({ outcome: { outcome: "selected", optionId: "allow" } });

    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const opened = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
    expect(opened.modes).toBeUndefined();
    expect(opened.models).toBeUndefined();
    const res = await client.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "list" }] });
    expect(res.result).toEqual({ stopReason: "end_turn" });

    const updates = client.updates();
    const commands = updates.find((u) => u.sessionUpdate === "available_commands_update")!.availableCommands.map((c: any) => c.name);
    expect(commands.filter((c: string) => c === "model")).toHaveLength(1);
    expect(commands).not.toContain("plan");
    const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
    expect(text).toBe("Listing.Done.");
    const tool = updates.find((u) => u.sessionUpdate === "tool_call")!;
    expect(tool).toMatchObject({ name: "Bash" });
    expect(updates.filter((u) => u.toolCallId === tool.toolCallId).map((u) => u.status ?? "-").at(-1)).toBe("completed");
    const question = client.messages.find((m) => m.method === "session/request_permission")!;
    expect(question.params.toolCall.toolCallId).toBe(tool.toolCallId);

    proc.endInput();
    expect(await proc.exited).toBe(0);
    client.close();
    expect(client.badLines).toEqual([]);
    expect(proc.stderr()).toContain("runs your own Claude agent with your own login");
    expect(proc.stderr()).toContain("npm warn exec");
    expect(started("argv")).toEqual(["-y @agentclientprotocol/claude-agent-acp@0.119.2"]);
    for (const pid of [...started("pids"), ...started("children")]) await proc.waitFor(() => !alive(Number(pid)), `process ${pid} to end`, 8000);
  }, 90_000);
});
