import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSink, createMemorySink, type SessionEntry, type SessionSink } from "../../src/core";
import { entriesOfType, makeAgent, ok, textTool, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

describe("session log: header and envelopes", () => {
  test("header is first, has version 1 and the plain data from the options", async () => {
    const h = makeAgent([textReply("hi")]);
    await h.agent.prompt("x");
    expect(h.sink.entries[0]).toEqual({
      type: "session",
      version: 1,
      id: "sess-1",
      createdAt: 1000,
      cwd: "/work",
      model: "fake-model",
      system: "You are a test.",
    });
  });

  test("seq is strictly increasing from 1 and time comes from the injected clock", async () => {
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("done")], { tools: [t] });
    await h.agent.prompt("one");
    await h.agent.prompt("two").catch(() => {});
    const envelopes = h.sink.entries.slice(1) as Extract<SessionEntry, { seq: number }>[];
    expect(envelopes.length).toBeGreaterThan(5);
    envelopes.forEach((e, i) => expect(e.seq).toBe(i + 1));
    // The fake clock ticks once per call, so times are strictly increasing too.
    for (let i = 1; i < envelopes.length; i++) {
      expect((envelopes[i] as { time: number }).time).toBeGreaterThan((envelopes[i - 1] as { time: number }).time);
    }
    expect((envelopes[0] as { time: number }).time).toBeGreaterThanOrEqual(1001);
  });

  test("header is written once across prompts; seq continues", async () => {
    const h = makeAgent([textReply("a"), textReply("b")]);
    await h.agent.prompt("1");
    await h.agent.prompt("2");
    expect(entriesOfType(h.sink.entries, "session")).toHaveLength(1);
    const seqs = h.sink.entries.slice(1).map((e) => (e as { seq: number }).seq);
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  });

  test("entry order for a tool run, with turn/end once per prompt", async () => {
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: { a: 1 } }]), textReply("done")], { tools: [t] });
    await h.agent.prompt("go");
    expect(h.sink.entries.map((e) => e.type)).toEqual([
      "session",
      "user/message",
      "assistant/message",
      "tool/call",
      "permission/decision",
      "tool/result",
      "assistant/message",
      "turn/end",
    ]);
    expect(entriesOfType(h.sink.entries, "tool/call")[0]).toMatchObject({
      data: { toolCallId: "c1", name: "t", args: { a: 1 } },
    });
    expect(entriesOfType(h.sink.entries, "turn/end")[0]).toMatchObject({ data: { reason: "end_turn" } });
    expect(entriesOfType(h.sink.entries, "memory/capture")).toHaveLength(0);
  });

  test("assistant/message holds message, usage and cost (cost omitted when unknown)", async () => {
    const known = makeAgent([textReply("hi")], { costOf: () => 0.25 });
    await known.agent.prompt("x");
    expect(entriesOfType(known.sink.entries, "assistant/message")[0]).toMatchObject({
      data: { usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 }, cost: 0.25, message: { role: "assistant" } },
    });
    const unknown = makeAgent([textReply("hi")]);
    await unknown.agent.prompt("x");
    const data = (entriesOfType(unknown.sink.entries, "assistant/message")[0] as { data: object }).data;
    expect("cost" in data).toBe(false);
  });

  test("tool/result copies outputPath from details when it is a string", async () => {
    const withPath = toolWith("a", async () => ok("big", { details: { outputPath: "/out/1.txt" } }));
    const badPath = toolWith("b", async () => ok("x", { details: { outputPath: 42 } }));
    const h = makeAgent(
      [
        toolCallTurn([
          { id: "a1", name: "a", args: {} },
          { id: "b1", name: "b", args: {} },
        ]),
        textReply("ok"),
      ],
      { tools: [withPath, badPath] },
    );
    await h.agent.prompt("go");
    const [r1, r2] = entriesOfType(h.sink.entries, "tool/result") as { data: Record<string, unknown> }[];
    expect(r1?.data).toEqual({ toolCallId: "a1", isError: false, content: [{ type: "text", text: "big" }], outputPath: "/out/1.txt" });
    expect(r2?.data).toEqual({ toolCallId: "b1", isError: false, content: [{ type: "text", text: "x" }] });
  });

  test("turn/end carries detail for guard stops", async () => {
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c", name: "t", args: {} }])], {
      tools: [t],
      costOf: () => 5,
      limits: { maxCostUsd: 1 },
    });
    await h.agent.prompt("go");
    expect(entriesOfType(h.sink.entries, "turn/end")[0]).toMatchObject({
      data: { reason: "max_turn_requests", detail: "max_cost" },
    });
  });

  test("a sink that throws goes to onInternalError and does not stop the loop", async () => {
    const sink: SessionSink = {
      async append() {
        throw new Error("disk full");
      },
    };
    const h = makeAgent([textReply("hi")], { sink });
    const r = await h.agent.prompt("x");
    expect(r).toEqual({ stopReason: "end_turn" });
    expect(h.errors.length).toBeGreaterThan(0);
    expect((h.errors[0] as Error).message).toBe("disk full");
  });

  test("logMemoryCapture appends a memory/capture entry with the next seq", async () => {
    const h = makeAgent([textReply("hi")]);
    await h.agent.prompt("x");
    const before = h.sink.entries.length;
    await h.agent.logMemoryCapture({ captured: true, episode_id: 7 });
    const last = h.sink.entries[before] as { type: string; seq: number; data: unknown };
    expect(last.type).toBe("memory/capture");
    expect(last.data).toEqual({ captured: true, episode_id: 7 });
    expect(last.seq).toBe((h.sink.entries[before - 1] as { seq: number }).seq + 1);
  });

  test("works without a sink", async () => {
    const h = makeAgent([textReply("hi")], { sink: undefined });
    expect((await h.agent.prompt("x")).stopReason).toBe("end_turn");
  });
});

