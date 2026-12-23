import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runCli } from "../../src/cli";
import { completeSlashLine } from "../../src/cli/frontends/chat/chat";
import { pickerClock } from "../../src/cli/ui/prompt-ui";
import { buildLlmClient, isVercelAiGateway, sessionAffinityHeaders } from "../../src/cli/session/llm";
import { createMarkdownStream } from "../../src/cli/ui/markdown";
import { createRenderer } from "../../src/cli/ui/render";
import { runUpdate } from "../../src/cli/commands/update";
import { loadConfig } from "../../src/config";
import { defaultMemoryProviderName } from "../../src/memory";
import { textReply } from "../support/fake-llm";
import { capture, makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const skillMd = (name: string, description: string, body = "Steps here.\n") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

describe("Vercel AI Gateway session affinity (prompt caching)", () => {
  test("detects ai-gateway.vercel.sh and sends x-session-affinity only there", () => {
    expect(isVercelAiGateway("https://ai-gateway.vercel.sh/v1")).toBe(true);
    expect(isVercelAiGateway("https://ai-gateway.vercel.sh")).toBe(true);
    expect(isVercelAiGateway("https://api.openai.com/v1")).toBe(false);
    expect(isVercelAiGateway("https://evil-ai-gateway.vercel.sh.example.com/v1")).toBe(false);
    expect(isVercelAiGateway("not-a-url")).toBe(false);

    expect(sessionAffinityHeaders("https://ai-gateway.vercel.sh/v1", "karsa_abc")).toEqual({
      "x-session-affinity": "karsa_abc",
    });
    expect(sessionAffinityHeaders("https://api.openai.com/v1", "karsa_abc")).toBeUndefined();
    expect(sessionAffinityHeaders("https://ai-gateway.vercel.sh/v1", undefined)).toBeUndefined();
  });

  test("buildLlmClient attaches x-session-affinity header for Vercel OpenAI-compat and Anthropic", async () => {
    const seen: Record<string, string>[] = [];
    const sse = new TextEncoder().encode(
      'data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
    );
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>);
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    const vercelClient = buildLlmClient(
      {
        provider: "openai-compat",
        model: "deepseek/deepseek-v4.1-flash-1214",
        baseUrl: "https://ai-gateway.vercel.sh/v1",
        apiKeyEnv: "AI_GATEWAY_API_KEY",
      },
      "vck_test",
      fakeFetch,
      { sessionAffinity: "karsa_123456" },
    );
    for await (const _ of vercelClient.stream(
      { model: "deepseek/deepseek-v4.1-flash-1214", system: "s", messages: [], tools: [] },
      new AbortController().signal,
    )) {
      // drain
    }
    expect(seen[0]?.["x-session-affinity"]).toBe("karsa_123456");

    const otherClient = buildLlmClient(
      {
        provider: "openai-compat",
        model: "gpt-test",
        baseUrl: "https://api.openai.com/v1",
        apiKeyEnv: "OPENAI_API_KEY",
      },
      "sk_test",
      fakeFetch,
      { sessionAffinity: "karsa_123456" },
    );
    for await (const _ of otherClient.stream(
      { model: "gpt-test", system: "s", messages: [], tools: [] },
      new AbortController().signal,
    )) {
      // drain
    }
    expect(seen[1]?.["x-session-affinity"]).toBeUndefined();
  });
});

