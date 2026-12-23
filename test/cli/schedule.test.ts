// `karsa schedule tick` and Telegram pairing (F2-16): the heartbeat keeps its interval and active hours,
// a tick is idempotent, pairing replies are throttled and a revoke is never lost. Temp homes only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { createTelegramHandler, type TelegramApiLike } from "../../src/cli/frontends/telegram/telegram";
import { createTelegramApi } from "../../src/cli/frontends/telegram/telegram-api";
import { approvePairingCode, listPairing, requestPairingCode, revokePairedChat } from "../../src/cli/store/pairing-store";
import { loadConfig, pairingPath, stringifyConfig } from "../../src/config";
import { textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

/** Local time on 2026-12-09. */
const at = (hour: number, minute = 0, second = 0): number => new Date(2026, 11, 9, hour, minute, second).getTime();

async function tick(now: number, turns = 3) {
  const h = makeHarness(sb, { turns: Array.from({ length: turns }, () => textReply("ok")) });
  h.deps.now = () => now;
  const code = await runCli(["schedule", "tick"], h.deps);
  const prompts = h.llm.requests.map((r) => r.messages.at(-1)!.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).at(-1));
  return { code, h, prompts };
}

const config = (schedule: string) => writeTestConfig(sb, { extra: schedule });

describe("karsa schedule tick", () => {
  test("is off by default", async () => {
    await writeTestConfig(sb);
    await writeFile(join(sb.home, "HEARTBEAT.md"), "check\n");
    const r = await tick(at(10));
    expect(r.prompts).toEqual([]);
    expect(r.h.out.text()).toContain("disabled");
  });

  test("the heartbeat runs once per interval, not on every tick", async () => {
    await config('[schedule]\nenabled = true\nheartbeat_every = "30m"\n');
    await writeFile(join(sb.home, "HEARTBEAT.md"), "- look at the queue\n");
    expect((await tick(at(10, 0, 2))).prompts).toEqual(["- look at the queue"]);
    expect((await tick(at(10, 0, 2))).prompts).toEqual([]); // the same tick again
    expect((await tick(at(10, 5))).prompts).toEqual([]);
    expect((await tick(at(10, 30, 1))).prompts).toEqual(["- look at the queue"]); // cron jitter is fine
  });

  test("the heartbeat and jobs keep to their active hours; an empty heartbeat calls no model", async () => {
    await config('[schedule]\nenabled = true\nactive_hours = "8-18"\n\n[[schedule.jobs]]\nid = "night"\nwhen = "every:1m"\nprompt = "night job"\nactive_hours = "22-6"\n');
    await writeFile(join(sb.home, "HEARTBEAT.md"), "beat\n");
    expect((await tick(at(3))).prompts).toEqual(["night job"]);
    expect((await tick(at(12))).prompts).toEqual(["beat"]);
    await writeFile(join(sb.home, "HEARTBEAT.md"), "\n");
    expect((await tick(at(14))).prompts).toEqual([]);
  });

  test("only one tick runs at a time", async () => {
    await config('[schedule]\nenabled = true\n');
    await writeFile(join(sb.home, "HEARTBEAT.md"), "beat\n");
    // A tick of another live process holds the lock.
    await writeFile(join(sb.home, "schedule-state.json.lock"), `${process.pid}\n`);
    const r = await tick(at(10));
    expect(r.prompts).toEqual([]);
    expect(r.h.out.text()).toContain("already running");
  });

  test("the daily cap and an emergency stop hold", async () => {
    await config('[schedule]\nenabled = true\nmax_runs_per_day = 1\n\n[[schedule.jobs]]\nid = "a"\nwhen = "every:1m"\nprompt = "A"\n\n[[schedule.jobs]]\nid = "b"\nwhen = "every:1m"\nprompt = "B"\n');
    const r = await tick(at(10));
    expect(r.prompts).toEqual(["A"]);
    expect(r.h.err.text()).toContain("cap");
    await writeFile(join(sb.home, "estop.json"), '{"all":true}\n');
    const stopped = await tick(at(11));
    expect(stopped.prompts).toEqual([]);
    expect(stopped.code).toBe(1);
  });

  test("the config writer keeps the schedule keys (karsa setup, /mcp)", async () => {
    await config('[schedule]\nenabled = true\nheartbeat_every = "off"\nactive_hours = "22-6"\n\n[[schedule.jobs]]\nid = "a"\nwhen = "every:1h"\nprompt = "A"\nactive_hours = "9-17"\n');
    const load = () => loadConfig(join(sb.home, "config.toml"), { defaultMemoryProvider: "none" });
    const before = await load();
    await writeFile(join(sb.home, "config.toml"), stringifyConfig(before));
    expect((await load()).schedule).toEqual(before.schedule);
  });

  test("a wrong heartbeat_every or active_hours is a config error", async () => {
    for (const bad of ['heartbeat_every = "soon"', 'active_hours = "8-30"']) {
      await config(`[schedule]\nenabled = true\n${bad}\n`);
      const r = await tick(at(10));
      expect(r.code).not.toBe(0);
      expect(r.h.err.text()).toContain("schedule.");
    }
  });
});