describe("sinks", () => {
  test("createMemorySink keeps entries in order", async () => {
    const sink = createMemorySink();
    await sink.append({ type: "session", version: 1, id: "a", createdAt: 1, cwd: "/", model: "m" });
    await sink.append({ type: "turn/end", seq: 1, time: 2, data: { reason: "end_turn" } });
    expect(sink.entries.map((e) => e.type)).toEqual(["session", "turn/end"]);
  });

  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });

  test("createFileSink writes valid JSON lines (creating the parent folder)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "karsa-log-test-"));
    dirs.push(dir);
    const path = join(dir, "nested", "session.jsonl");
    const t = textTool("t", () => "r");
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "t", args: {} }]), textReply("zażółć ✓")], {
      tools: [t],
      sink: createFileSink(path),
    });
    await h.agent.prompt("go");
    const raw = await readFile(path, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    const lines = raw.trimEnd().split("\n");
    const parsed = lines.map((l) => JSON.parse(l) as { type: string; seq?: number; version?: number });
    expect(parsed[0]).toMatchObject({ type: "session", version: 1, id: "sess-1" });
    expect(parsed.slice(1).map((e) => e.seq)).toEqual(parsed.slice(1).map((_, i) => i + 1));
    expect(parsed.map((e) => e.type)).toContain("permission/decision");
    expect(raw).toContain("zażółć ✓");
    expect(h.errors).toEqual([]);
  });

  test("createFileSink appends across calls", async () => {
    const dir = await mkdtemp(join(tmpdir(), "karsa-log-test-"));
    dirs.push(dir);
    const path = join(dir, "s.jsonl");
    const sink = createFileSink(path);
    await sink.append({ type: "session", version: 1, id: "a", createdAt: 1, cwd: "/", model: "m" });
    await sink.append({ type: "turn/end", seq: 1, time: 2, data: { reason: "end_turn" } });
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    expect(lines).toHaveLength(2);
  });

  // File modes are POSIX only; on Windows Node ignores them.
  test.skipIf(process.platform === "win32")("createFileSink creates the log 0600 and its new folders 0700", async () => {
    const dir = await mkdtemp(join(tmpdir(), "karsa-log-test-"));
    dirs.push(dir);
    const path = join(dir, "sessions", "sess0001", "session.jsonl");
    const sink = createFileSink(path);
    await sink.append({ type: "session", version: 1, id: "a", createdAt: 1, cwd: "/", model: "m" });
    await sink.append({ type: "turn/end", seq: 1, time: 2, data: { reason: "end_turn" } });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "sessions", "sess0001"))).mode & 0o777).toBe(0o700);
    expect((await stat(join(dir, "sessions"))).mode & 0o777).toBe(0o700);
  });
});