describe("karsa skills list/add/remove", () => {
  test("adds from local folder and single SKILL.md, lists, refuses self-overwrite, removes", async () => {
    const srcDir = join(sb.root, "my-skill");
    await mkdir(join(srcDir, "references"), { recursive: true });
    await Bun.write(join(srcDir, "SKILL.md"), skillMd("my-skill", "Does cool stuff"));
    await Bun.write(join(srcDir, "references", "notes.md"), "extra info");

    const add = makeHarness(sb);
    expect(await runCli(["skills", "add", srcDir], add.deps)).toBe(0);
    expect(add.out.text()).toContain('Installed skill "my-skill"');
    expect(await Bun.file(join(sb.home, "skills", "my-skill", "references", "notes.md")).text()).toBe("extra info");

    const dup = makeHarness(sb);
    expect(await runCli(["skills", "add", srcDir], dup.deps)).toBe(1);
    expect(dup.err.text()).toContain("--force");

    const selfOverwrite = makeHarness(sb);
    expect(await runCli(["skills", "add", join(sb.home, "skills", "my-skill"), "--force"], selfOverwrite.deps)).toBe(1);
    expect(selfOverwrite.err.text()).toContain("already installed");
    expect(await Bun.file(join(sb.home, "skills", "my-skill", "SKILL.md")).exists()).toBe(true);

    const list = makeHarness(sb);
    expect(await runCli(["skills", "list"], list.deps)).toBe(0);
    expect(list.out.text()).toContain("my-skill");
    expect(list.out.text()).toContain("[user]");

    const singleFile = join(sb.root, "solo.md");
    await Bun.write(singleFile, skillMd("solo-skill", "Single file skill"));
    const addFile = makeHarness(sb);
    expect(await runCli(["skills", "add", singleFile], addFile.deps)).toBe(0);
    expect(await Bun.file(join(sb.home, "skills", "solo-skill", "SKILL.md")).exists()).toBe(true);

    const rm = makeHarness(sb);
    expect(await runCli(["skills", "remove", "my-skill"], rm.deps)).toBe(0);
    expect(await Bun.file(join(sb.home, "skills", "my-skill", "SKILL.md")).exists()).toBe(false);
  });
});

describe("karsa mcp list/add/enable/disable/remove", () => {
  test("manages stdio and remote MCP servers and validates input", async () => {
    const empty = makeHarness(sb);
    expect(await runCli(["mcp", "list"], empty.deps)).toBe(0);
    expect(empty.out.text()).toContain("No MCP servers configured.");

    const addStdio = makeHarness(sb);
    expect(await runCli(["mcp", "add", "docs", "--env", "API_MODE=read", "--timeout", "30", "--", "npx", "-y", "docs-mcp"], addStdio.deps)).toBe(0);
    const cfg1 = await loadConfig(join(sb.home, "config.toml"), { defaultMemoryProvider: defaultMemoryProviderName });
    expect(cfg1.mcp?.servers.docs).toEqual({
      command: "npx",
      args: ["-y", "docs-mcp"],
      env: { API_MODE: "read" },
      enabled: true,
      timeoutS: 30,
    });

    const addHttp = makeHarness(sb);
    expect(await runCli(["mcp", "add", "remote", "--url", "https://example.com/mcp", "--transport", "sse"], addHttp.deps)).toBe(0);
    const cfg2 = await loadConfig(join(sb.home, "config.toml"), { defaultMemoryProvider: defaultMemoryProviderName });
    expect(cfg2.mcp?.servers.remote).toEqual({ url: "https://example.com/mcp", transport: "sse", enabled: true });

    const badUrl = makeHarness(sb);
    expect(await runCli(["mcp", "add", "bad", "--url", "file:///etc/passwd"], badUrl.deps)).toBe(2);

    const badName = makeHarness(sb);
    expect(await runCli(["mcp", "add", "__proto__", "--url", "https://example.com/mcp"], badName.deps)).toBe(2);

    const disable = makeHarness(sb);
    expect(await runCli(["mcp", "disable", "docs"], disable.deps)).toBe(0);
    const list = makeHarness(sb);
    expect(await runCli(["mcp", "list"], list.deps)).toBe(0);
    expect(list.out.text()).toContain("[user, disabled]");
    expect(list.out.text()).toContain("[user, enabled]");

    const enable = makeHarness(sb);
    expect(await runCli(["mcp", "enable", "docs"], enable.deps)).toBe(0);
    const rm = makeHarness(sb);
    expect(await runCli(["mcp", "remove", "remote"], rm.deps)).toBe(0);
    const cfg3 = await loadConfig(join(sb.home, "config.toml"), { defaultMemoryProvider: defaultMemoryProviderName });
    expect(cfg3.mcp?.servers.docs?.enabled).toBe(true);
    expect(cfg3.mcp?.servers.remote).toBeUndefined();
  });
});

