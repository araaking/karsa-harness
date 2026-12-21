import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { sessionsRoot } from "../../src/config";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  await Bun.write(join(sb.cwd, "a.txt"), "file body");
});
afterEach(async () => {
  await sb.cleanup();
});

async function makeSession(): Promise<{ dir: string; log: string }> {
  const h = makeHarness(sb, {
    turns: [toolCallTurn([{ id: "r1", name: "read", args: { path: "a.txt" } }], { text: "reading" }), textReply("It says: file body")],
    stdin: scriptedStdin(["what is in a.txt?", "/exit"]),
  });
  expect(await runCli(["chat"], h.deps)).toBe(0);
  const root = sessionsRoot(sb.home, sb.cwd);
  const [name] = await readdir(root);
  const dir = join(root, name!);
  return { dir, log: join(dir, "session.jsonl") };
}

async function exportWith(args: string[], cwd = sb.cwd) {
  const h = makeHarness(sb);
  const code = await runCli(["trajectory", "export", ...args], { ...h.deps, cwd });
  return { code, out: h.out.text(), err: h.err.text() };
}

describe("karsa trajectory export", () => {
  test("sharegpt by default: one JSON line with the conversation, the system prompt, tool call and response", async () => {
    await makeSession();
    const r = await exportWith(["last"]);
    expect(r.code).toBe(0);
    expect(r.out.endsWith("\n")).toBe(true);
    expect(r.out.trimEnd().split("\n")).toHaveLength(1);
    const e = JSON.parse(r.out);
    expect(Object.keys(e).sort()).toEqual(["completed", "conversations", "model", "session_id", "timestamp"]);
    expect(e.model).toBe("fake-model");
    expect(e.session_id).toBe("sess0001");
    expect(e.completed).toBe(true);
    expect(e.conversations.map((t: { from: string }) => t.from)).toEqual(["system", "human", "gpt", "tool", "gpt"]);
    expect(e.conversations[0].value).toContain("You are Karsa");
    // The context blocks the model saw are part of the first human turn.
    expect(e.conversations[1].value).toContain("<environment>");
    expect(e.conversations[1].value).toContain("what is in a.txt?");
    expect(e.conversations[2].value).toContain('<tool_call>{"name":"read","arguments":{"path":"a.txt"}}</tool_call>');
    expect(e.conversations[3].value).toContain("<tool_response>");
    expect(e.conversations[3].value).toContain("file body");
    expect(e.conversations[4].value).toBe("It says: file body");
  });

  test("by id, by path of the log, and by path of the folder: the same result", async () => {
    const { dir, log } = await makeSession();
    const byLast = (await exportWith(["last"])).out;
    expect((await exportWith(["sess0001"])).out).toBe(byLast);
    expect((await exportWith([log])).out).toBe(byLast);
    expect((await exportWith([dir])).out).toBe(byLast);
    // A relative path works from the current folder.
    expect((await exportWith([join("..", "home", "sessions", "..", "sessions", dir.split(/[\\/]/).slice(-2).join("/"), "session.jsonl")])).out).toBe(byLast);
  });

  test("exporting never changes the log: bytes are identical before and after, for both formats and --out", async () => {
    const { log } = await makeSession();
    const before = await readFile(log);
    await exportWith(["last"]);
    await exportWith(["last", "--format", "messages"]);
    await exportWith(["last", "--out", join(sb.root, "out", "t.jsonl")]);
    const after = await readFile(log);
    expect(Buffer.compare(before, after)).toBe(0);
  });

  test("--format messages: one JSON document with the replayed messages", async () => {
    await makeSession();
    const r = await exportWith(["last", "--format", "messages"]);
    expect(r.code).toBe(0);
    const doc = JSON.parse(r.out);
    expect(doc.session_id).toBe("sess0001");
    expect(doc.system).toContain("You are Karsa");
    expect(doc.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(doc.messages[1].content.some((c: { type: string }) => c.type === "tool_call")).toBe(true);
  });

  test("--out writes the file (creating folders) and keeps stdout empty", async () => {
    await makeSession();
    const target = join(sb.root, "exports", "deep", "t.jsonl");
    const r = await exportWith(["last", "--out", target]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("");
    expect(r.err).toContain("Wrote");
    expect(JSON.parse(await readFile(target, "utf8")).session_id).toBe("sess0001");
    // Relative --out is relative to the working folder.
    await exportWith(["last", "--out", "rel.jsonl"]);
    expect(await Bun.file(join(sb.cwd, "rel.jsonl")).exists()).toBe(true);
  });

  test.skipIf(process.platform === "win32")("--out creates the file 0600, and tightens an existing looser file", async () => {
    await makeSession();
    const target = join(sb.root, "exports", "t.jsonl");
    expect((await exportWith(["last", "--out", target])).code).toBe(0);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    await chmod(target, 0o644);
    expect((await exportWith(["last", "--out", target])).code).toBe(0);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
  });

  test("a JSON/dotenv-shaped secret in a file the agent read does not reach the default export (either format)", async () => {
    await writeFile(join(sb.cwd, "a.txt"), '{"db": {"password": "hunter2-prod"}, "api_key": "abcd1234efgh5678"}\nDATABASE_PASSWORD="s3cr3t pass"\n');
    await makeSession();
    for (const args of [["last"], ["last", "--format", "messages"]]) {
      const r = await exportWith(args);
      expect(r.code).toBe(0);
      for (const leak of ["hunter2-prod", "abcd1234efgh5678", "s3cr3t"]) expect(r.out).not.toContain(leak);
      expect(r.out).toContain("[REDACTED]");
    }
    const raw = await exportWith(["last", "--no-redact"]);
    expect(raw.out).toContain("hunter2-prod");
  });

  test("works without a config file (it only reads the log)", async () => {
    await makeSession();
    await Bun.file(join(sb.home, "config.toml")).delete();
    expect((await exportWith(["last"])).code).toBe(0);
  });

  test("a log from an older Karsa without a system line has no system turn", async () => {
    const { log } = await makeSession();
    const lines = (await readFile(log, "utf8")).split("\n");
    const header = JSON.parse(lines[0]!);
    delete header.system;
    lines[0] = JSON.stringify(header);
    await Bun.write(log, lines.join("\n"));
    const e = JSON.parse((await exportWith(["last"])).out);
    expect(e.conversations[0].from).toBe("human");
    expect(e).not.toHaveProperty("system");
  });

  test("errors: no session, bad format, missing or extra argument, unknown subcommand, bad path, bad log", async () => {
    const none = await exportWith(["last"]);
    expect(none.code).toBe(1);
    expect(none.err).toContain("no sessions");
    const { log } = await makeSession();
    expect((await exportWith(["nope"])).code).toBe(1);
    const fmt = await exportWith(["last", "--format", "xml"]);
    expect(fmt.code).toBe(2);
    expect(fmt.err).toContain('unknown format "xml"');
    expect((await exportWith([])).code).toBe(2);
    expect((await exportWith(["last", "extra"])).code).toBe(2);
    const missing = await exportWith([join(sb.root, "nowhere", "session.jsonl")]);
    expect(missing.code).toBe(1);
    await Bun.write(join(sb.root, "junk.jsonl"), "not a log\n");
    const junk = await exportWith([join(sb.root, "junk.jsonl")]);
    expect(junk.code).toBe(1);
    expect(junk.err).toContain("not a Karsa session log");
    const h = makeHarness(sb);
    expect(await runCli(["trajectory", "frobnicate"], h.deps)).toBe(2);
    expect(await runCli(["trajectory"], h.deps)).toBe(2);
    expect(await Bun.file(log).exists()).toBe(true);
  });

  test("help", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["trajectory", "--help"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("karsa trajectory export <session>");
    const h2 = makeHarness(sb);
    expect(await runCli(["help", "trajectory"], h2.deps)).toBe(0);
    expect(h2.out.text()).toContain("sharegpt");
    const h3 = makeHarness(sb);
    await runCli(["--help"], h3.deps);
    expect(h3.out.text()).toContain("trajectory");
  });

  test("a torn last line is left out with a warning, and the file is untouched", async () => {
    const { log } = await makeSession();
    const text = (await readFile(log, "utf8")) + '{"type":"tool/res';
    await Bun.write(log, text);
    const r = await exportWith(["last"]);
    expect(r.code).toBe(0);
    expect(r.err).toContain("cut off");
    expect(await readFile(log, "utf8")).toBe(text);
  });
});
