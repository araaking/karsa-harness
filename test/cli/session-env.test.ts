import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli";
import { shellBaseEnv } from "../../src/cli/session/session";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

// The name has none of KEY / SECRET / TOKEN, so the name filter of the bash tool would let it through.
const ODD_NAME = "KARSA_ODD_PASSPHRASE";
const ODD_VALUE = "odd-value-that-the-shell-must-not-see";

describe("the model's shell never sees the API key", () => {
  test("shellBaseEnv drops the named variable, ignoring case, and keeps the rest", () => {
    const out = shellBaseEnv({ Karsa_Odd_Passphrase: "x", PATH: "p", OTHER: "o", GONE: undefined }, ODD_NAME);
    expect(out.Karsa_Odd_Passphrase).toBeUndefined();
    expect(out.PATH).toBe("p");
    expect(out.OTHER).toBe("o");
    expect(shellBaseEnv({ A: "1" }, "")).toEqual({ A: "1" });
  });

  test("a bash call cannot read the variable named by llm.api_key_env, even when it is in env_passthrough", async () => {
    await writeTestConfig(sb, { keyEnv: ODD_NAME, extra: '\n[bash]\nenv_passthrough = ["KARSA_ODD_PASSPHRASE"]\n' });
    const h = makeHarness(sb, {
      env: { [ODD_NAME]: ODD_VALUE, KARSA_PLAIN_SETTING: "plain-visible" },
      turns: [
        toolCallTurn([{ id: "c1", name: "bash", args: { command: 'echo "key=[$KARSA_ODD_PASSPHRASE] plain=[$KARSA_PLAIN_SETTING]"' } }]),
        textReply("done"),
      ],
    });
    const code = await runCli(["run", "-p", "show env", "--allow", "echo"], h.deps);
    expect(code).toBe(0);
    // The key itself still reaches the LLM client (that is its job) ...
    expect(h.llmCalls[0]?.apiKey).toBe(ODD_VALUE);
    // ... but not the shell.
    const toolMessage = h.llm.requests[1]!.messages.find((m) => m.role === "tool")!;
    const text = JSON.stringify(toolMessage);
    expect(text).toContain("key=[]");
    expect(text).toContain("plain=[plain-visible]");
    expect(text).not.toContain(ODD_VALUE);
  });
});