describe("in-chat /resume, /compact, /skills, /mcp", () => {
  test("/new starts a fresh session with empty history inside chat", async () => {
    let nextId = 0;
    const ids = ["old00001", "fresh002"];
    const h = makeHarness(sb, {
      turns: [textReply("first-reply"), textReply("fresh-reply")],
      stdin: scriptedStdin(["secret-old-msg", "/new", "hello-fresh", "/exit"]),
    });
    h.deps.newSessionId = () => ids[nextId++]!;
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("fresh-reply");
    const secondReq = JSON.stringify(h.llm.requests[1]!.messages);
    expect(secondReq).toContain("hello-fresh");
    expect(secondReq).not.toContain("secret-old-msg");
  });

  test("/resume switches cleanly to an earlier session inside chat", async () => {
    let nextId = 0;
    const ids = ["sess0001", "sess0002"];
    const first = makeHarness(sb, {
      turns: [textReply("alpha-reply")],
      stdin: scriptedStdin(["alpha-question", "/exit"]),
    });
    first.deps.newSessionId = () => ids[nextId++]!;
    expect(await runCli(["chat"], first.deps)).toBe(0);

    const second = makeHarness(sb, {
      turns: [textReply("resumed-reply")],
      stdin: scriptedStdin(["/resume sess0001", "follow-up", "/exit"]),
    });
    second.deps.newSessionId = () => ids[nextId++]!;
    expect(await runCli(["chat"], second.deps)).toBe(0);
    expect(second.out.text()).toContain("Resumed session sess0001");
    expect(second.out.text()).toContain("resumed-reply");
    const msgs = JSON.stringify(second.llm.requests[0]!.messages);
    expect(msgs).toContain("alpha-question");
    expect(msgs).toContain("follow-up");
  });

  test("/resume with no args opens interactive arrow-key picker on raw TTY", async () => {
    const first = makeHarness(sb, {
      turns: [textReply("hello from old")],
      stdin: scriptedStdin(["remember-this", "/exit"]),
    });
    first.deps.newSessionId = () => "pick0001";
    expect(await runCli(["chat"], first.deps)).toBe(0);

    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (m: boolean) => void };
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (m) => {
      stdin.isRaw = m;
    };
    const stdout = new PassThrough() as PassThrough & { isTTY: boolean; text: () => string };
    stdout.isTTY = true;
    let buf = "";
    stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });

    const h = makeHarness(sb, {
      turns: [textReply("after-pick")],
      stdin,
    });
    h.deps.newSessionId = () => "live0002";
    h.deps.stdout = stdout;
    const done = runCli(["chat"], h.deps);

    const waitFor = async (pred: () => boolean) => {
      const end = Date.now() + 3000;
      while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      if (!pred()) throw new Error(`Timed out waiting. Output so far:\n${buf}`);
    };

    await waitFor(() => buf.includes("Karsa Chat"));
    stdin.write("/resume\r");
    await waitFor(() => buf.includes("Resume which session?") && buf.includes("pick0001"));
    stdin.write("\r");
    await waitFor(() => buf.includes("Resumed pick0001"));
    stdin.write("/exit\r");
    expect(await done).toBe(0);
    expect(buf).toContain("remember-this");
  });

  test("/compact reports concrete reason when history is short; /skills and /mcp work inside chat", async () => {
    const soloFile = join(sb.root, "chat-skill.md");
    await Bun.write(soloFile, skillMd("chat-skill", "Added from chat"));

    const h = makeHarness(sb, {
      turns: [textReply("hi")],
      stdin: scriptedStdin([
        "hello",
        "/compact",
        `/skills add ${soloFile}`,
        "/skills list",
        "/skills view chat-skill",
        "/mcp add test-srv https://example.com/mcp",
        "/mcp list",
        "/mcp disable test-srv",
        "/mcp remove test-srv",
        "/exit",
      ]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Nothing to compact yet: history has 2 messages");
    expect(out).toContain('Installed skill "chat-skill"');
    expect(out).toContain("chat-skill  [user]  Added from chat");
    expect(out).toContain("Added from chat");
    expect(out).toContain('Added MCP server "test-srv"');
    expect(out).toContain("test-srv  [user, enabled]");
    expect(out).toContain('Disabled MCP server "test-srv"');
    expect(out).toContain('Removed MCP server "test-srv"');
  });
});

describe("TTY markdown & pretty renderer", () => {
  test("markdown stream formats headings, bold, italic, inline code, bullets, and code fences", () => {
    let out = "";
    const md = createMarkdownStream((s) => {
      out += s;
    });
    md.write("# Title\n- **Bo");
    md.write("ld** and `code` and *ital*\n```ts\nconst x = 1;\n```\n");
    md.flush(true);
    expect(out).toContain("\x1b[1;36mTitle\x1b[0m");
    expect(out).toContain("\x1b[36m•\x1b[0m \x1b[1mBold\x1b[0m");
    expect(out).toContain("\x1b[36mcode\x1b[0m");
    expect(out).toContain("\x1b[3mital\x1b[0m");
    expect(out).toContain("╭─ ts");
    expect(out).toContain("const x = 1;");
    expect(out).toContain("╰─");
  });

  test("permission prompt uses arrow-key picker on raw TTY", async () => {
    // Each look at the clock is a second later, so the Enter is not inside the grace window.
    const realNow = pickerClock.now;
    let clock = 0;
    pickerClock.now = () => (clock += 1000);
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (m: boolean) => void };
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (m) => {
      stdin.isRaw = m;
    };
    const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
    stdout.isTTY = true;
    let buf = "";
    stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });

    const h = makeHarness(sb, {
      turns: [
        [{ type: "tool_call_start", id: "w1", name: "write" }, { type: "tool_call_delta", id: "w1", argsDelta: JSON.stringify({ path: "pick.txt", content: "ok" }) }, { type: "tool_call_end", id: "w1" }, { type: "done", message: { role: "assistant", content: [{ type: "tool_call", id: "w1", name: "write", args: { path: "pick.txt", content: "ok" } }] }, usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 }, stopReason: "tool_use" }],
        textReply("wrote-it"),
      ],
      stdin,
    });
    h.deps.stdout = stdout;
    const done = runCli(["chat"], h.deps);

    const waitFor = async (pred: () => boolean) => {
      const end = Date.now() + 3000;
      while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      if (!pred()) throw new Error(`Timed out waiting. Output so far:\n${buf}`);
    };

    await waitFor(() => buf.includes("Karsa Chat"));
    stdin.write("write file\r");
    await waitFor(() => buf.includes("Permission needed (write)") && buf.includes("Choose action") && buf.includes("Allow once"));
    stdin.write("\r");
    // A line typed before the turn has ended would steer it instead.
    await waitFor(() => buf.includes("wrote-it") && buf.includes("Ask anything", buf.indexOf("wrote-it")));
    pickerClock.now = realNow;
    stdin.write("/exit\r");
    expect(await done).toBe(0);
    expect(await Bun.file(join(sb.cwd, "pick.txt")).text()).toBe("ok");
  });

  test("markdown stream emits partial mid-line tokens immediately without waiting for newline", () => {
    let out = "";
    const md = createMarkdownStream((s) => {
      out += s;
    });
    md.write("\n\n");
    expect(out).toBe(""); // leading blank lines suppressed
    md.write("Hai! Saya ");
    expect(out).toBe("Hai! Saya ");
    md.write("**Kar");
    expect(out).toBe("Hai! Saya "); // held until the closer shows it is emphasis
    md.write("sa**!");
    expect(out).toBe("Hai! Saya \x1b[1mKarsa\x1b[0m!");
    md.flush(true);
  });

  test("pretty renderer draws single-line tool status, colored diff, and cache hit footer", () => {
    const text = capture();
    const info = capture();
    let t = 0;
    const r = createRenderer({
      text,
      info,
      color: true,
      pretty: true,
      describe: (name) => (name === "edit" ? "Edit a.ts" : undefined),
      costOf: () => 0.002,
      contextWindow: 100_000,
      maxTurns: 50,
      now: () => (t += 200),
    });
    r.listener({ type: "agent_start" });
    r.listener({ type: "turn_start" });
    r.listener({ type: "tool_execution_start", toolCallId: "e1", toolName: "edit", args: {} });
    r.listener({
      type: "tool_execution_end",
      toolCallId: "e1",
      toolName: "edit",
      isError: false,
      durationMs: 12,
      result: {
        content: [{ type: "text", text: "ok" }],
        details: { diff: { oldText: "const a = 1;", newText: "const a = 2;" } },
      },
    });
    r.listener({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "done" }],
        usage: { input: 1000, output: 100, cacheRead: 4000, cacheWrite: 0 },
      },
    });
    r.listener({ type: "agent_end", stopReason: "end_turn" });
    r.dispose?.();
    const out = info.text();
    expect(out).toContain("✓");
    expect(out).toContain("- const a = 1;");
    expect(out).toContain("+ const a = 2;");
    expect(out).toContain("cache 80%");
    expect(out).toContain("$0.0020");
  });
});

