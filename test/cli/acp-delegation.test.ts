// ACP delegation against the real front-end in process: the client's fs and terminal (when
// advertised) back the read/write/bash tools, set_mode changes the offered tools live, and
// additionalDirectories widen the read-without-asking folder.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { AcpPeer, tick } from "../acp/helpers";
import { schemaProblems } from "../acp/schema";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
let opened: { peer: AcpPeer; exit: Promise<number> }[] = [];
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
  opened = [];
});
afterEach(async () => {
  for (const o of opened) {
    o.peer.end();
    await Promise.race([o.exit, tick(15_000)]);
  }
  await sb.cleanup();
  // The fs and terminal requests (and everything else sent) conform to the ACP v1 schema.
  expect(opened.flatMap((o) => schemaProblems(o.peer))).toEqual([]);
});

async function start(turns: Turn[], clientCapabilities: unknown) {
  const peer = new AcpPeer();
  const h = makeHarness(sb, { turns, stdin: peer.stdin });
  h.deps.stdout = peer.stdout;
  const exit = runCli(["acp"], h.deps);
  opened.push({ peer, exit });
  await peer.request("initialize", { protocolVersion: 1, clientCapabilities });
  return { peer, h };
}

const allow = () => ({ outcome: { outcome: "selected", optionId: "allow_once" } });
const sessionNew = (peer: AcpPeer, extra: Record<string, unknown> = {}) =>
  peer.call("session/new", { cwd: sb.cwd, mcpServers: [], ...extra });
const prompt = (peer: AcpPeer, sessionId: string, text = "go") =>
  peer.request("session/prompt", { sessionId, prompt: [{ type: "text", text }] });

describe("acp client fs delegation", () => {
  test("read is served by fs/read_text_file when the client advertises it", async () => {
    const seen: unknown[] = [];
    const { peer, h } = await start(
      [toolCallTurn([{ id: "r1", name: "read", args: { path: "remote.txt" } }]), textReply("got it")],
      { fs: { readTextFile: true, writeTextFile: true } },
    );
    peer.handlers["fs/read_text_file"] = (params: any) => {
      seen.push(params);
      return { content: "remote body" };
    };
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(seen).toEqual([{ sessionId, path: join(sb.cwd, "remote.txt") }]);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("remote body");
  });

  // Client reads with local writes: the write is checked against what THIS agent was shown.
  const localRead = (params: any) => ({ content: readFileSync(params.path, "utf8") });
  const toolResult = (requests: { messages: unknown[] }[], id: string) =>
    JSON.stringify(requests.flatMap((r) => r.messages).find((m: any) => m.toolCallId === id));

  test("BUG-51: a sub-agent's client read does not refresh the parent's view", async () => {
    const notes = join(sb.cwd, "notes.md");
    writeFileSync(notes, "v1\n");
    const { peer, h } = await start(
      [
        toolCallTurn([{ id: "p1", name: "read", args: { path: "notes.md" } }]),
        () =>
          (async function* () {
            writeFileSync(notes, "user edit\n");
            yield* toolCallTurn([{ id: "s1", name: "subagent", args: { prompt: "look" } }]);
          })(),
        toolCallTurn([{ id: "c1", name: "read", args: { path: "notes.md" } }]),
        textReply("looked"),
        toolCallTurn([{ id: "p2", name: "write", args: { path: "notes.md", content: "mine\n" } }]),
        textReply("end"),
      ],
      { fs: { readTextFile: true } },
    );
    peer.handlers["fs/read_text_file"] = localRead;
    peer.handlers["session/request_permission"] = allow;
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(toolResult(h.llm.requests, "c1")).toContain("user edit");
    expect(toolResult(h.llm.requests, "p2")).toContain("changed on disk since you last read it");
    expect(readFileSync(notes, "utf8")).toBe("user edit\n");
  });

  test("IMP-05: a partial client read does not allow a local overwrite", async () => {
    const notes = join(sb.cwd, "notes.md");
    writeFileSync(notes, "one\ntwo\nthree\n");
    const { peer, h } = await start(
      [
        toolCallTurn([{ id: "p1", name: "read", args: { path: "notes.md", limit: 1 } }]),
        toolCallTurn([{ id: "p2", name: "write", args: { path: "notes.md", content: "mine\n" } }]),
        textReply("end"),
      ],
      { fs: { readTextFile: true } },
    );
    peer.handlers["fs/read_text_file"] = localRead;
    peer.handlers["session/request_permission"] = allow;
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(toolResult(h.llm.requests, "p2")).toContain("only read in part");
    expect(readFileSync(notes, "utf8")).toBe("one\ntwo\nthree\n");
  });

  test("write goes to fs/write_text_file and creates nothing locally", async () => {
    const seen: unknown[] = [];
    const { peer } = await start(
      [toolCallTurn([{ id: "w1", name: "write", args: { path: "out.txt", content: "hello" } }]), textReply("wrote")],
      { fs: { readTextFile: true, writeTextFile: true } },
    );
    peer.handlers["fs/write_text_file"] = (params: any) => {
      seen.push(params);
      return {};
    };
    peer.handlers["session/request_permission"] = allow;
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(seen).toEqual([{ sessionId, path: join(sb.cwd, "out.txt"), content: "hello" }]);
    expect(existsSync(join(sb.cwd, "out.txt"))).toBe(false);
  });

  test("without the fs capability the local tools are used", async () => {
    const { peer } = await start(
      [toolCallTurn([{ id: "w1", name: "write", args: { path: "local.txt", content: "hi" } }]), textReply("wrote")],
      {},
    );
    peer.handlers["session/request_permission"] = allow;
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(existsSync(join(sb.cwd, "local.txt"))).toBe(true);
  });
});

