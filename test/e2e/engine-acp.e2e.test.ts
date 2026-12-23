// End to end: the REAL `karsa acp --engine claude-cli` as a subprocess, with the fake `claude` on PATH.
// stdout carries only JSON-RPC (also with the engine's notice and warnings), a permission question goes
// to the client, and nothing is left running at the end.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { AcpProcClient } from "./acp-client";
import { startKarsa, type KarsaProcess } from "./karsa-process";
import { KEY_NAME, KEY_VALUE, makeFixture, type Fixture } from "./support";

const FAKE_CLAUDE = resolve(import.meta.dir, "..", "support", "fake-claude.ts");

let fx: Fixture | undefined;
let live: { proc: KarsaProcess; client: AcpProcClient } | undefined;
afterEach(async () => {
  live?.client.close();
  live?.proc.kill();
  live = undefined;
  await fx?.cleanup();
  fx = undefined;
});

describe("e2e: karsa acp with the claude-cli engine", () => {
  test("a turn with a permission round trip; only JSON-RPC on stdout; end of input ends claude too", async () => {
    fx = makeFixture([]);
    fx.writeConfig("none");
    const bin = join(fx.root, "bin");
    mkdirSync(bin);
    const logPath = join(fx.root, "claude.log");
    const script = join(fx.root, "script.json");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${FAKE_CLAUDE}" "$@"\n`);
    chmodSync(join(bin, "claude"), 0o755);
    writeFileSync(script, JSON.stringify([[{ text: "Listing." }, { tool: "Bash", input: { command: "ls" }, result: "a" }, { text: "Done." }]]));
    const proc = startKarsa(["acp", "--engine", "claude-cli"], {
      karsaHome: fx.home,
      cwd: fx.proj,
      memory: "none",
      env: {
        [KEY_NAME]: KEY_VALUE,
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_CLAUDE_LOG: logPath,
        FAKE_CLAUDE_STATE: join(fx.root, "state.json"),
        FAKE_CLAUDE_SCRIPT: script,
      },
      timeoutMs: 60_000,
    });
    const client = new AcpProcClient(proc);
    live = { proc, client };
    client.handlers["session/request_permission"] = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });

    await client.call("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const opened = await client.call("session/new", { cwd: fx.proj, mcpServers: [] });
    expect(opened.modes).toBeUndefined();
    expect(opened.models).toBeUndefined();
    const res = await client.request("session/prompt", { sessionId: opened.sessionId, prompt: [{ type: "text", text: "list" }] });
    expect(res.result).toEqual({ stopReason: "end_turn" });

    const updates = client.updates();
    const commands = updates.find((u) => u.sessionUpdate === "available_commands_update")!.availableCommands.map((c: any) => c.name);
    expect(commands).toEqual(expect.arrayContaining(["compact", "context", "model"]));
    expect(commands).not.toContain("plan");
    const text = updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content.text).join("");
    expect(text).toBe("Listing.Done.");
    const call = updates.find((u) => u.sessionUpdate === "tool_call")!;
    expect(call).toMatchObject({ name: "Bash" });
    const statuses = updates.filter((u) => u.toolCallId === call.toolCallId).map((u) => u.status ?? "-");
    expect(statuses.at(-1)).toBe("completed");
    const question = client.messages.find((m) => m.method === "session/request_permission")!;
    expect(question.params.toolCall.toolCallId).toBe(call.toolCallId);

    proc.endInput();
    expect(await proc.exited).toBe(0);
    client.close();
    expect(client.badLines).toEqual([]);
    expect(proc.stderr()).toContain("runs your own Claude Code with your own login");
    const entries = readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const run = entries.find((e) => e.kind === "invoke" && e.argv[0] === "-p")!;
    await proc.waitFor(() => !existsSync(`/proc/${run.pid}`), "claude to end", 8000);
  }, 90_000);
});