describe("karsa schedule with an external engine configured", () => {
  test.each(["claude-cli", "acp"])("[engine] kind = \"%s\": the job runs on Karsa's own engine, and it is said", async (kind) => {
    // A command that does not exist: were the engine used, the job would fail instead of calling the model.
    await config(`[engine]\nkind = "${kind}"\n[engine.claude_cli]\ncommand = "/nonexistent/claude"\n[engine.acp]\ncommand = "/nonexistent/agent"\n[schedule]\nenabled = true\nheartbeat_every = "30m"\n`);
    await writeFile(join(sb.home, "HEARTBEAT.md"), "beat\n");
    const r = await tick(at(10));
    expect(r.prompts).toEqual(["beat"]);
    expect(r.code).toBe(0);
    const notes = r.h.err.text().split("\n").filter((l) => l.includes("Karsa's own engine"));
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain(kind);
    // Nothing due: nothing to say.
    expect((await tick(at(10, 1))).h.err.text()).not.toContain("Karsa's own engine");
  });
});

describe("Telegram pairing (off unless [telegram] pairing = true)", () => {
  class Api implements TelegramApiLike {
    sent: string[] = [];
    async request(_method: string, payload: unknown): Promise<unknown> {
      const p = payload as { text?: string };
      if (p.text !== undefined) this.sent.push(p.text);
      return true;
    }
  }
  const msg = (chatId: number, text: string) => ({ message: { chat: { id: chatId, type: "private" }, text } });

  function bot(api: Api, opts: { pairing?: boolean; now?: () => number } = {}) {
    return createTelegramHandler({
      api,
      allowedChatIds: [],
      listingCwd: sb.cwd,
      home: sb.home,
      maxTurns: 5,
      openSessionFor: async () => {
        throw new Error("an unpaired chat must not open a session");
      },
      ...opts,
    });
  }

  test("is off by default: no code, no pairing file", async () => {
    const api = new Api();
    await bot(api).handle(msg(7, "hello"));
    expect(api.sent.join()).not.toContain("Pairing code");
    expect(existsSync(pairingPath(sb.home))).toBe(false);
  });

  test("a code is sent once, not on every message", async () => {
    let now = at(10);
    const api = new Api();
    const handler = bot(api, { pairing: true, now: () => now });
    for (let i = 0; i < 5; i++) await handler.handle(msg(7, "hello"));
    expect(api.sent).toHaveLength(1);
    expect(api.sent[0]).toContain("Pairing code");
    now += 10 * 60_000 + 1;
    await handler.handle(msg(7, "hello"));
    expect(api.sent).toHaveLength(2);
  });

  test("listing and reading never write; a code works once and expires", async () => {
    const first = requestPairingCode(sb.home, 7, 70, at(10));
    if (!first.ok) throw new Error(first.error);
    const old = new Date(at(9));
    await utimes(pairingPath(sb.home), old, old);
    listPairing(sb.home, at(10));
    expect((await stat(pairingPath(sb.home))).mtimeMs).toBe(old.getTime());
    expect(approvePairingCode(sb.home, first.code, at(10) + 11 * 60_000).ok).toBe(false);
    const second = requestPairingCode(sb.home, 8, 80, at(11));
    if (!second.ok) throw new Error(second.error);
    expect(approvePairingCode(sb.home, second.code.toLowerCase(), at(11)).ok).toBe(true);
    expect(approvePairingCode(sb.home, second.code, at(11)).ok).toBe(false);
  });

  test("pending requests are limited", () => {
    for (let chat = 1; chat <= 20; chat++) expect(requestPairingCode(sb.home, chat, chat, at(10)).ok).toBe(true);
    expect(requestPairingCode(sb.home, 21, 21, at(10))).toEqual({ ok: false, error: expect.stringContaining("Too many") });
  });

  test("a revoke is not undone by a writer in another process", async () => {
    const code = requestPairingCode(sb.home, 7, 70);
    if (!code.ok) throw new Error(code.error);
    approvePairingCode(sb.home, code.code);
    // Another process (the bot) holds the lock while it writes; the revoke waits for it.
    const other = Bun.spawn([
      process.execPath,
      "-e",
      `const { requestPairingCode } = await import(${JSON.stringify(join(import.meta.dir, "../../src/cli/store/pairing-store.ts"))});
       for (let i = 0; i < 150; i++) requestPairingCode(${JSON.stringify(sb.home)}, 1000 + (i % 15), 1);`,
    ]);
    let revoked = false;
    while (other.exitCode === null) {
      revoked = revokePairedChat(sb.home, 7) || revoked;
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(await other.exited).toBe(0);
    revokePairedChat(sb.home, 7);
    expect(listPairing(sb.home).approvedChatIds).not.toContain(7);
    expect(JSON.parse(readFileSync(pairingPath(sb.home), "utf8")).pending.length).toBeGreaterThan(0);
  }, 30_000);

  test("a download error never carries the bot token", async () => {
    const api = createTelegramApi("123:SECRET", (async (url: string) => {
      throw new Error(`connect failed for ${url}`);
    }) as unknown as typeof fetch);
    await expect(api.downloadFile!("docs/file.txt", 1000)).rejects.toThrow(/bot<token>/);
    await expect(api.downloadFile!("docs/file.txt", 1000)).rejects.not.toThrow(/SECRET/);
  });
});

describe("Telegram media (off unless [telegram] accept_media = true)", () => {
  const document = (name: string) => ({
    message: { chat: { id: 7, type: "private" }, from: { id: 7 }, document: { file_id: "f1", file_name: name } },
  });

  async function send(acceptMedia: boolean) {
    const sent: string[] = [];
    const prompts: string[] = [];
    const handler = createTelegramHandler({
      api: {
        request: async (method, payload) => {
          if (method === "getFile") return { file_path: "docs/x" };
          const { text } = payload as { text?: string };
          if (text !== undefined) sent.push(text);
          return true;
        },
        downloadFile: async () => Buffer.from("data"),
      },
      allowedChatIds: [7],
      listingCwd: sb.cwd,
      home: sb.home,
      maxTurns: 5,
      ...(acceptMedia ? { acceptMedia } : {}),
      openSessionFor: async () => ({
        sessionId: "s",
        agent: { messages: [], prompt: async (text: string) => (prompts.push(text), { stopReason: "end_turn" as const }), abort() {}, subscribe: () => () => {} },
        close: async () => {},
      }),
    });
    await handler.handle(document("../../evil name\n;.txt"));
    return { sent, prompts };
  }

  test("is off by default: nothing is downloaded", async () => {
    const r = await send(false);
    expect(r.sent.join()).toContain("not supported");
    expect(existsSync(join(sb.home, "telegram-inbox"))).toBe(false);
  });

  test("when on, the file name is sanitised and stays in the inbox", async () => {
    const r = await send(true);
    const inbox = join(sb.home, "telegram-inbox", "7");
    const files = await readdir(inbox);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^\d+-\.\._\.\._evil_name__\.txt$/);
    expect(r.prompts[0]).toContain(join(inbox, files[0]!));
  });
});
