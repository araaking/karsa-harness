// `GET /api/sessions/:id/history`: the conversation of a stored session, read without starting it and
// without touching its log (another Karsa may be writing it), with every long part cut.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { sessionDir, sessionLogPath } from "../../src/config";
import { createFileSink, type SessionHeader } from "../../src/core";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type StartWebOptions, type Web } from "./web-support";

let sb: Sandbox;
let web: Web | undefined;

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await web?.server.close();
  web = undefined;
  await sb.cleanup();
});

async function start(turns: Turn[] = [], options: StartWebOptions = {}): Promise<Web> {
  web = await startWeb(sb, turns, options);
  return web;
}

async function call(method: string, path: string, body?: unknown): Promise<{ status: number; data: any; bytes: number; text: string }> {
  const res = await fetch(`${web!.base}${path}`, {
    method,
    headers: webHeaders(web!.server.token),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, data: JSON.parse(text), bytes: Buffer.byteLength(text), text };
}

const history = (id: string, query = "") => call("GET", `/api/sessions/${id}/history${query}`);

type Entry = [type: string, data: unknown];

const header = (id: string, cwd: string): SessionHeader => ({ type: "session", version: 1, id, createdAt: 0, cwd, model: "fake-model" });
const envelope = ([type, data]: Entry, i: number) => ({ type, seq: i + 1, time: 0, data });

const user = (text: string): Entry => ["user/message", { text }];
const assistant = (...content: object[]): Entry => [
  "assistant/message",
  { message: { role: "assistant", content, stopReason: "end_turn" }, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
];
const says = (text: string): Entry => assistant({ type: "text", text });
const calls = (id: string, name: string, args: unknown): Entry => assistant({ type: "tool_call", id, name, args });
const result = (toolCallId: string, text: string): Entry => [
  "tool/result",
  { toolCallId, isError: false, content: [{ type: "text", text }] },
];

/** A stored session written by hand; returns its folder. */
async function writeLog(id: string, entries: Entry[], cwd: string = sb.cwd): Promise<string> {
  const dir = sessionDir(sb.home, cwd, id, Date.UTC(2026, 0, 1));
  await mkdir(dir, { recursive: true });
  const lines = [header(id, cwd), ...entries.map(envelope)];
  await Bun.write(sessionLogPath(dir), lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
  return dir;
}

describe("GET /api/sessions/:id/history", () => {
  test("a stored session comes back in order, and reading it does not start it", async () => {
    await Bun.write(join(sb.cwd, "note.txt"), "hello from the note\n");
    await start([toolCallTurn([{ id: "r1", name: "read", args: { path: "note.txt" } }], { text: "Let me look." }), textReply("done")]);
    const id = (await call("POST", "/api/sessions", { cwd: sb.cwd })).data.sessionId as string;
    expect((await call("POST", `/api/sessions/${id}/prompt`, { text: "what is in the note?" })).data.stopReason).toBe("end_turn");
    // A live session's history is its log too.
    expect((await history(id)).data.items).toHaveLength(5);
    await call("DELETE", `/api/sessions/${id}`);
    const modelCalls = web!.h.llm.calls;

    const res = await history(id);

    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ sessionId: id, cwd: sb.cwd, title: "what is in the note?", omitted: 0 });
    expect(res.data.items.map((item: { kind: string }) => item.kind)).toEqual([
      "user",
      "assistant_text",
      "tool_call",
      "tool_result",
      "assistant_text",
    ]);
    expect(res.data.items[0]).toEqual({ kind: "user", text: "what is in the note?" });
    expect(res.data.items[2]).toEqual({ kind: "tool_call", id: "r1", name: "read", args: { path: "note.txt" } });
    expect(res.data.items[3]).toMatchObject({ kind: "tool_result", id: "r1", isError: false });
    expect(res.data.items[3].text).toContain("hello from the note");
    expect(res.text).not.toContain("clipped");

    expect((await call("GET", `/api/sessions/${id}`)).status).toBe(404);
    expect((await call("GET", "/api/sessions")).data.sessions[0]).toMatchObject({ sessionId: id, state: "idle" });
    expect(web!.h.llm.calls).toBe(modelCalls);
  });

  test("the title is the saved one when there is one, and absent when there is nothing to name it by", async () => {
    const named = await writeLog("named", [user("first prompt")]);
    await Bun.write(join(named, "title.txt"), "My title");
    await writeLog("blank", [says("no prompt")]);
    await start();

    expect((await history("named")).data.title).toBe("My title");
    expect((await history("blank")).data).not.toHaveProperty("title");
  });

  test("a 1 MB tool result is cut at 8,000 characters and marked, and the whole answer stays under 100 KB", async () => {
    await writeLog("big", [user("go"), calls("c1", "bash", { command: "yes" }), result("c1", "z".repeat(1_000_000))]);
    await start();

    const res = await history("big");

    expect(res.status).toBe(200);
    expect(res.data.items[2]).toEqual({ kind: "tool_result", id: "c1", isError: false, text: "z".repeat(8000), clipped: true });
    expect(res.data.items[0]).not.toHaveProperty("clipped");
    expect(res.data.items[1]).not.toHaveProperty("clipped");
    expect(res.bytes).toBeLessThan(100_000);
  });

  test("strings in arguments are cut where they are: the structure stays", async () => {
    const long = "x".repeat(20_000);
    const edits = Array.from({ length: 50 }, () => ({ oldText: long, newText: long }));
    await writeLog("args", [
      user("go"),
      calls("e1", "edit", { path: "a.txt", edits }),
      calls("w1", "write", { path: "b.txt", content: "x".repeat(8000) }),
      calls("p1", "apply_patch", { files: [{ path: "c.txt", op: "create", content: long }] }),
    ]);
    await start();

    const [, edit, write, patch] = (await history("args")).data.items;

    // The largest `edit` the tool takes: all 50 pairs are there.
    const cut = "x".repeat(8000);
    expect(edit.args).toEqual({ path: "a.txt", edits: Array.from({ length: 50 }, () => ({ oldText: cut, newText: cut })) });
    expect(edit.clipped).toBe(true);
    expect(write).toEqual({ kind: "tool_call", id: "w1", name: "write", args: { path: "b.txt", content: cut } });
    expect(patch.args).toEqual({ files: [{ path: "c.txt", op: "create", content: cut }] });
    expect(patch.clipped).toBe(true);
  });

  test("a cut never splits a character in two", async () => {
    const text = `${"a".repeat(7999)}\u{1F600}tail`;
    await writeLog("emoji", [calls("c1", "bash", { command: text }), result("c1", text)]);
    await start();

    const [made, got] = (await history("emoji")).data.items;

    expect(made.args.command).toBe("a".repeat(7999));
    expect(got.text).toBe("a".repeat(7999));
  });

  test("a message is kept whole well past 8,000 characters, and cut only when enormous", async () => {
    await writeLog("talk", [user("u".repeat(50_000)), says("s".repeat(300_000))]);
    await start();

    const [asked, answered] = (await history("talk")).data.items;

    expect(asked).toEqual({ kind: "user", text: "u".repeat(50_000) });
    expect(answered).toEqual({ kind: "assistant_text", text: "s".repeat(200_000), clipped: true });
  });

  test("odd arguments are bounded: very many entries, very deep, and a key named __proto__", async () => {
    let deep: unknown = "bottom";
    for (let i = 0; i < 2000; i++) deep = [deep];
    const many = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`key${i}`, "v".repeat(20)]));
    const dir = await writeLog("odd", [
      calls("m1", "t", { list: Array.from({ length: 500_000 }, () => "abcdefgh"), path: "kept.txt" }),
      calls("m2", "t", many),
      calls("m3", "t", { deep }),
    ]);
    const proto = `{"type":"assistant/message","seq":4,"time":0,"data":{"message":{"role":"assistant","content":[{"type":"tool_call","id":"m4","name":"t","args":{"__proto__":{"a":1},"b":2}}]}}}\n`;
    await appendFile(sessionLogPath(dir), proto);
    await start();

    const one = await history("odd", "?limit=1");
    expect(one.text).toContain('"args":{"__proto__":{"a":1},"b":2}');

    const deepOne = (await history("odd", "?limit=2")).data.items[0];
    expect(deepOne.clipped).toBe(true);
    expect(JSON.stringify(deepOne.args)).not.toContain("bottom");

    const res = await history("odd");
    expect(res.status).toBe(200);
    expect(res.bytes).toBeLessThan(4_100_000);
    // The newest items fit; the one before them is left out and counted.
    expect(res.data.items.map((item: { id: string }) => item.id)).toEqual(["m2", "m3", "m4"]);
    expect(res.data.omitted).toBe(1);
    const [wideKeys] = res.data.items;
    expect(wideKeys.clipped).toBe(true);
    expect(Object.keys(wideKeys.args).length).toBeGreaterThan(1000);
    expect(Object.keys(wideKeys.args).length).toBeLessThan(200_000);

    // The oldest one on its own: the list is cut short, and what stands beside it survives.
    await rm(dir, { recursive: true });
    await writeLog("wide", [calls("m1", "t", { list: Array.from({ length: 500_000 }, () => "abcdefgh"), path: "kept.txt" })]);
    const wide = await history("wide");
    expect(wide.data.items[0].clipped).toBe(true);
    expect(wide.data.items[0].args.path).toBe("kept.txt");
    expect(wide.data.items[0].args.list.length).toBeGreaterThan(1000);
    expect(wide.data.items[0].args.list.length).toBeLessThan(500_000);
    expect(wide.bytes).toBeLessThan(4_100_000);
  });

  test("an answer is at most about 4 MB: the oldest items give way, and are counted", async () => {
    await writeLog("heavy", Array.from({ length: 1000 }, (_, i) => result(`c${i}`, "r".repeat(9000))));
    await start();

    const res = await history("heavy", "?limit=1000");

    expect(res.bytes).toBeLessThan(4_100_000);
    expect(res.data.items.length).toBeGreaterThan(400);
    expect(res.data.items.length).toBeLessThan(1000);
    expect(res.data.omitted).toBe(1000 - res.data.items.length);
    expect(res.data.items.at(-1).id).toBe("c999");
    expect(res.data.items[0].id).toBe(`c${res.data.omitted}`);
  });

  test("limit gives the last items: 400 by default, 2000 at most", async () => {
    await writeLog("long", Array.from({ length: 2100 }, (_, i) => user(`m${i}`)));
    await start();
    const page = async (query: string) => {
      const { data } = await history("long", query);
      return [data.items.length, data.omitted, data.items[0].text, data.items.at(-1).text];
    };

    expect(await page("")).toEqual([400, 1700, "m1700", "m2099"]);
    expect(await page("?limit=2")).toEqual([2, 2098, "m2098", "m2099"]);
    expect(await page("?limit=5000")).toEqual([2000, 100, "m100", "m2099"]);
    for (const query of ["?limit=0", "?limit=-1", "?limit=all", "?limit=1.5"]) {
      expect([query, (await history("long", query)).status]).toEqual([query, 400]);
    }
  });

  test("before = omitted walks back to the start, page by page, with nothing missing or twice", async () => {
    await writeLog("long", Array.from({ length: 25 }, (_, i) => user(`m${i}`)));
    await start();
    const pages: string[][] = [];
    let query = "?limit=10";
    for (;;) {
      const { data } = await history("long", query);
      pages.unshift(data.items.map((i: { text: string }) => i.text));
      if (data.omitted === 0) break;
      query = `?limit=10&before=${data.omitted}`;
    }
    expect(pages.map((p) => p.length)).toEqual([5, 10, 10]);
    expect(pages.flat()).toEqual(Array.from({ length: 25 }, (_, i) => `m${i}`));
    const none = await history("long", "?before=0");
    expect([none.data.items, none.data.omitted]).toEqual([[], 0]);
    expect((await history("long", "?before=999&limit=1")).data).toMatchObject({ items: [{ text: "m24" }], omitted: 24 });
    expect((await history("long", "?before=-1")).status).toBe(400);
  });

  test("a log another Karsa is writing, last line half there, is read and left as it was", async () => {
    const dir = sessionDir(sb.home, sb.cwd, "open", Date.UTC(2026, 0, 1));
    const path = sessionLogPath(dir);
    // As `karsa chat` holds it: one open handle and the writer lock.
    const sink = createFileSink(path);
    await sink.append(header("open", sb.cwd));
    await sink.append({ type: "user/message", seq: 1, time: 0, data: { text: "still typing" } });
    await appendFile(path, '{"type":"assistant/message","seq":2,"time":0,"data":{"message":{"role":"assi');
    const before = await readFile(path);
    const lock = await readFile(`${path}.lock`, "utf8");
    const written = (await stat(path)).mtimeMs;
    try {
      await start();

      const res = await history("open");

      expect(res.status).toBe(200);
      expect(res.data.items).toEqual([{ kind: "user", text: "still typing" }]);
      expect((await readFile(path)).equals(before)).toBe(true);
      expect((await stat(path)).mtimeMs).toBe(written);
      expect(await readFile(`${path}.lock`, "utf8")).toBe(lock);
    } finally {
      await sink.close();
    }
  });

  test("reading takes no lock", async () => {
    const dir = await writeLog("quiet", [user("hi")]);
    await start();
    expect((await history("quiet")).status).toBe(200);
    expect(existsSync(`${sessionLogPath(dir)}.lock`)).toBe(false);
  });

  test("an id that two projects hold is 409", async () => {
    const other = join(sb.root, "other-project");
    await writeLog("twice", [user("here")]);
    await writeLog("twice", [user("there")], other);
    await start();

    const res = await history("twice");

    expect(res.status).toBe(409);
    expect(res.data.error).toContain("more than one project");
  });

  test("an id shaped like a path is 400, and one that names no stored log is 404", async () => {
    await mkdir(sessionDir(sb.home, sb.cwd, "nolog", Date.UTC(2026, 0, 1)), { recursive: true });
    await writeLog("real", [user("hi")]);
    await start();

    for (const id of ["..%2F..%2Fetc%2Fpasswd", "a%5Cb", "session.jsonl", "%2Ftmp%2Fx", "%E0%A4%A"]) {
      expect([id, (await history(id)).status]).toEqual([id, 400]);
    }
    for (const id of ["nothing", "last", "nolog"]) {
      expect([id, (await history(id)).status]).toEqual([id, 404]);
    }
    expect((await history("real")).status).toBe(200);
  });

  test("it needs the token, is a GET, and answers only after setup", async () => {
    await writeLog("real", [user("hi")]);
    await start();
    expect((await fetch(`${web!.base}/api/sessions/real/history`)).status).toBe(401);
    expect((await fetch(`${web!.base}/api/sessions/real/history?token=${web!.server.token}`)).status).toBe(401);
    expect((await call("POST", "/api/sessions/real/history", {})).status).toBe(405);
    expect((await call("GET", "/api/sessions/real/history/more")).status).toBe(404);
    await web!.server.close();

    await rm(join(sb.home, "config.toml"));
    await start([], { allowSetup: true, env: { ANTHROPIC_API_KEY: undefined } });
    const res = await history("real");
    expect([res.status, res.data.code]).toEqual([409, "not_configured"]);
  });
});
