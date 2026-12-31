// A client whose event stream broke gets exactly what it missed, or is told to read the history again.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { get } from "node:http";
import type { ServerResponse } from "node:http";
import type { StreamEvent } from "../../src/core";
import { createSseHub, MAX_KEPT_CHARS, RESUME_WINDOW_MS } from "../../src/cli/frontends/web/web-hub";
import { DEFAULT_USAGE, type Turn } from "../support/fake-llm";
import { makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { startWeb, webHeaders, type Web } from "./web-support";

interface Got {
  id?: string;
  event?: string;
  data?: any;
}

/** What a client reads: every block with its id; one without data only moves the id. */
function parse(text: string): Got[] {
  return text.split("\n\n").filter((b) => b.trim() !== "").map((block) => {
    const field = (name: string) => block.split("\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
    const data = field("data");
    return { ...(field("id") ? { id: field("id")! } : {}), ...(field("event") ? { event: field("event")! } : {}), ...(data ? { data: JSON.parse(data) } : {}) };
  });
}

function client() {
  let text = "";
  const res = { writableLength: 0, write: (s: string) => ((text += s), true), once: () => {}, destroy: () => {}, end: () => {} };
  return {
    res: res as unknown as ServerResponse,
    get got() {
      return parse(text);
    },
    get events() {
      return this.got.filter((g) => g.event !== undefined).map((g) => (g.event === "agent" ? (g.data.delta.text ?? g.data.delta.type) : g.event === "stream" ? g.data : g.event));
    },
    get last() {
      return this.got.findLast((g) => g.id !== undefined)!.id!;
    },
  };
}
const text = (t: string): StreamEvent => ({ type: "text_delta", text: t });

function setup() {
  let expire: (() => void) | undefined;
  const hub = createSseHub(() => {}, {
    timers: {
      after(ms, fn) {
        expect(ms).toBe(RESUME_WINDOW_MS);
        expire = fn;
        return () => void (expire = undefined);
      },
      every: () => () => {},
    },
  });
  return { hub, expire: () => expire?.(), waiting: () => expire !== undefined };
}

describe("a session's event hub", () => {
  test("sends what came while a client was away, in order, with its text in one piece", () => {
    const { hub } = setup();
    const a = client();
    const leave = hub.add(a.res, [{ event: "ask_user", data: {} }], "");
    hub.sendDelta(text("one "));
    leave();
    hub.sendDelta(text("two "));
    hub.sendDelta(text("three "));
    hub.send("permission", {});
    hub.sendDelta(text("four"));
    expect(hub.canResume(a.last)).toBe(true);
    const b = client();
    hub.add(b.res, [{ event: "ask_user", data: {} }], a.last);
    hub.sendDelta(text(" five"));
    expect(a.events).toEqual(["ask_user", "one "]);
    expect(b.events).toEqual([{ resumed: true }, "two three ", "permission", "four", " five"]); // the open question is not asked twice
    // And again from the middle of what the second one got.
    const c = client();
    hub.add(c.res, [], b.got.find((g) => g.event === "permission")!.id);
    expect(c.events).toEqual([{ resumed: true }, "four five"]);
  });

  test("a client that broke off before its first event can come back too", () => {
    const { hub } = setup();
    const a = client();
    hub.add(a.res, [], "")();
    hub.sendDelta(text("x"));
    const b = client();
    hub.add(b.res, [], a.last);
    expect(b.events).toEqual([{ resumed: true }, "x"]);
  });

  test("a client that missed nothing gets nothing", () => {
    const { hub } = setup();
    const a = client();
    hub.add(a.res, [], "");
    hub.sendDelta(text("x"));
    const b = client();
    hub.add(b.res, [], a.last);
    expect(b.events).toEqual([{ resumed: true }]);
  });

  test("says that it cannot, and starts like a new one: after the wait, over the limit, with another hub's id or nonsense", () => {
    const late = setup();
    const a = client();
    late.hub.add(a.res, [], "")();
    late.hub.sendDelta(text("x"));
    late.expire();
    const big = setup();
    const b = client();
    big.hub.add(b.res, [], "")();
    big.hub.send("notice", "y".repeat(MAX_KEPT_CHARS));
    big.hub.sendDelta(text("z"));
    for (const [hub, id] of [[late.hub, a.last], [big.hub, b.last], [big.hub, a.last], [big.hub, "x"], [big.hub, `${b.last}9`]] as const) {
      expect([id, hub.canResume(id)]).toEqual([id, false]);
      const c = client();
      hub.add(c.res, [{ event: "ask_user", data: {} }], id);
      expect([id, c.events]).toEqual([id, [{ resumed: false }, "ask_user"]]);
    }
  });

  test("keeps the newest within the limit", () => {
    const { hub } = setup();
    const a = client();
    hub.add(a.res, [], "");
    for (let i = 0; i < 40; i++) hub.send("notice", `${i}`.padEnd(MAX_KEPT_CHARS / 20, "."));
    const ids = a.got.filter((g) => g.event).map((g) => g.id!);
    const from = ids.findIndex((id) => hub.canResume(id));
    expect(from).toBeGreaterThanOrEqual(19);
    expect(from).toBeLessThan(25);
    expect(ids.slice(from).every((id) => hub.canResume(id))).toBe(true);
    const b = client();
    hub.add(b.res, [], ids[from]);
    expect(b.got.filter((g) => g.event === "notice").map((g) => g.id)).toEqual(ids.slice(from + 1));
  });

  test("far past the limit, resumes from what is kept and from the last one dropped, not from before that", () => {
    const { hub } = setup();
    const a = client();
    hub.add(a.res, [], "");
    const data = (i: number) => `${i}`.padEnd(MAX_KEPT_CHARS / 32, ".");
    for (let i = 0; i < 200; i++) hub.send("notice", data(i));
    const ids = a.got.filter((g) => g.event).map((g) => g.id!);
    const fits = Math.floor(MAX_KEPT_CHARS / `event: notice\ndata: ${JSON.stringify(data(0))}\n\n`.length);
    // The last one dropped: who got it has missed only what is kept.
    const dropped = ids.length - fits - 1;
    expect([hub.canResume(ids[dropped - 1]!), hub.canResume(ids[dropped]!)]).toEqual([false, true]);
    for (const from of [dropped, dropped + 5, ids.length - 1]) {
      const b = client();
      hub.add(b.res, [], ids[from]);
      const got = b.got.filter((g) => g.event === "notice").map((g) => [g.id, g.data]);
      expect(got).toEqual(ids.slice(from + 1).map((id, i) => [id, data(from + 1 + i)]));
    }
  });

  test("after the wait it keeps from the start again, also when the limit had made it drop", () => {
    const { hub, expire } = setup();
    const a = client();
    const leave = hub.add(a.res, [], "");
    // Four fit, so the first three are dropped, their slots not yet cut off.
    for (let i = 0; i < 7; i++) hub.send("notice", "y".repeat(MAX_KEPT_CHARS / 4 - 100));
    leave();
    expire();
    const b = client();
    hub.add(b.res, [], "")();
    hub.send("permission", 1);
    hub.send("notice", 2);
    const c = client();
    hub.add(c.res, [], b.last);
    expect(c.events).toEqual([{ resumed: true }, "permission", "notice"]);
  });

  test("a client that does not ask for numbers gets the events as they always were", () => {
    const { hub } = setup();
    let raw = "";
    hub.add({ write: (s: string) => ((raw += s), true) } as unknown as ServerResponse, [{ event: "ask_user", data: 1 }]);
    hub.send("notice", "n");
    expect(raw).toBe(': connected\n\nevent: ask_user\ndata: 1\n\nevent: notice\ndata: "n"\n\n');
    // Nothing was kept for it: whoever asks next starts from here.
    const a = client();
    hub.add(a.res, [], "");
    const [epoch, n] = a.last.split("-");
    expect(hub.canResume(a.last)).toBe(true);
    expect(hub.canResume(`${epoch}-${Number(n) - 1}`)).toBe(false);
  });

  test("nothing is kept before anyone came or once the wait is over", () => {
    const { hub, expire, waiting } = setup();
    let serialised = 0;
    const data = { toJSON: () => ++serialised };
    hub.send("notice", data);
    expect([serialised, hub.recording, waiting()]).toEqual([0, false, false]);
    const a = client();
    const leave = hub.add(a.res, [{ event: "ask_user", data: {} }], "");
    expect(a.events).toEqual(["ask_user"]);
    leave();
    hub.send("notice", data);
    expect([serialised, hub.recording]).toEqual([1, true]);
    expire();
    hub.send("notice", data);
    expect([serialised, hub.recording]).toEqual([1, false]);
  });

  test("the server's own hub keeps nothing", () => {
    const hub = createSseHub(() => {});
    const a = client();
    hub.add(a.res, [], "");
    hub.send("session", {});
    expect(hub.canResume(a.last)).toBe(false);
  });
});

describe("GET /api/sessions/:id/events", () => {
  let sb: Sandbox;
  let web: Web;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await web.server.close();
    await sb.cleanup();
  });

  /** `node:http`, whose `destroy` cuts the connection as a lost network would. */
  function connect(id: string, how: { header?: string; query?: string } = {}) {
    const got = { text: "", cut: () => req.destroy() };
    const query = `&after=${how.query ?? ""}`;
    const req = get(
      `${web.base}/api/sessions/${id}/events?token=${web.server.token}${query}`,
      { headers: how.header !== undefined ? { "last-event-id": how.header } : {} },
      (res) => {
        res.setEncoding("utf8");
        res.on("data", (d: string) => (got.text += d));
        res.on("error", () => {});
      },
    );
    req.on("error", () => {});
    return got;
  }
  const answer = (got: string) =>
    parse(got).filter((g) => g.event === "agent" && g.data.type === "message_update" && g.data.delta.type === "text_delta").map((g) => g.data.delta.text).join("");
  const lastId = (got: string) => parse(got.slice(0, got.lastIndexOf("\n\n") + 2)).findLast((g) => g.id !== undefined)!.id!;

  test("connections cut again and again in the middle of an answer lose no text and repeat none", async () => {
    const words = Array.from({ length: 300 }, (_, i) => `w${i} `);
    const turn: Turn = async function* () {
      for (const word of words) {
        yield { type: "text_delta" as const, text: word };
        await Bun.sleep(1);
      }
      yield { type: "done" as const, message: { role: "assistant" as const, content: [{ type: "text" as const, text: words.join("") }] }, usage: DEFAULT_USAGE, stopReason: "end_turn" as const };
    };
    web = await startWeb(sb, [turn]);
    const headers = webHeaders(web.server.token);
    const created = await fetch(`${web.base}/api/sessions`, { method: "POST", headers, body: JSON.stringify({ cwd: sb.cwd }) });
    const { sessionId } = (await created.json()) as { sessionId: string };
    let stream = connect(sessionId);
    await waitFor(() => stream.text.includes("connected"), "the stream");
    void fetch(`${web.base}/api/sessions/${sessionId}/prompt`, { method: "POST", headers, body: JSON.stringify({ text: "go", wait: false }) });
    let all = "";
    for (let cuts = 0; !stream.text.includes("turn_result"); cuts++) {
      const before = stream.text.length;
      await waitFor(() => stream.text.length > before + 200 || stream.text.includes("turn_result"), "more text");
      if (stream.text.includes("turn_result")) break;
      stream.cut();
      await Bun.sleep(cuts % 3 === 0 ? 40 : 0);
      // Whole events only: the rest of a cut one is sent again.
      const whole = stream.text.slice(0, stream.text.lastIndexOf("\n\n") + 2);
      all += answer(whole);
      const after = lastId(whole);
      stream = connect(sessionId, cuts % 2 === 0 ? { header: after } : { query: after });
      await waitFor(() => stream.text.includes("event: stream"), "the answer to coming back");
      expect(stream.text).toContain('data: {"resumed":true}');
    }
    all += answer(stream.text);
    expect(all).toBe(words.join(""));
    stream.cut();
  }, 20_000);
});
