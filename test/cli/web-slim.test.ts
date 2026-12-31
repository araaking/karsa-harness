// `?slim=1`: a session's event stream with only what the web page and Karsa Desktop read.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
import type { StreamEvent } from "../../src/core";
import { createSseHub, MAX_KEPT_CHARS, type SseHub } from "../../src/cli/frontends/web/web-hub";
import { renderPage } from "../../src/cli/frontends/web/web-page";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { readUntil, startWeb, webHeaders, type Web } from "./web-support";

interface Got {
  id?: string;
  event?: string;
  data?: any;
}

/** Every whole block of a stream. */
function parse(text: string): Got[] {
  return text.slice(0, text.lastIndexOf("\n\n") + 2).split("\n\n").filter((b) => b !== "").map((block) => {
    const field = (name: string) => block.split("\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
    const data = field("data");
    return { ...(field("id") ? { id: field("id")! } : {}), ...(field("event") ? { event: field("event")! } : {}), ...(data ? { data: JSON.parse(data) } : {}) };
  });
}

function client() {
  let text = "";
  let accept = true;
  let drain: (() => void) | undefined;
  const res = {
    writableLength: 0,
    write: (s: string) => ((text += s), accept),
    once: (_event: string, fn: () => void) => void (drain = fn),
    destroy: () => {},
    end: () => {},
  };
  return {
    res: res as unknown as ServerResponse,
    get raw() {
      return text;
    },
    get got() {
      return parse(text).filter((g) => g.event !== undefined);
    },
    /** A piece of the answer as its text, any other agent event as its type, the rest as its name. */
    get events() {
      return this.got.map((g) => (g.event === "agent" ? (g.data.delta?.text ?? g.data.type) : g.event === "stream" ? g.data : g.event));
    },
    get last() {
      return parse(text).findLast((g) => g.id !== undefined)!.id!;
    },
    block: () => void (accept = false),
    drain() {
      accept = true;
      drain!();
    },
  };
}

function resumable(): SseHub {
  return createSseHub(() => {}, { timers: { after: () => () => {}, every: () => () => {} } });
}

const delta = (t: string): StreamEvent => ({ type: "text_delta", text: t });
const argsDelta: StreamEvent = { type: "tool_call_delta", id: "t1", argsDelta: "{" };
const thinking: StreamEvent = { type: "thinking_delta", text: "hm" };
const agent = (hub: SseHub, data: Record<string, unknown>) => hub.send("agent", data);
const turnEnd = (content: unknown = []) => ({ type: "turn_end", message: { role: "assistant", content }, toolResults: [] });
const toolStart = { type: "tool_execution_start", toolCallId: "t1", toolName: "edit", args: { path: "a" } };
const toolEnd = (content: unknown[], details?: unknown) => ({
  type: "tool_execution_end",
  toolCallId: "t1",
  toolName: "edit",
  result: { content, ...(details !== undefined ? { details } : {}) },
  isError: false,
  durationMs: 4,
});

describe("what a slim subscriber gets", () => {
  const image = { type: "image", data: "QUJD", mediaType: "image/png" };
  const blank = { type: "image", data: "", mediaType: "image/png" };
  const words = { type: "text", text: "hi" };

  test("of each event, while a full one gets it as it is", () => {
    const hub = resumable();
    const slim = client();
    const full = client();
    hub.add(slim.res, [], undefined, true);
    hub.add(full.res, []);
    const user = { role: "user", content: [words, image] };
    const reply = {
      role: "assistant",
      content: [
        { type: "thinking", text: "hm", signature: "s" },
        { type: "opaque", provider: "p", data: { blob: 1 } },
        words,
        { type: "tool_call", id: "t1", name: "edit", args: { path: "a" }, providerData: { x: 1 }, origin: "p" },
      ],
      stopReason: "tool_use",
    };
    const tool = { role: "tool", toolCallId: "t1", content: [words] };
    const sent: Record<string, unknown>[] = [
      { type: "agent_start" },
      { type: "message_start", message: user },
      { type: "message_end", message: user },
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      { type: "message_end", message: reply },
      toolStart,
      { type: "tool_execution_update", toolCallId: "t1", toolName: "edit", partialResult: "…" },
      toolEnd([words, image], { startLine: 7, diff: "-a\n+b" }),
      toolEnd([words], { diff: "-a\n+b" }),
      { type: "message_start", message: tool },
      { type: "message_end", message: tool },
      turnEnd([words]),
      { type: "compaction", droppedMessages: 2, summary: "s" },
      { type: "agent_end", stopReason: "end_turn" },
    ];
    for (const event of sent) agent(hub, event);
    hub.send("notice", "n");

    expect(slim.got.map((g) => g.data)).toEqual([
      { type: "agent_start" },
      { type: "message_start", message: { role: "user", content: [] } },
      { type: "message_end", message: { role: "user", content: [words, blank] } },
      { type: "turn_start" },
      { type: "message_start", message: { role: "assistant", content: [] } },
      {
        type: "message_end",
        message: { role: "assistant", content: [words, { type: "tool_call", id: "t1", name: "edit", args: { path: "a" } }], stopReason: "tool_use" },
      },
      toolStart,
      toolEnd([words, blank], { startLine: 7 }),
      toolEnd([words]),
      { type: "compaction", droppedMessages: 2, summary: "s" },
      { type: "agent_end", stopReason: "end_turn" },
      "n",
    ]);
    expect(full.got.map((g) => g.data)).toEqual([...sent, "n"]);
    // Karsa Desktop tells these apart by their first bytes.
    expect(slim.raw).toContain('data: {"type":"message_start"');
  });

  test("of the streamed pieces, the text only", () => {
    const hub = resumable();
    const slim = client();
    const full = client();
    hub.add(slim.res, [], undefined, true);
    hub.add(full.res, []);
    for (const piece of [thinking, { type: "thinking_end" } as const, delta("a"), { type: "tool_call_start", id: "t1", name: "edit" } as const, argsDelta, { type: "tool_call_end", id: "t1" } as const]) {
      hub.sendDelta(piece);
    }
    expect(slim.got.map((g) => g.data)).toEqual([{ type: "message_update", delta: { type: "text_delta", text: "a" } }]);
    expect(full.got.map((g) => g.data.delta.type)).toEqual(["thinking_delta", "thinking_end", "text_delta", "tool_call_start", "tool_call_delta", "tool_call_end"]);
  });

  test("a slow one has its text merged across what is left out", () => {
    const hub = resumable();
    const slim = client();
    hub.add(slim.res, [], "", true);
    slim.block();
    hub.sendDelta(delta("a")); // the write that reports the full buffer
    hub.sendDelta(delta("b"));
    agent(hub, turnEnd());
    hub.sendDelta(argsDelta);
    hub.sendDelta(delta("c"));
    slim.drain();
    expect(slim.events).toEqual(["a", "bc"]);
  });
});

describe("what is made of an event", () => {
  let made: number;
  const counted = { toJSON: () => ++made };
  beforeEach(() => (made = 0));

  test("nothing, for one a slim-only session does not get; it still takes its number", () => {
    const hub = resumable();
    const slim = client();
    hub.add(slim.res, [], "", true);
    agent(hub, turnEnd([counted]));
    agent(hub, { type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: counted });
    agent(hub, { type: "message_start", message: { role: "tool", toolCallId: "t1", content: [counted] } });
    agent(hub, { type: "message_end", message: { role: "tool", toolCallId: "t1", content: [counted] } });
    hub.sendDelta({ type: "tool_call_delta", id: "t1", argsDelta: counted as unknown as string });
    hub.sendDelta({ type: "thinking_delta", text: counted as unknown as string });
    expect(made).toBe(0);
    hub.send("notice", "n");
    expect(slim.got.map((g) => g.id!.split("-")[1])).toEqual(["7"]);
  });

  test("nor of the parts a slim event leaves out", () => {
    const hub = resumable();
    hub.add(client().res, [], "", true);
    agent(hub, { type: "message_start", message: { role: "user", content: [counted] } });
    agent(hub, { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", text: counted }] } });
    agent(hub, toolEnd([], counted));
    expect(made).toBe(0);
  });

  test("only the forms somebody asked for", () => {
    const event = toolEnd([{ type: "text", text: counted }], { diff: "d" });
    const full = resumable();
    full.add(client().res, [], "");
    agent(full, event);
    expect(made).toBe(1);
    const both = resumable();
    both.add(client().res, [], "");
    both.add(client().res, [], "", true);
    agent(both, event);
    expect(made).toBe(3);
  });
});

describe("a slim client that comes back", () => {
  test("gets exactly the slim events after the last one it got, with the numbers a full one sees", () => {
    const hub = resumable();
    const slim = client();
    const full = client();
    const leave = hub.add(slim.res, [], "", true);
    hub.add(full.res, [], "");
    hub.sendDelta(delta("a"));
    hub.sendDelta(argsDelta);
    agent(hub, turnEnd());
    hub.sendDelta(delta("b"));
    leave();
    agent(hub, { type: "tool_execution_update", toolCallId: "t1", toolName: "bash", partialResult: "" });
    agent(hub, toolStart);
    hub.sendDelta(thinking);
    hub.sendDelta(delta("c"));
    hub.sendDelta(delta("d"));
    agent(hub, turnEnd());
    const again = client();
    hub.add(again.res, [], slim.last, true);
    expect(again.events).toEqual([{ resumed: true }, "tool_execution_start", "cd"]);

    const number = (of: ReturnType<typeof client>, piece: string) => of.got.find((g) => g.data.delta?.text === piece)!.id;
    expect([number(slim, "a"), number(slim, "b")]).toEqual([number(full, "a"), number(full, "b")]);
  });

  test("finds the ring full of what it gets, not of what it does not", () => {
    const big = "x".repeat(MAX_KEPT_CHARS);
    const run = (slim: boolean) => {
      const hub = resumable();
      const first = client();
      hub.add(first.res, [], "", slim)();
      for (let i = 0; i < 4; i++) {
        agent(hub, turnEnd([{ type: "text", text: big }]));
        agent(hub, toolEnd([], { diff: big }));
      }
      hub.sendDelta(delta("z"));
      return hub.canResume(first.last, slim);
    };
    expect(run(true)).toBe(true);
    expect(run(false)).toBe(false);
  });

  test("in a form that was not kept since that number reads the history again", () => {
    for (const slim of [true, false]) {
      const hub = resumable();
      const first = client();
      hub.add(first.res, [], "", slim)();
      hub.sendDelta(delta("a"));
      expect([hub.canResume(first.last, slim), hub.canResume(first.last, !slim)]).toEqual([true, false]);
      const other = client();
      const leave = hub.add(other.res, [], first.last, !slim);
      expect(other.events).toEqual([{ resumed: false }]);
      // From then on both are kept.
      leave();
      hub.sendDelta(delta("b"));
      expect([hub.canResume(other.last, slim), hub.canResume(other.last, !slim)]).toEqual([true, true]);
    }
  });
});

describe("GET /api/sessions/:id/events?slim=1", () => {
  let sb: Sandbox;
  let web: Web;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
    await writeFile(join(sb.cwd, "a.txt"), "one\ntwo\n");
  });
  afterEach(async () => {
    await web.server.close();
    await sb.cleanup();
  });

  test("a turn with a tool call, next to the stream as it was", async () => {
    web = await startWeb(sb, [toolCallTurn([{ id: "r1", name: "read", args: { path: "a.txt" } }]), textReply("done")]);
    const headers = webHeaders(web.server.token);
    const created = await fetch(`${web.base}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: sb.cwd }) });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const events = `${web.base}/api/sessions/${sessionId}/events?token=${web.server.token}`;
    const [full, slim] = await Promise.all([fetch(events), fetch(`${events}&slim=1`)]);
    const reading = Promise.all([full, slim].map((res) => readUntil(res, '"type":"agent_end"')));
    await fetch(`${web.base}/api/sessions/${sessionId}/prompt`, { method: "POST", headers, body: JSON.stringify({ text: "go" }) });
    const [all, short] = (await reading).map((text) => parse(text).flatMap((g) => (g.event === "agent" ? [g.data] : [])));

    const toolMessages = (list: any[]) => list.filter((e) => e.message?.role === "tool").length;
    const has = (list: any[], type: string) => list.some((e) => e.type === type);
    expect([toolMessages(all!), has(all!, "turn_end")]).toEqual([2, true]);
    expect([toolMessages(short!), has(short!, "turn_end")]).toEqual([0, false]);
    const end = (list: any[]) => list.find((e) => e.type === "tool_execution_end")!.result;
    expect(end(all!).details).toBeDefined();
    expect(end(short!)).toEqual({ content: end(all!).content });
    const answer = (list: any[]) => list.map((e) => (e.delta?.type === "text_delta" ? e.delta.text : "")).join("");
    expect([answer(short!), answer(all!)]).toEqual(["done", "done"]);
  });

  test("is what the web page asks for", () => {
    expect(renderPage("n", [])).toContain('"?after=&slim=1&token="');
  });
});
