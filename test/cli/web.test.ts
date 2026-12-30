import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { realTimers } from "../../src/cli/timers";
import { openPageScript } from "./web-page-dom";
import { createWebServer, type WebServer } from "../../src/cli/frontends/web/web";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Harness, type Sandbox } from "./helpers";
import { readUntil, startWeb, webHeaders } from "./web-support";

let sb: Sandbox;
let server: WebServer | undefined;
let base = "";
let h: Harness;

beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await server?.close();
  server = undefined;
  await sb.cleanup();
});

async function start(turns: Turn[], token?: string): Promise<void> {
  ({ h, server, base } = await startWeb(sb, turns, { token }));
}

const headers = (token: string = server!.token) => webHeaders(token);

async function openPage(o: Parameters<typeof openPageScript>[1] = {}) {
  const html = await (await fetch(`${base}/?token=${server!.token}`)).text();
  return openPageScript(html, o);
}

describe("karsa serve (web UI)", () => {
  test("serves the page, health, sessions list, and a full prompt with a permission round-trip", async () => {
    await start([
      toolCallTurn([{ id: "w1", name: "write", args: { path: "web.txt", content: "hello web" } }]),
      textReply("written"),
    ]);
    const page = await fetch(`${base}/?token=${server!.token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Karsa");

    expect(await (await fetch(`${base}/api/health`, { headers: headers() })).json()).toEqual({ ok: true });
    expect(await (await fetch(`${base}/api/sessions`, { headers: headers() })).json()).toEqual({ sessions: [], hasMore: false });

    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect(sessionId).toBe("sess0001");

    const eventsRes = await fetch(`${base}/api/sessions/${sessionId}/events?token=${server!.token}`);
    const promptPromise = fetch(`${base}/api/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "write it" }),
    });
    const streamed = await readUntil(eventsRes, "permission");
    // The permission question arrived over SSE; answer it.
    expect(streamed).toContain("Allow once");
    const frame = /event: permission\ndata: (\{.*\})/.exec(streamed);
    expect(frame).not.toBeNull();
    const reqId = (JSON.parse(frame![1]!) as { id: string }).id;
    const answer = await fetch(`${base}/api/sessions/${sessionId}/permission`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ id: reqId, optionId: "allow_once" }),
    });
    expect(answer.status).toBe(200);

    const promptRes = await promptPromise;
    expect(await promptRes.json()).toMatchObject({ stopReason: "end_turn" });
    expect(existsSync(join(sb.cwd, "web.txt"))).toBe(true);

    const del = await fetch(`${base}/api/sessions/${sessionId}`, { method: "DELETE", headers: headers() });
    expect(del.status).toBe(200);
    expect((await fetch(`${base}/api/sessions/${sessionId}`, { headers: headers() })).status).toBe(404);
  });

  test("unknown sessions are 404 and a busy session steers with 202", async () => {
    await start([textReply("x")]);
    expect((await fetch(`${base}/api/sessions/nope`, { headers: headers() })).status).toBe(404);
    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect((await fetch(`${base}/api/sessions/${sessionId}`, { headers: headers() })).status).toBe(200);
  });

  test("BUG-57: during a turn a slash command acts or is refused; only plain text steers", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await start([
      async function* () {
        await gate;
        yield* toolCallTurn([{ id: "w1", name: "write", args: { path: "mid.txt", content: "x" } }]);
      },
      textReply("done"),
    ]);
    const created = await fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ cwd: sb.cwd }) });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const send = async (text: string) => {
      const res = await fetch(`${base}/api/sessions/${sessionId}/prompt`, { method: "POST", headers: headers(), body: JSON.stringify({ text }) });
      return { status: res.status, body: (await res.json()) as { mode?: string; handled?: boolean; output?: string; stopReason?: string } };
    };
    const turn = send("go");
    await waitFor(() => h.llm.calls === 1, "the model call");

    expect(await send("/plan on")).toMatchObject({ status: 200, body: { handled: true, output: expect.stringContaining("enabled") } });
    expect((await send("/compact")).body.output).toContain("/compact is available after the current turn");
    expect((await send("/perm strict")).body.output).toContain("Unknown command /perm");
    expect(await send("plain words")).toMatchObject({ status: 202, body: { mode: "steer" } });

    release();
    expect((await turn).body.stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "mid.txt"))).toBe(false); // plan mode blocked the write
    const sent = JSON.stringify(h.llm.requests.map((r) => r.messages));
    expect(sent).toContain("plain words");
    for (const line of ["/plan", "/compact", "/perm"]) expect(sent).not.toContain(line);
  });

  test("a token guards the API", async () => {
    await start([], "sekret");
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: headers("sekret") })).status).toBe(200);
    expect((await fetch(`${base}/api/sessions`, { headers: headers("wrong") })).status).toBe(401);
  });

  test("?token= opens the event stream only — never the API; the page itself holds no secret", async () => {
    await start([textReply("x")], "sekret");
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain("sekret");
    expect((await fetch(`${base}/api/sessions?token=sekret`)).status).toBe(401); // header required here
    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers("sekret"),
      body: JSON.stringify({ cwd: sb.cwd, mode: "minimal" }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as { sessionId: string; mode: string };
    expect(createdBody.mode).toBe("minimal"); // per-session mode honored, key is `mode` (not `modes`)
    const events = await fetch(`${base}/api/sessions/${createdBody.sessionId}/events?token=sekret`);
    expect(events.status).toBe(200); // EventSource cannot set headers: query allowed here
    await events.body?.cancel();
  });

  test("a custom [modes.<name>] is offered by the page and accepted for a session", async () => {
    await writeTestConfig(sb, { extra: '[modes."re<view"]\ngroups = ["read"]\n' });
    await start([]);
    const html = await (await fetch(`${base}/?token=${server!.token}`)).text();
    expect(html).toContain("<option>re&lt;view</option>");
    const open = (mode: string) =>
      fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ cwd: sb.cwd, mode }) });
    const created = await open("re<view");
    expect(created.status).toBe(200);
    expect(((await created.json()) as { mode: string }).mode).toBe("re<view");
    const refused = await open("turbo");
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("re<view");
  });

  test("a cross-origin POST and a rebinding Host are refused on a loopback bind", async () => {
    await start([], "sekret");
    const raw = (headersIn: Record<string, string>) =>
      new Promise<number>((resolvePromise, rejectPromise) => {
        const req = httpRequest(
          `${base}/api/sessions`,
          { method: "POST", headers: { "content-type": "application/json", "x-karsa-token": "sekret", ...headersIn } },
          (res) => {
            res.resume();
            res.on("end", () => resolvePromise(res.statusCode ?? 0));
          },
        );
        req.on("error", rejectPromise);
        req.end("{}");
      });
    expect(await raw({ origin: "https://evil.example" })).toBe(403);
    expect(await raw({ host: "evil.example" })).toBe(403);
    expect(await raw({ origin: "http://127.0.0.1" })).toBe(403); // another port
    expect(await raw({ origin: base })).toBe(200);
  });

  test("malformed JSON is a 400, not a 500", async () => {
    await start([]);
    const res = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });

  test("binding a non-loopback host without a token is refused", async () => {
    const hh = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(hh.deps);
    expect(() =>
      createWebServer({ deps: hh.deps, loaded, host: "0.0.0.0", port: 0 }),
    ).toThrow(/without a token/);
  });

  test("a non-loopback host needs a token that cannot be guessed; loopback takes any", async () => {
    const hh = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(hh.deps);
    expect(() => createWebServer({ deps: hh.deps, loaded, host: "0.0.0.0", port: 0, token: "short" })).toThrow(/at least 16 characters/);
    expect(() => createWebServer({ deps: hh.deps, loaded, host: "0.0.0.0", port: 0, token: "0123456789abcdef" })).not.toThrow();
    expect(() => createWebServer({ deps: hh.deps, loaded, port: 0, token: "short" })).not.toThrow();
  });

  test("all streams of one session share one ping timer, which ends with the last of them", async () => {
    let running = 0;
    const pings: (() => void)[] = [];
    const timers = {
      ...realTimers,
      every(_ms: number, run: () => void) {
        running++;
        pings.push(run);
        return () => void running--;
      },
    };
    ({ h, server, base } = await startWeb(sb, [], { timers }));
    const created = await fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ cwd: sb.cwd }) });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const idle = running;
    const open = () => fetch(`${base}/api/sessions/${sessionId}/events?token=${server!.token}`);
    const [one, two] = [await open(), await open()];
    expect(running - idle).toBe(1);
    pings.at(-1)!();
    expect(await readUntil(one, ": ping")).toContain(": ping"); // ends this stream
    await Bun.sleep(100);
    expect(running - idle).toBe(1);
    expect(await readUntil(two, ": ping")).toContain(": ping"); // the one timer reached both
    await waitFor(() => running === idle, "the ping timer to end", 5000);
  });
});

