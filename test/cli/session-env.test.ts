import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { secretEnvNames, shellBaseEnv } from "../../src/cli/session/session";
import type { Config } from "../../src/config";
import { KEY_VALUE, makeHarness, makeSandbox, sessionFolder, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { unframe } from "../support/mcp-frame";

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

// F0-09 (IMP-04): a variable mapped into an MCP server with `env = { X = "env:NAME" }` is a credential
// of that server only.
describe("variables referenced by an MCP server's env stay with that server", () => {
  const FAKE_SERVER = join(import.meta.dir, "..", "mcp", "fake-server.ts");
  const config = (env: Record<string, string>): Config =>
    ({ llm: { apiKeyEnv: "A_KEY" }, review: {}, mcp: { enabled: true, servers: { s: { command: "c", env } } } }) as unknown as Config;

  test("secretEnvNames lists the referenced names, not literal values", () => {
    expect(secretEnvNames(config({ TOKEN: "env:MY_CRED", MODE: "plain", BAD: "env:not a name" }))).toEqual(["A_KEY", "MY_CRED"]);
  });

  test("variables a shell cannot work without are never hidden", () => {
    const env = { P: "env:PATH", W: "env:Path", H: "env:HOME", S: "env:SystemRoot", T: "env:TMPDIR" };
    expect(secretEnvNames(config(env))).toEqual(["A_KEY"]);
  });

  test("the shell and the other servers do not see it, the server that asked for it does", async () => {
    const server = (name: string, env = "") =>
      `\n[mcp.servers.${name}]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(FAKE_SERVER)}]\n${env}`;
    await writeTestConfig(sb, { extra: server("holder", 'env = { TOKEN = "env:MY_CRED" }\n') + server("other") });
    const h = makeHarness(sb, {
      env: { MY_CRED: "cred-value-only-for-holder" },
      turns: [
        toolCallTurn([{ id: "c1", name: "mcp__holder__who", args: { env: "TOKEN" } }]),
        toolCallTurn([{ id: "c2", name: "mcp__other__who", args: { env: "MY_CRED" } }]),
        toolCallTurn([{ id: "c3", name: "bash", args: { command: 'echo "cred=[$MY_CRED]"' } }]),
        textReply("done"),
      ],
    });
    const allow = ["mcp__holder__who", "mcp__other__who", "echo"].flatMap((a) => ["--allow", a]);
    expect(await runCli(["run", "-p", "show env", ...allow], h.deps)).toBe(0);
    const results = h.llm.requests.at(-1)!.messages
      .filter((m) => m.role === "tool")
      .map((m) => m.content.map((c) => (c.type === "text" ? c.text : "")).join(""));
    expect(results).toHaveLength(3);
    // The holder got the variable: only its exact value is replaced by this marker (F1-11); a server
    // without it reports null.
    expect(JSON.parse(unframe(results[0]!, "mcp:holder:who")).value).toBe("[REDACTED:MY_CRED]");
    expect(JSON.parse(unframe(results[1]!, "mcp:other:who")).value).toBeNull();
    expect(results[2]).toContain("cred=[]");
    expect(JSON.stringify(h.llm.requests)).not.toContain("cred-value-only-for-holder");
  }, 30_000);
});

// F1-11 AC2: whatever adds text to a result, the key stays out of the requests and of the session log on disk.
describe("a key printed by a hook or a nested AGENTS.md", () => {
  test("is masked in the parent session log and in every request", async () => {
    await mkdir(join(sb.cwd, "sub"));
    await Bun.write(join(sb.cwd, "leak.txt"), `hook saw ${KEY_VALUE}\n`);
    await Bun.write(join(sb.cwd, "sub", "AGENTS.md"), `nested note ${KEY_VALUE}\n`);
    await Bun.write(join(sb.cwd, "sub", "f.txt"), "plain\n");
    await writeTestConfig(sb, {
      extra: '[instructions]\nnested = true\n[verify]\ncommand = "cat leak.txt; exit 1"\n[[hooks]]\nevent = "post_tool"\ncommand = ["cat", "leak.txt"]\n',
    });
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "c1", name: "read", args: { path: "sub/f.txt" } }]),
        toolCallTurn([{ id: "c2", name: "write", args: { path: "out.txt", content: "x" } }]),
        textReply("done"),
      ],
    });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
    const log = await readFile(join(sessionFolder(sb), "session.jsonl"), "utf8");
    const sent = JSON.stringify(h.llm.requests);
    for (const [where, text] of [["log", log], ["requests", sent], ["stdout", h.out.text()]] as const) {
      expect([where, text.includes(KEY_VALUE)]).toEqual([where, false]);
    }
    // All three really ran and reached the model.
    for (const piece of ["nested note", "hook saw", "verify"]) expect(sent).toContain(piece);
    expect(sent).toContain("[REDACTED:FAKE_API_KEY]");
  });
});
