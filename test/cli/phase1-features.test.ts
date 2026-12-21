import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createAcpServer, type HostSession } from "../../src/acp/server";
import { TurnTranslator } from "../../src/acp/updates";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createTelegramHandler } from "../../src/cli/frontends/telegram/telegram";
import { createWebServer } from "../../src/cli/frontends/web/web";
import { makeAgent } from "../support/agent-helpers";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, waitFor, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

describe("P1-9/P1-10/P1-11 across front-ends", () => {
  test("chat expands user markdown command and toggles /plan", async () => {
    await mkdir(join(sb.home, "commands"), { recursive: true });
    await writeFile(join(sb.home, "commands", "review.md"), "---\ndescription: Review file\n---\nPlease review $ARGUMENTS");
    const h = makeHarness(sb, {
      turns: [textReply("reviewed"), toolCallTurn([{ id: "w1", name: "write", args: { path: "x.txt", content: "hi" } }]), textReply("cannot write")],
      stdin: scriptedStdin(["/review src/a.ts", "/plan on", "try writing", "/plan off", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(JSON.stringify(h.llm.requests[0]!.messages)).toContain("Please review src/a.ts");
    expect(h.out.text()).toContain("Plan mode enabled");
    expect(h.out.text()).toContain("Plan mode disabled");
    expect(await Bun.file(join(sb.cwd, "x.txt")).exists()).toBe(false);
  });

  test("Agent.clearFollowUps cancels queued follow-ups", async () => {
    const h = makeAgent([waitUntilAborted([{ type: "text_delta", text: "working" }])]);
    const p1 = h.agent.prompt("first");
    await waitFor(() => h.agent.running, "agent running");
    const f1 = h.agent.followUp("later 1");
    const f2 = h.agent.followUp("later 2");
    expect(h.agent.pendingFollowUps).toBe(2);
    expect(h.agent.clearFollowUps()).toBe(2);
    expect(h.agent.pendingFollowUps).toBe(0);
    expect(await f1).toEqual({ stopReason: "cancelled" });
    expect(await f2).toEqual({ stopReason: "cancelled" });
    h.agent.abort();
    await p1;
  });

  test("web serves commands, expands /review, and steers with 202 when busy", async () => {
    await mkdir(join(sb.home, "commands"), { recursive: true });
    await writeFile(join(sb.home, "commands", "review.md"), "Check $ARGUMENTS now");
    let releaseSlow!: () => void;
    const h = makeHarness(sb, {
      turns: [
        textReply("checked"),
        async function* () {
          await new Promise<void>((r) => (releaseSlow = r));
          yield {
            type: "done" as const,
            message: { role: "assistant" as const, content: [{ type: "text" as const, text: "steered ok" }] },
            usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
            stopReason: "end_turn" as const,
          };
        },
        textReply("after steer"),
      ],
    });
    const loaded = await loadCliConfig(h.deps);
    const web = createWebServer({ deps: h.deps, loaded, port: 0 });
    const { port } = await web.listen();
    const base = `http://127.0.0.1:${port}`;
    const auth = { "content-type": "application/json", "x-karsa-token": web.token };
    try {
      const created = (await (await fetch(`${base}/api/sessions`, { method: "POST", headers: auth, body: JSON.stringify({ cwd: sb.cwd }) })).json()) as { sessionId: string };
      const cmds = (await (await fetch(`${base}/api/sessions/${created.sessionId}/commands`, { headers: auth })).json()) as { commands: { name: string }[] };
      expect(cmds.commands.some((c) => c.name === "review")).toBe(true);
      expect(cmds.commands.some((c) => c.name === "plan")).toBe(true);

      const expanded = await fetch(`${base}/api/sessions/${created.sessionId}/prompt`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "/review index.ts" }),
      });
      expect(expanded.status).toBe(200);
      expect(JSON.stringify(h.llm.requests[0]!.messages)).toContain("Check index.ts now");

      // Busy prompt -> 202 { mode: "steer" } (hold request 2 open on a gate/promise).
      const pSlow = fetch(`${base}/api/sessions/${created.sessionId}/prompt`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "start slow" }),
      });
      await waitFor(() => typeof releaseSlow === "function", "slow turn active");
      const steerRes = await fetch(`${base}/api/sessions/${created.sessionId}/prompt`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ text: "change direction" }),
      });
      expect(steerRes.status).toBe(202);
      expect(await steerRes.json()).toEqual({ mode: "steer" });
      releaseSlow();
      await pSlow;
      expect(JSON.stringify(h.llm.requests.at(-1)!.messages)).toContain("change direction");
    } finally {
      releaseSlow?.();
      await web.close();
    }
  });

  test("telegram steers while running", async () => {
    const sent: string[] = [];
    const steered: string[] = [];
    const tg = createTelegramHandler({
      api: {
        async request(_m, payload) {
          sent.push((payload as { text?: string }).text ?? "");
          return true;
        },
      },
      allowedChatIds: [1],
      listingCwd: sb.cwd,
      home: sb.home,
      maxTurns: 10,
      openSessionFor: async () => ({
        sessionId: "s1",
        agent: {
          running: true,
          messages: [],
          prompt: async () => ({ stopReason: "end_turn" }),
          abort() {},
          steer: (t) => void steered.push(t),
        },
        close: async () => {},
      }),
    });
    await tg.handle({ message: { chat: { id: 1 }, text: "init" } });
    // Session is already marked running in stub, so next plain message steers directly.
    await tg.handle({ message: { chat: { id: 1 }, text: "steer me" } });
    expect(steered).toEqual(["steer me"]);
    expect(sent.some((t) => t.includes("steer queued"))).toBe(true);
    await tg.close();
  });
});