describe("web front-end fixes (P0-7)", () => {
  test("BUG-13: a malformed percent-encoded session id is a 400, not a 500", async () => {
    await start([]);
    const res = await fetch(`${base}/api/sessions/%E0%A4%A/events?token=${server!.token}`);
    expect(res.status).toBe(400);
  });

  test("a wrong ?token= on the event stream is a 401, the right one passes; the compare is constant time", async () => {
    await start([textReply("x")], "secret-token");
    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers("secret-token"),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect((await fetch(`${base}/api/sessions/${sessionId}/events?token=wrong`)).status).toBe(401);
    expect((await fetch(`${base}/api/sessions/${sessionId}/events?token=secret-tokeX`)).status).toBe(401);
    const ok = await fetch(`${base}/api/sessions/${sessionId}/events?token=secret-token`);
    expect(ok.status).toBe(200);
    void ok.body?.cancel().catch(() => {});
  });

  test("resumeId accepts session ids only: a path is refused with 400", async () => {
    await start([]);
    for (const resumeId of ["../../etc/passwd", "/tmp/x/session.jsonl", "some\\dir", "log.jsonl"]) {
      const res = await fetch(`${base}/api/sessions`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ resumeId }),
      });
      expect(res.status).toBe(400);
      expect(await res.text()).toMatch(/not a path/);
    }
  });

  test("BUG-24: a permission question nobody is connected to is denied after the timeout", async () => {
    h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "never.txt", content: "no" } }]),
        textReply("could not write"),
      ],
    });
    const loaded = await loadCliConfig(h.deps);
    server = createWebServer({ deps: h.deps, loaded, host: "127.0.0.1", port: 0, askTimeoutMs: 100 });
    const { port } = await server.listen();
    base = `http://127.0.0.1:${port}`;
    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    // No event-stream subscriber ever connects: the prompt must still finish, with the write denied.
    const res = await fetch(`${base}/api/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "write it" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { stopReason: string }).stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "never.txt"))).toBe(false);
  }, 20_000);

  test("a subscriber that connects while a question is open receives it (and the deny timer is disarmed)", async () => {
    h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "late.txt", content: "yes" } }]),
        textReply("written"),
      ],
    });
    const loaded = await loadCliConfig(h.deps);
    server = createWebServer({ deps: h.deps, loaded, host: "127.0.0.1", port: 0, askTimeoutMs: 400 });
    const { port } = await server.listen();
    base = `http://127.0.0.1:${port}`;
    const { sessionId } = (await (
      await fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ cwd: sb.cwd }) })
    ).json()) as { sessionId: string };
    const promptPromise = fetch(`${base}/api/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "write it" }),
    });
    await new Promise((r) => setTimeout(r, 100)); // the question is already open, nobody listening
    const events = await fetch(`${base}/api/sessions/${sessionId}/events?token=${server!.token}`);
    const streamed = await readUntil(events, "permission");
    expect(streamed).toContain("event: permission");
    const data = JSON.parse(/event: permission\ndata: (.*)\n/.exec(streamed)![1]!) as {
      id: string;
      options: { id: string; kind?: string }[];
    };
    const allow = data.options.find((o) => o.kind === "allow_once") ?? data.options[0]!;
    await fetch(`${base}/api/sessions/${sessionId}/permission`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ id: data.id, optionId: allow.id }),
    });
    expect(((await (await promptPromise).json()) as { stopReason: string }).stopReason).toBe("end_turn");
    expect(existsSync(join(sb.cwd, "late.txt"))).toBe(true);
  }, 20_000);

  test("BUG-06 / F5: clicking a stored session creates nothing; the first prompt resumes it and streams the returned id", async () => {
    await start([]);
    const page = await openPage({ stored: [{ sessionId: "stored-id-1", title: "old" }] });
    await waitFor(() => page.el("list").children.length === 1, "the session list");
    page.el("list").children[0]!.onclick!();
    await waitFor(() => page.calls.some((c) => c.path === "/api/sessions/stored-id-1"), "the liveness check");
    expect(page.calls.filter((c) => c.method === "POST")).toEqual([]);
    await page.submit("hello");
    await waitFor(() => page.calls.some((c) => c.path === "/api/sessions/live-id-123/prompt"), "the prompt");
    expect(page.calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body])).toEqual([
      ["/api/sessions", { resumeId: "stored-id-1" }],
      ["/api/sessions/live-id-123/prompt", { text: "hello" }],
    ]);
    expect(page.sources.map((s) => s.url.split("?")[0])).toEqual(["/api/sessions/live-id-123/events"]);
  });

  test("a streaming answer scrolls the log only for someone who is at its end", async () => {
    await start([textReply("one")]);
    const page = await openPage();
    await page.el("newbtn").onclick!();
    const log = Object.assign(page.el("log"), { scrollHeight: 1000, clientHeight: 400, scrollTop: 600 });
    const delta = (text: string) =>
      page.sources[0]!.emit("agent", { type: "message_update", delta: { type: "text_delta", text } });
    delta("at the end");
    expect(log.scrollTop).toBe(1e9);
    log.scrollTop = 100; // the user scrolled up
    delta("while reading");
    expect(log.scrollTop).toBe(100);
    expect(page.log()).toContain("while reading");
  });

  test("resuming a stored session through the API continues it (and a second POST reuses the live one)", async () => {
    await start([textReply("first"), textReply("second")]);
    const { sessionId } = (await (
      await fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ cwd: sb.cwd }) })
    ).json()) as { sessionId: string };
    await fetch(`${base}/api/sessions/${sessionId}/prompt`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ text: "hello" }),
    });
    // The session is still live: resuming its id returns the same web session instead of a twin.
    const again = (await (
      await fetch(`${base}/api/sessions`, { method: "POST", headers: headers(), body: JSON.stringify({ resumeId: sessionId }) })
    ).json()) as { sessionId: string };
    expect(again.sessionId).toBe(sessionId);
  }, 20_000);
});
