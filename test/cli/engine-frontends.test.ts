// The front ends with an external engine: who may use the owner's Claude login, what the ACP client is
// offered, and lines that are Claude's commands.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/cli";
import { createTelegramHandler, type TelegramApiLike, type TelegramSessionLike } from "../../src/cli/frontends/telegram/telegram";
import { createWebServer } from "../../src/cli/frontends/web/web";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { telegramSharedReason } from "../../src/cli/session/engine-select";
import { makeAgent } from "../support/agent-helpers";
import { textReply } from "../support/fake-llm";
import { engineFixture, ENGINE_TOML, openHost, type EngineFixture } from "./engine-support";

let fx: EngineFixture;
beforeEach(async () => {
  fx = await engineFixture();
});
afterEach(async () => {
  await fx.cleanup();
});

describe("shared use of the owner's login is refused", () => {
  test("who counts as shared on Telegram", () => {
    expect(telegramSharedReason({ allowedChatIds: [1] }, [])).toBeUndefined();
    expect(telegramSharedReason({ allowedChatIds: [1], allowedUserIds: [1] }, [1])).toBeUndefined();
    expect(telegramSharedReason({ allowedChatIds: [1, 2] }, [])).toContain("more than one");
    expect(telegramSharedReason({ allowedChatIds: [1] }, [2])).toContain("more than one");
    expect(telegramSharedReason({ allowedChatIds: [-100], allowedUserIds: [1] }, [])).toContain("group");
  });

  test("serve on a non-loopback address and a multi-user bot refuse to start", async () => {
    const h = fx.harness();
    const loaded = await loadCliConfig(h.deps);
    expect(() => createWebServer({ deps: h.deps, loaded, host: "0.0.0.0", token: "0123456789abcdef" })).toThrow(/use_api_key/);
    await createWebServer({ deps: h.deps, loaded, host: "127.0.0.1", port: 0 }).close();

    await fx.cleanup();
    fx = await engineFixture({ extra: `${ENGINE_TOML}[telegram]\nallowed_chat_ids = [1, 2]\n` });
    const bot = fx.harness({ TELEGRAM_BOT_TOKEN: "123:abc" });
    expect(await runCli(["telegram"], bot.deps)).toBe(1);
    expect(bot.err.text()).toContain("use_api_key");
  }, 30_000);

  test("use_api_key in a shared setting needs API authentication, never the subscription login", async () => {
    await fx.cleanup();
    fx = await engineFixture({ extra: `${ENGINE_TOML}[engine.claude_cli]\nuse_api_key = true\n` });
    const sub = fx.harness({ FAKE_CLAUDE_LOGIN: "claude.ai" });
    const shared = await openHost(sub, { session: { shared: "the web UI listens on 0.0.0.0" } });
    const refused = await shared.host.prompt("hi");
    expect(refused.stopReason).toBe("error");
    expect(refused.error).toContain("ANTHROPIC_API_KEY");
    expect(fx.runs()).toEqual([]);
    await shared.host.close();

    const keyed = fx.harness({ FAKE_CLAUDE_LOGIN: "claude.ai", ANTHROPIC_API_KEY: "sk-ant-x" });
    const ok = await openHost(keyed, { session: { shared: "the web UI listens on 0.0.0.0" } });
    expect(await ok.host.prompt("hi")).toEqual({ stopReason: "end_turn" });
    await ok.host.close();
  }, 30_000);
});

describe("telegram: lines that are not the bot's go to Claude", () => {
  test("an unknown slash command of an external-engine session becomes a prompt", async () => {
    const sent: string[] = [];
    const api: TelegramApiLike = {
      async request(method, payload) {
        if (method === "sendMessage") sent.push((payload as { text: string }).text);
        return true;
      },
    };
    const prompts: string[] = [];
    const made = makeAgent([textReply("compacted")]);
    const session: TelegramSessionLike = {
      sessionId: "s",
      passThrough: true,
      agent: {
        prompt: (t) => {
          prompts.push(t);
          return made.agent.prompt(t);
        },
        abort: () => made.agent.abort(),
        get messages() {
          return made.agent.messages;
        },
      },
      dispatchLine: async () => ({ kind: "unknown" }),
      close: async () => {},
    };
    const handler = createTelegramHandler({ api, allowedChatIds: [42], listingCwd: "/w", home: "/none", maxTurns: 5, openSessionFor: async () => session });
    await handler.handle({ message: { chat: { id: 42 }, text: "/context" } });
    expect(prompts).toEqual(["/context"]);
    expect(sent.join("\n")).toContain("compacted");
    await handler.close();
  });
});

describe("chat with an external engine", () => {
  test("shows the label, keeps Karsa-only commands away, and sends the rest to Claude", async () => {
    fx.script([[{ text: "hi there" }], [{ text: "context report" }]]);
    const h = fx.harness();
    const { scriptedStdin } = await import("./helpers");
    h.deps.stdin = scriptedStdin(["hello", "/perm auto", "/handoff", "/skills", "/context", "/help", "/exit"]);
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Claude (via Claude CLI)");
    expect(out).toContain("hi there");
    expect(out).toContain("context report");
    expect(out.match(/Not available with Claude \(via Claude CLI\)/g)!.length).toBe(3);
    expect(out).toContain("/compact");
    const inputs = fx.log().filter((e) => e.kind === "input").map((e) => e.message.message.content[0].text);
    expect(inputs).toEqual(["hello", "/context"]);
    expect(out).toContain("est. $0.0100");
    expect(h.llmCalls).toEqual([]);
  }, 30_000);
});
