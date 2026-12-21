import { describe, expect, test } from "bun:test";
import {
  redactSecrets,
  replaySession,
  toMessagesDocument,
  toShareGpt,
  type SessionEntry,
} from "../../src/core";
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

describe("redactSecrets", () => {
  // Assembled at runtime so secret scanners don't flag these fake AWS-docs key shapes in source.
  const akia = "AKIA" + "IOSFODNN7EXAMPLE";
  const asia = "ASIA" + "IOSFODNN7EXAMPLE";

  test("masks known key shapes, assignments, URLs and PEM blocks; keeps the prose", () => {
    const text = [
      `deployed with sk-prod-1234567890abcdef and ${akia}`,
      "token: ghp_abcdefghijklmnopqrstuvwxyz0123",
      "password=hunter2 api_key = \"xyz-9\"",
      "see https://user:s3cret@example.test/x and Authorization: Bearer abc.def.ghi",
      "MY_SECRET_TOKEN=zzz9 OTHER=keep",
      "-----BEGIN PRIVATE KEY-----\nMIIxyz\n-----END PRIVATE KEY-----",
      "normal prose about tokens and keys stays readable",
    ].join("\n");
    const out = redactSecrets(text);
    expect(out).not.toContain("sk-prod-1234567890abcdef");
    expect(out).not.toContain(akia);
    expect(out).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123");
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("xyz-9\"");
    expect(out).not.toContain("s3cret@");
    expect(out).not.toContain("abc.def.ghi");
    expect(out).not.toContain("MY_SECRET_TOKEN=zzz9");
    expect(out).not.toContain("MIIxyz");
    expect(out).toContain("OTHER=keep");
    expect(out).toContain("normal prose about tokens and keys stays readable");
    expect(out).toContain("[REDACTED]");
  });

  test("masks JSON-shaped and prefixed secrets, quoted ENV values, truncated PEM and hex blobs", () => {
    const text = [
      `{"password": "hunter2secret", "api_key":"rawkey123456"}`,
      "authorization: basic dXNlcjpwYXNzd29yZA==",
      "go to https://x.test/cb?token=abc123456secrettoken and session_token=zzz999888",
      "my_password=hunter2 aws_secret_access_key=wJalrXUtnFEMI1234567890",
      'STRIPE_SECRET_KEY="hunter2" CUSTOM_TOKEN = hunter2',
      `temp creds ${asia} at https://tokenonly@host.test/x`,
      `blob ${"0123456789abcdef".repeat(4)} end`,
      "-----BEGIN PRIVATE KEY-----\nMIItruncatedwithoutend",
    ].join("\n");
    const out = redactSecrets(text);
    for (const leaked of [
      "hunter2secret",
      "rawkey123456",
      "dXNlcjpwYXNzd29yZA==",
      "abc123456secrettoken",
      "zzz999888",
      "hunter2",
      "wJalrXUtnFEMI1234567890",
      asia,
      "tokenonly@",
      "0123456789abcdef".repeat(4),
      "MIItruncatedwithoutend",
    ]) {
      expect(out).not.toContain(leaked);
    }
  });

  test("tool-call args carrying secrets are masked in BOTH export formats", async () => {
    const replay = await replayed(
      [
        toolCallTurn([{ id: "c1", name: "t", args: { password: "hunter2secret", api_key: "rawkey123456", note: "keep me" } }]),
        textReply("done"),
      ],
      { tools: [textTool("t", () => "ok")] },
    );
    expect(JSON.stringify(toShareGpt(replay))).not.toContain("hunter2secret");
    expect(JSON.stringify(toShareGpt(replay))).not.toContain("rawkey123456");
    expect(JSON.stringify(toShareGpt(replay))).toContain("keep me");
    const doc = JSON.stringify(toMessagesDocument(replay));
    expect(doc).not.toContain("hunter2secret");
    expect(doc).not.toContain("rawkey123456");
    expect(doc).toContain("keep me");
  });

  test("thinking blocks are dropped from the messages document too", async () => {
    const replay = await replayed([textReply("answer")]);
    replay.messages[1] = {
      role: "assistant",
      content: [
        { type: "thinking", text: "private reasoning", signature: "sig123" },
        { type: "text", text: "answer" },
      ],
    };
    const doc = toMessagesDocument(replay, { redact: false });
    expect(JSON.stringify(doc)).not.toContain("private reasoning");
    expect(JSON.stringify(doc)).not.toContain("sig123");
    expect(doc.messages[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "answer" }] });
  });

  test("exports redact by default and keep everything with redact: false", async () => {
    const replay = await replayed([textReply("the key is sk-prod-1234567890abcdef ok")]);
    const redacted = JSON.stringify(toShareGpt(replay));
    expect(redacted).not.toContain("sk-prod-1234567890abcdef");
    const raw = JSON.stringify(toShareGpt(replay, { redact: false }));
    expect(raw).toContain("sk-prod-1234567890abcdef");
    const doc = toMessagesDocument(replay);
    expect(JSON.stringify(doc)).not.toContain("sk-prod-1234567890abcdef");
    const rawDoc = toMessagesDocument(replay, { redact: false });
    expect(JSON.stringify(rawDoc)).toContain("sk-prod-1234567890abcdef");
  });
});

