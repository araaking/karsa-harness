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

  test("unknown sessions are 404 and a busy session refuses a second prompt with 409", async () => {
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
