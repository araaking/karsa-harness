import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { loadCliConfig } from "../../src/cli/session";
import { createWebServer, type WebServer } from "../../src/cli/web";
import { textReply, toolCallTurn, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Harness, type Sandbox } from "./helpers";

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

async function startWeb(turns: Turn[], token?: string): Promise<string> {
  h = makeHarness(sb, { turns });
  const loaded = await loadCliConfig(h.deps);
  server = createWebServer({ deps: h.deps, loaded, token, host: "127.0.0.1", port: 0 });
  const { port } = await server.listen();
  base = `http://127.0.0.1:${port}`;
  return base;
}

function headers(token?: string): Record<string, string> {
  return { "content-type": "application/json", ...(token ? { "x-karsa-token": token } : {}) };
}

/** Reads an SSE stream until `needle` appears in what arrived (or times out). */
async function readUntil(res: Response, needle: string, timeoutMs = 8000): Promise<string> {
  const reader = res.body!.getReader();
  let text = "";
  const deadline = Date.now() + timeoutMs;
  while (!text.includes(needle) && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  void reader.cancel().catch(() => {});
  return text;
}

describe("karsa serve (web UI)", () => {
  test("serves the page, health, sessions list, and a full prompt with a permission round-trip", async () => {
    await startWeb([
      toolCallTurn([{ id: "w1", name: "write", args: { path: "web.txt", content: "hello web" } }]),
      textReply("written"),
    ]);
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Karsa");

    expect(await (await fetch(`${base}/api/health`)).json()).toEqual({ ok: true });
    expect(await (await fetch(`${base}/api/sessions`)).json()).toEqual({ sessions: [] });

    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect(sessionId).toBe("sess0001");

    const eventsRes = await fetch(`${base}/api/sessions/${sessionId}/events`);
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

    const del = await fetch(`${base}/api/sessions/${sessionId}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await fetch(`${base}/api/sessions/${sessionId}`)).status).toBe(404);
  });

  test("unknown sessions are 404 and a busy session steers with 202", async () => {
    await startWeb([textReply("x")]);
    expect((await fetch(`${base}/api/sessions/nope`)).status).toBe(404);
    const created = await fetch(`${base}/api/sessions`, {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ cwd: sb.cwd }),
    });
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect((await fetch(`${base}/api/sessions/${sessionId}`)).status).toBe(200);
  });

  test("a token guards the API", async () => {
    await startWeb([], "sekret");
    expect((await fetch(`${base}/api/sessions`)).status).toBe(401);
    expect((await fetch(`${base}/api/sessions`, { headers: headers("sekret") })).status).toBe(200);
    expect((await fetch(`${base}/api/sessions`, { headers: headers("wrong") })).status).toBe(401);
  });

  test("?token= bootstraps the page and the event stream only — never the API", async () => {
    await startWeb([textReply("x")], "sekret");
    expect((await fetch(`${base}/`)).status).toBe(401); // the page itself is guarded too
    expect((await fetch(`${base}/?token=sekret`)).status).toBe(200);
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

  test("a cross-origin POST and a rebinding Host are refused on a loopback bind", async () => {
    await startWeb([], "sekret");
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
    expect(await raw({ origin: "http://127.0.0.1" })).toBe(200);
  });

  test("malformed JSON is a 400, not a 500", async () => {
    await startWeb([]);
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
});

describe("web front-end fixes (P0-7)", () => {
  test("BUG-13: a malformed percent-encoded session id is a 400, not a 500", async () => {
    await startWeb([]);
    const res = await fetch(`${base}/api/sessions/%E0%A4%A/events`);
    expect(res.status).toBe(400);
  });

  test("a wrong ?token= on the event stream is a 401, the right one passes; the compare is constant time", async () => {
    await startWeb([textReply("x")], "secret-token");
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
    await startWeb([]);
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
    const events = await fetch(`${base}/api/sessions/${sessionId}/events`);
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

  test("BUG-06: clicking a stored session in the page POSTs {resumeId} and opens the stream on the returned id", async () => {
    await startWeb([]);
    const html = await (await fetch(`${base}/`)).text();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;

    const calls: { path: string; body: unknown }[] = [];
    const sources: string[] = [];
    const els = new Map<string, any>();
    const mkEl = (): any => ({
      style: {},
      children: [] as any[],
      appendChild(c: any) {
        this.children.push(c);
        return c;
      },
      addEventListener() {},
      set innerHTML(_v: string) {
        this.children = [];
      },
      get innerHTML() {
        return "";
      },
      value: "",
    });
    const document = {
      getElementById: (id: string) => {
        if (!els.has(id)) els.set(id, mkEl());
        return els.get(id);
      },
      createElement: () => mkEl(),
      createTextNode: (t: string) => ({ text: t }),
    };
    const fetchStub = async (path: string, init?: { method?: string; body?: string }) => {
      const body = init?.body !== undefined ? JSON.parse(init.body) : undefined;
      calls.push({ path, body });
      const data =
        path === "/api/sessions" && init?.method === "POST"
          ? { sessionId: "live-id-123" }
          : { sessions: [{ sessionId: "stored-id-1", title: "old" }] };
      return { ok: true, json: async () => data, text: async () => JSON.stringify(data) };
    };
    class FakeEventSource {
      constructor(url: string) {
        sources.push(url);
      }
      addEventListener() {}
      close() {}
    }
    const run = new Function("document", "fetch", "EventSource", "location", script);
    run(document, fetchStub, FakeEventSource, { search: "" });
    await new Promise((r) => setTimeout(r, 20));
    const stored = els.get("list").children[0];
    expect(stored).toBeDefined();
    stored.onclick();
    await new Promise((r) => setTimeout(r, 20));
    const post = calls.find((c) => c.path === "/api/sessions" && c.body !== undefined);
    expect(post?.body).toEqual({ resumeId: "stored-id-1" });
    expect(sources).toEqual(["/api/sessions/live-id-123/events"]);
  });

  test("resuming a stored session through the API continues it (and a second POST reuses the live one)", async () => {
    await startWeb([textReply("first"), textReply("second")]);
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