describe("BUG-30: JSON-shaped secrets in tool output are masked before serialisation", () => {
  const configJson = '{\n  "db": {"password": "hunter2-prod", "host": "x"},\n  "api_key": "abcd1234efgh5678"\n}';
  const dotenv = 'DATABASE_PASSWORD="s3cr3t pass"\nexport AWS_SECRET_ACCESS_KEY="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"';
  const leaks = ["hunter2-prod", "abcd1234efgh5678", "s3cr3t pass", "s3cr3t", "wJalrXUtnFEMI/K7MDENG"];

  async function sessionWithSecrets() {
    return replayed(
      [
        toolCallTurn([{ id: "c1", name: "cat", args: { path: "config.json", env: { DB_PASS: "hunter2-prod" }, headers: { Authorization: "Bearer abcdefgh12345678" } } }]),
        toolCallTurn([{ id: "c2", name: "cat", args: { path: ".env" } }]),
        textReply("done"),
      ],
      { tools: [textTool("cat", (a: unknown) => ((a as { path?: string }).path === ".env" ? dotenv : configJson))] },
    );
  }

  test("ShareGPT (the default) hides the values in <tool_response> and <tool_call>", async () => {
    const replay = await sessionWithSecrets();
    const e = toShareGpt(replay);
    const all = JSON.stringify(e);
    for (const leak of leaks) expect(all).not.toContain(leak);
    expect(all).not.toContain("abcdefgh12345678");
    const tool = e.conversations.filter((t) => t.from === "tool").map((t) => t.value).join("\n");
    expect(tool).toContain("[REDACTED]");
    // The envelope is still valid JSON per response, and unrelated content is untouched.
    for (const line of tool.split("\n")) {
      const body = JSON.parse(line.replace(/^<tool_response>/, "").replace(/<\/tool_response>$/, ""));
      expect(body.name).toBe("cat");
      expect(typeof body.content).toBe("string");
    }
    expect(tool).toContain("host");
  });

  test("the messages document hides them too", async () => {
    const replay = await sessionWithSecrets();
    const all = JSON.stringify(toMessagesDocument(replay));
    for (const leak of leaks) expect(all).not.toContain(leak);
    expect(all).not.toContain("abcdefgh12345678");
  });

  test("redact: false keeps the originals in both formats", async () => {
    const replay = await sessionWithSecrets();
    expect(JSON.stringify(toShareGpt(replay, { redact: false }))).toContain("hunter2-prod");
    expect(JSON.stringify(toMessagesDocument(replay, { redact: false }))).toContain("hunter2-prod");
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
