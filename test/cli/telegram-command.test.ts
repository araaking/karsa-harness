// `karsa telegram` itself (pairing subcommands, start-up checks, the polling loop) and the Bot API client
// over fetch, with a stubbed Bot API: nothing goes to the network (F1-20 / F2-16).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/cli";
import { createTelegramApi } from "../../src/cli/frontends/telegram/telegram-api";
import { requestPairingCode } from "../../src/cli/store/pairing-store";
import { textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";

const TOKEN = "123:SECRET-TOKEN";
let sb: Sandbox;
const realFetch = globalThis.fetch;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await sb.cleanup();
});

type Reply = { status?: number; body: unknown };
const json = (r: Reply) => new Response(JSON.stringify(r.body), { status: r.status ?? 200 });

/** A Bot API: `updates` are handed out one poll at a time, then the poll waits until it is aborted. */
function botApi(updates: Reply[]) {
  const sent: { method: string; payload: any }[] = [];
  const fetch = (async (url: string, init: { body: string; signal: AbortSignal }) => {
    expect(url).toContain(`bot${TOKEN}/`);
    const method = url.split("/").pop()!;
    sent.push({ method, payload: JSON.parse(init.body) });
    if (method !== "getUpdates") return json({ body: { ok: true, result: true } });
    const next = updates.shift();
    if (next) return json(next);
    return new Promise<Response>((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as unknown as typeof globalThis.fetch;
  const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => s.payload.text as string);
  return { fetch, sent, texts };
}

const update = (id: number, text: string): Reply => ({
  body: { ok: true, result: [{ update_id: id, message: { chat: { id: 42, type: "private" }, from: { id: 42 }, text } }] },
});

async function run(args: string[], env: Record<string, string> = {}) {
  const h = makeHarness(sb, { env });
  const code = await runCli(["telegram", ...args], h.deps);
  return { code, out: h.out.text(), err: h.err.text() };
}

describe("karsa telegram", () => {
  const config = (extra = "") => writeTestConfig(sb, { extra: `[telegram]\nallowed_chat_ids = [42]\n${extra}` });

  test("--help, and a missing token or folder stop it with a message", async () => {
    await config();
    expect((await run(["--help"])).out).toContain("karsa telegram");
    const noToken = await run([]);
    expect(noToken.code).toBe(1);
    expect(noToken.err).toContain("TELEGRAM_BOT_TOKEN is not set");
    await config('cwd = "no-such-folder"\n');
    const badCwd = await run([], { TELEGRAM_BOT_TOKEN: TOKEN });
    expect(badCwd.err).toContain("telegram.cwd is not an existing folder");
  });

  test("pair list, approve and revoke work from the command line only", async () => {
    await config();
    expect((await run(["pair", "list"])).out).toContain("Approved chat ids: (none)");
    const req = requestPairingCode(sb.home, 7, 7);
    if (!req.ok) throw new Error(req.error);
    expect((await run(["pair", "list"])).out).toContain(req.code);
    expect((await run(["pair", "approve"])).code).toBe(2);
    expect((await run(["pair", "approve", "WRONGCOD"])).code).toBe(1);
    expect((await run(["pair", "approve", req.code])).out).toContain("Approved chat id 7");
    expect((await run(["pair", "list"])).out).toContain("Approved chat ids: 7");
    expect((await run(["pair", "revoke", "7"])).out).toContain("Revoked");
    expect((await run(["pair", "revoke", "7"])).out).toContain("was not in the paired list");
    expect((await run(["pair", "revoke", "x"])).code).toBe(2);
    expect((await run(["pair", "nope"])).code).toBe(2);
  });

  test("polls, answers commands and prompts, backs off after an error, and stops on a signal", async () => {
    await config();
    const api = botApi([
      { status: 429, body: { ok: false, description: "Too Many Requests", parameters: { retry_after: 0.01 } } },
      update(1, "/help"),
      update(2, "say hi"),
    ]);
    globalThis.fetch = api.fetch;
    const h = makeHarness(sb, { turns: [textReply("hi there")], env: { TELEGRAM_BOT_TOKEN: TOKEN } });
    const done = runCli(["telegram"], h.deps);
    await waitFor(() => api.texts().some((t) => t.includes("hi there")), "the reply");
    h.interrupt();
    expect(await done).toBe(130); // stopped by Ctrl+C
    expect(api.texts().join("\n")).toContain("Karsa bot. Commands:");
    expect(h.err.text()).toContain("getUpdates failed: Telegram getUpdates failed: Too Many Requests");
    expect(api.sent.filter((s) => s.method === "getUpdates").map((s) => s.payload.offset)).toEqual([0, 0, 2, 3]);
    expect(h.err.text() + h.out.text()).not.toContain("SECRET-TOKEN");
  }, 30_000);
});

describe("createTelegramApi", () => {
  const api = (fetch: (url: string) => Promise<Response>) => createTelegramApi(TOKEN, fetch as unknown as typeof globalThis.fetch);

  test("returns the result, and errors carry the description and retry delay but never the token", async () => {
    expect(await api(async () => json({ body: { ok: true, result: { id: 1 } } })).request("getMe", {})).toEqual({ id: 1 });
    const busy = api(async () => json({ status: 429, body: { ok: false, description: "slow down", parameters: { retry_after: 3 } } }));
    const error = await busy.request("sendMessage", {}).catch((e) => e as Error & { retryAfterMs?: number });
    expect((error as Error).message).toBe("Telegram sendMessage failed: slow down");
    expect((error as { retryAfterMs?: number }).retryAfterMs).toBe(3000);
    const broken = api(async (url) => {
      throw new Error(`fetch failed ${url}`);
    });
    await expect(broken.request("getMe", {})).rejects.toThrow("bot<token>");
    await expect(broken.request("getMe", {})).rejects.not.toThrow(/SECRET/);
    await expect(api(async () => new Response("nope", { status: 500 })).request("getMe", {})).rejects.toThrow("HTTP 500");
  });

  test("downloads a file within the size limit", async () => {
    const file = (body: string, headers: Record<string, string> = {}) => api(async () => new Response(body, { headers }));
    expect((await file("abc").downloadFile!("/docs/a.txt", 10)).toString()).toBe("abc");
    await expect(file("x".repeat(20)).downloadFile!("a", 10)).rejects.toThrow("limit");
    await expect(file("x", { "content-length": "999999999" }).downloadFile!("a", 10)).rejects.toThrow("limit");
    await expect(api(async () => new Response("", { status: 404 })).downloadFile!("a", 10)).rejects.toThrow("HTTP 404");
  });
});
