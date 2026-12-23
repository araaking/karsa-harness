// `/<server>:<prompt>` in a session (F2-17): real arguments, a preview, and only `--send` sends.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseSlashInput } from "../../src/cli/session/commands";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { parsePromptArgs } from "../../src/cli/session/mcp-prompt-command";
import { createSessionHost, type SessionHost } from "../../src/cli/session/session-host";
import { serverState, STATEFUL_SERVER, type ServerState } from "../support/mcp-state";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let state: ServerState;
let host: SessionHost | undefined;
beforeEach(async () => {
  sb = await makeSandbox();
  state = await serverState();
});
afterEach(async () => {
  await host?.close();
  host = undefined;
  await state.cleanup();
  await sb.cleanup();
});

async function open(): Promise<SessionHost> {
  await writeTestConfig(sb, {
    extra: `[mcp.servers.docs]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(STATEFUL_SERVER)}, ${JSON.stringify(state.dir)}, "--prompts"]\n`,
  });
  const h = makeHarness(sb, { turns: [] });
  host = await createSessionHost({
    deps: h.deps,
    loaded: await loadCliConfig(h.deps),
    session: { mode: "interactive", allow: [], allowAll: false },
    transport: { notice: () => {} },
    features: { checkpoints: false, review: false, steering: false },
  });
  return host;
}

const output = async (h: SessionHost, line: string): Promise<string> => {
  const next = await h.dispatchLine(line);
  if (next.kind !== "output") throw new Error(`expected output for ${line}, got ${JSON.stringify(next)}`);
  return next.output;
};

describe("MCP prompts as slash commands", () => {
  test("/server:prompt is a command line; paths and prose are still not", () => {
    expect(parseSlashInput("/docs:review auth")).toEqual({ name: "docs:review", raw: "docs:review", args: "auth" });
    for (const line of ["/etc/hosts has a typo", "/note: remember", "/a:b:c"]) expect(parseSlashInput(line)).toBeUndefined();
  });

  test("the arguments the prompt declares are sent by name, shown first, and only --send sends them", async () => {
    const h = await open();
    const command = h.commands.list().find((c) => c.name === "docs:review")!;
    expect(command).toMatchObject({ argumentHint: "<topic> [style]", description: "Review this now" });

    expect(await output(h, "/docs:review --send")).toContain("Nothing was shown yet");
    const shown = await output(h, "/docs:review auth very short");
    expect(shown).toContain("untrusted preview");
    expect(shown).toContain("Send it with /docs:review --send");
    expect(shown).toContain('Please review {"topic":"auth","style":"very short"}');
    expect(shown).not.toContain("\u001b");

    const sent = await h.dispatchLine("/docs:review --send");
    expect(sent.kind).toBe("prompt");
    const text = (sent as { text: string }).text;
    expect(text).toStartWith("I reviewed the MCP prompt /docs:review and am sending it as my request.");
    // Exactly what was shown, still framed.
    expect(shown.endsWith(text.slice(text.indexOf("<karsa-untrusted-")))).toBe(true);
    // One preview, one send.
    expect(await output(h, "/docs:review --send")).toContain("Nothing was shown yet");
  });

  test("a single-argument prompt takes the whole text; a bad call shows the usage and sends nothing", async () => {
    const h = await open();
    expect(await output(h, "/docs:one don't split this")).toContain('{"text":"don\'t split this"}');
    expect(await output(h, "/docs:review")).toContain("Missing argument(s): <topic>.");
    expect(await output(h, "/docs:bad_name extra")).toContain("This prompt takes no arguments.");
  });

  test("name=value pairs, quotes and positions", () => {
    const two = [{ name: "topic", required: true }, { name: "style" }];
    expect(parsePromptArgs('style=short topic="two words"', two)).toEqual({ args: { topic: "two words", style: "short" } });
    expect(parsePromptArgs('"two words" a b', two)).toEqual({ args: { topic: "two words", style: "a b" } });
    expect(parsePromptArgs("topic=x loose", two)).toEqual({ error: 'Expected name=value, got "loose".' });
    expect(parsePromptArgs('"only one"', [{ name: "topic" }])).toEqual({ args: { topic: "only one" } });
    expect(parsePromptArgs("topic=x=y", [{ name: "topic" }])).toEqual({ args: { topic: "x=y" } });
    expect(parsePromptArgs("", [])).toEqual({ args: {} });
  });
});
