// End to end: the REAL `karsa acp --engine acp` as a subprocess, with the fake ACP agent behind a stand-in
// `npx` on PATH. stdout carries only JSON-RPC (also with the agent's installer noise, the notice and the
// warnings), a permission question goes to the client, and nothing is left running at the end.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AcpProcClient } from "./acp-client";
import { startKarsa, type KarsaProcess } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, type Fixture } from "./support";

const FAKE_ACP = resolve(import.meta.dir, "..", "support", "fake-acp-agent.ts");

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
    mkdirSync(bin);
    const script = join(fx.root, "script.json");
    const argv = join(fx.root, "argv");
    const pids = join(fx.root, "pids");
    const children = join(fx.root, "children");
    writeFileSync(
      join(bin, "npx"),
      [
        "#!/bin/sh",
        `echo "$*" >> "${argv}"`,
        `echo "$$" >> "${pids}"`,
        "sleep 60 >/dev/null 2>&1 &",
        `echo "$!" >> "${children}"`,
        'echo "npm warn exec The following package was not found and will be installed"',
        'echo "{not json"',
        `exec "${process.execPath}" --no-env-file "${FAKE_ACP}" "${script}"`,
        "",
      ].join("\n"),
    );
    chmodSync(join(bin, "npx"), 0o755);
    const call = { toolCallId: "t1", title: "ls", kind: "execute", rawInput: { command: "ls" }, _meta: { claudeCode: { toolName: "Bash" } } };
    writeFileSync(
      script,
      JSON.stringify({
        noise: ["more installer output"],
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
      env: { [KEY_NAME]: KEY_VALUE, PATH: `${bin}:/usr/bin:/bin`, npm_config_offline: "true" },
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
    expect(readFileSync(argv, "utf8").trim()).toBe("-y @agentclientprotocol/claude-agent-acp@0.119.2");
    const started = [...readFileSync(pids, "utf8").trim().split("\n"), ...readFileSync(children, "utf8").trim().split("\n")];
    for (const pid of started) await proc.waitFor(() => !existsSync(`/proc/${pid}`) || readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.startsWith("Z"), `process ${pid} to end`, 8000);
  }, 90_000);
});