describe("karsa update", () => {
  test("refuses dirty repo, handles up-to-date, and updates + runs bun install when HEAD advances", async () => {
    const fakeRepo = join(sb.root, "repo");
    await mkdir(join(fakeRepo, ".git"), { recursive: true });
    const out: string[] = [];
    const err: string[] = [];

    await expect(
      runUpdate({
        repoRoot: fakeRepo,
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
        exec: (_cmd, args) => {
          if (args[0] === "rev-parse") return { status: 0, stdout: "aaa1111\n", stderr: "" };
          if (args[0] === "status") return { status: 0, stdout: " M src/cli/chat.ts\n", stderr: "" };
          return { status: 0, stdout: "", stderr: "" };
        },
      }),
    ).rejects.toThrow("src/cli/chat.ts");

    const calls: string[] = [];
    let revCalls = 0;
    const code = await runUpdate({
      repoRoot: fakeRepo,
      bunPath: "bun",
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      exec: (cmd, args) => {
        calls.push(`${cmd} ${args.join(" ")}`);
        if (args.includes("--abbrev-ref")) return { status: 0, stdout: "main\n", stderr: "" };
        if (args[0] === "rev-parse") return { status: 0, stdout: revCalls++ === 0 ? "aaa1111\n" : "bbb2222\n", stderr: "" };
        if (args[0] === "status") return { status: 0, stdout: "", stderr: "" };
        return { status: 0, stdout: "Updating aaa1111..bbb2222\n", stderr: "" };
      },
    });
    expect(code).toBe(0);
    expect(calls).toContain("git pull --ff-only");
    expect(calls).toContain("bun install --production --frozen-lockfile");
    expect(out.join("\n")).toContain("Updated aaa1111 -> bbb2222.");

    out.length = 0;
    const same = await runUpdate({
      repoRoot: fakeRepo,
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
      exec: (_cmd, args) => ({ status: 0, stdout: args.includes("--abbrev-ref") ? "main\n" : args[0] === "rev-parse" ? "bbb2222\n" : "", stderr: "" }),
    });
    expect(same).toBe(0);
    expect(out.join("\n")).toContain("Already up to date (bbb2222).");
  });
});