describe("P1-13 ACP polish", () => {
  test("advertises title capability, emits available_commands_update, session_info_update, set_title, and terminal content", async () => {
    const outbound: Record<string, unknown>[] = [];
    const savedTitles: string[] = [];
    const h = makeAgent([textReply("hi")]);
    const hostSession: HostSession = {
      id: "sess1",
      agent: h.agent,
      tools: [],
      contextWindow: 10000,
      availableCommands: [{ name: "review", description: "Review code", input: { hint: "<path>" } }],
      dispatchLine: async (text) =>
        text.startsWith("/review ") ? { kind: "prompt", text: `Review ${text.slice(8)}` } : { kind: "unknown" },
      setTitle: async (t) => void savedTitles.push(t),
      close: async () => {},
    };
    const queue: string[] = [];
    let notifyLine: (() => void) | undefined;
    const push = (obj: unknown) => {
      queue.push(JSON.stringify(obj));
      notifyLine?.();
    };
    const lines: AsyncIterable<string> = {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift()!;
            continue;
          }
          await new Promise<void>((r) => (notifyLine = r));
          if (queue.length === 0) return;
        }
      },
    };
    const server = createAcpServer({
      lines,
      write: (line) => void outbound.push(JSON.parse(line) as Record<string, unknown>),
      agentInfo: { name: "karsa", title: "Karsa", version: "0.0.0" },
      host: {
        create: async () => hostSession,
        open: async () => ({ session: hostSession, conversation: [] }),
        readConversation: async () => [],
        list: async () => ({ sessions: [], hasMore: false }),
      },
    });
    const runP = server.run();
    push({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
    await waitFor(() => outbound.some((m) => m.id === 1), "init");
    const init = outbound.find((m) => m.id === 1)!;
    expect(((init.result as { agentCapabilities: { sessionCapabilities: Record<string, unknown> } }).agentCapabilities.sessionCapabilities).title).toEqual({});

    push({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: sb.cwd, mcpServers: [] } });
    await waitFor(() => outbound.some((m) => m.id === 2), "new");
    expect(
      outbound.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate === "available_commands_update",
      ),
    ).toBe(true);

    push({
      jsonrpc: "2.0",
      id: 3,
      method: "session/prompt",
      params: { sessionId: "sess1", prompt: [{ type: "text", text: "/review src/x.ts" }] },
    });
    await waitFor(() => outbound.some((m) => m.id === 3), "prompt");
    expect(JSON.stringify(h.llm.requests[0]!.messages)).toContain("Review src/x.ts");
    expect(savedTitles).toEqual(["/review src/x.ts"]);
    expect(
      outbound.some(
        (m) =>
          m.method === "session/update" &&
          (m.params as { update: { sessionUpdate: string; title?: string } }).update.sessionUpdate === "session_info_update",
      ),
    ).toBe(true);

    push({ jsonrpc: "2.0", id: 4, method: "session/set_title", params: { sessionId: "sess1", title: "Custom title" } });
    await waitFor(() => outbound.some((m) => m.id === 4), "set_title");
    expect(savedTitles.at(-1)).toBe("Custom title");

    notifyLine?.();
    await runP;

    // TurnTranslator emits terminal content item when result.details.terminalId is set.
    const updates: Record<string, unknown>[] = [];
    const tr = new TurnTranslator({
      tools: [],
      cwd: sb.cwd,
      contextWindow: undefined,
      usage: () => ({ lastCall: undefined, cost: undefined }),
      send: (u) => void updates.push(u),
    });
    await tr.listener({
      type: "tool_execution_end",
      toolCallId: "b1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "ok" }], details: { terminalId: "term_9" } },
      isError: false,
      durationMs: 1,
    });
    const final = updates.find((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed")!;
    expect((final.content as { type: string; terminalId?: string }[])[0]).toEqual({ type: "terminal", terminalId: "term_9" });
  });
});