describe("acp client terminal delegation", () => {
  test("bash runs through terminal/create → wait_for_exit → output → release", async () => {
    const calls: string[] = [];
    const { peer, h } = await start(
      [toolCallTurn([{ id: "b1", name: "bash", args: { command: "echo made-local > made.txt" } }]), textReply("ran")],
      { terminal: true },
    );
    peer.handlers["session/request_permission"] = allow;
    peer.handlers["terminal/create"] = (params: any) => {
      calls.push(`create:${params.command}`);
      return { terminalId: "t1" };
    };
    peer.handlers["terminal/wait_for_exit"] = () => {
      calls.push("wait");
      return { exitStatus: { exitCode: 0 } };
    };
    peer.handlers["terminal/output"] = () => {
      calls.push("output");
      return { output: "term out", exitStatus: { exitCode: 0 } };
    };
    peer.handlers["terminal/release"] = () => {
      calls.push("release");
      return {};
    };
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(calls).toEqual(["create:echo made-local > made.txt", "wait", "output", "release"]);
    const second = JSON.stringify(h.llm.requests[1]!.messages);
    expect(second).toContain("term out");
    expect(second).toContain("[exit 0,");
    expect(existsSync(join(sb.cwd, "made.txt"))).toBe(false); // nothing ran locally
  });
});

describe("acp session controls over the wire", () => {
  test("set_mode minimal drops the write tools for the next prompt and notifies", async () => {
    const { peer, h } = await start([textReply("ok")], {});
    const { sessionId, modes } = await sessionNew(peer);
    expect(modes.currentModeId).toBe("standard");
    expect(await peer.call("session/set_mode", { sessionId, modeId: "minimal" })).toEqual({});
    const [current, options] = peer.updates(sessionId).slice(-2);
    expect(current).toEqual({ sessionUpdate: "current_mode_update", currentModeId: "minimal" });
    expect(options).toMatchObject({ sessionUpdate: "config_option_update" });
    expect(options.configOptions.find((o: any) => o.id === "mode").currentValue).toBe("minimal");
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(h.llm.requests[0]!.tools.map((t) => t.name)).not.toContain("write");
    expect(h.llm.requests[0]!.tools.map((t) => t.name)).toContain("read");
  });

  test("set_config_option thinking flips thought chunks on", async () => {
    const thinkTurn = [
      { type: "thinking_delta" as const, text: "hmm out loud" },
      { type: "text_delta" as const, text: "answer" },
      {
        type: "done" as const,
        message: {
          role: "assistant" as const,
          content: [
            { type: "thinking" as const, text: "hmm out loud" },
            { type: "text" as const, text: "answer" },
          ],
        },
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        stopReason: "end_turn" as const,
      },
    ];
    const { peer } = await start([thinkTurn], {});
    const { sessionId } = await sessionNew(peer);
    const res = await peer.call("session/set_config_option", { sessionId, configId: "thinking", value: "on" });
    expect(res.configOptions.find((o: any) => o.id === "thinking").currentValue).toBe("on");
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(peer.updates(sessionId).some((u: any) => u.sessionUpdate === "agent_thought_chunk")).toBe(true);
  });

  test("additionalDirectories: reads there need no permission question", async () => {
    const other = join(sb.root, "other");
    mkdirSync(other, { recursive: true });
    await Bun.write(join(other, "note.txt"), "shared note body");
    const { peer, h } = await start(
      [toolCallTurn([{ id: "r1", name: "read", args: { path: join(other, "note.txt") } }]), textReply("read it")],
      {},
    );
    // No permission handler: if Karsa asked, the peer would have nothing to answer with.
    const { sessionId } = await sessionNew(peer, { additionalDirectories: [other] });
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("shared note body");
  });

  test("delete removes the stored session log", async () => {
    const { peer } = await start([textReply("one")], {});
    const { sessionId } = await sessionNew(peer);
    expect((await prompt(peer, sessionId)).result).toEqual({ stopReason: "end_turn" });
    const { sessionId: id2 } = { sessionId };
    expect(await peer.call("session/delete", { sessionId: id2 })).toEqual({});
    const list = await peer.call("session/list", {});
    expect(list.sessions.map((s: any) => s.sessionId)).not.toContain(id2);
    expect((await peer.request("session/load", { sessionId: id2, cwd: sb.cwd, mcpServers: [] })).error!.code).toBe(-32002);
  });
});