describe("slash command completion and picker", () => {
  test("completeSlashLine completes commands and subcommands", () => {
    const names = ["compact", "exit", "help", "mcp", "new", "plan", "resume", "sessions", "skills"];
    expect(completeSlashLine("/s", names)[0]).toEqual(["/sessions", "/skills"]);
    expect(completeSlashLine("/skills a", names)[0]).toEqual(["/skills add"]);
    expect(completeSlashLine("/mcp d", names)[0]).toEqual(["/mcp disable"]);
    expect(completeSlashLine("plain text", names)[0]).toEqual([]);
  });

  test("typing / on raw TTY immediately shows live slash command dropdown without Enter", async () => {
    const stdin = new PassThrough() as PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode: (m: boolean) => void };
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = (m) => {
      stdin.isRaw = m;
    };
    const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
    stdout.isTTY = true;
    let buf = "";
    stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
    });

    const h = makeHarness(sb, { turns: [], stdin });
    h.deps.stdout = stdout;
    const done = runCli(["chat"], h.deps);

    const waitFor = async (pred: () => boolean) => {
      const end = Date.now() + 3000;
      while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
      if (!pred()) throw new Error(`Timed out waiting. Output so far:\n${buf}`);
    };

    await waitFor(() => buf.includes("Karsa Chat") && buf.includes("────") && buf.includes("perm:ask"));
    // Shift+Tab cycles permission mode right from the composer bar.
    stdin.write("\x1b[Z");
    await waitFor(() => buf.includes("Permission mode: auto-edit"));
    // No Enter pressed: typing "/" alone must immediately show the dropdown below the bottom rule. The
    // list is longer than the menu, so it shows the first commands and the position counter.
    stdin.write("/");
    await waitFor(() => buf.includes("/compact") && /1\/\d+/.test(buf));
    stdin.write("help");
    await waitFor(() => buf.includes("❯") && buf.includes("/help") && buf.includes("Show this help"));
    stdin.write("\r");
    await waitFor(() => buf.includes("Commands") && buf.includes("Shortcuts: Shift+Tab"));
    stdin.write("/exit\r");
    expect(await done).toBe(0);
  });
});
