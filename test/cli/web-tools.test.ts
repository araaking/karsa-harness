// F2-10 wiring: web tools are off by default (K13), the search key stays out of the shell and the
// transcript, and a host that nobody approved is asked about (denied when nobody is there).
// No test here lets a request leave: every web call is stopped by the permission gate.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { secretEnvNames } from "../../src/cli/session/session-env";
import { parseConfig } from "../../src/config";
import type { ToolCallInfo } from "../../src/core";
import { createFileRuleStore, createGate, createMemoryRuleStore, type GateOptions } from "../../src/permissions";
import { createWebFetchTool } from "../../src/tools";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { configToml, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

// No KEY / SECRET / TOKEN in the name, so only `web.api_key_env` itself can hide it.
const ENV_NAME = "KARSA_SEARCH_PASS";
const ENV_VALUE = "search-pass-value-that-must-stay-hidden";

const config = (web: string) => parseConfig(configToml({ extra: web }), { defaultMemoryProvider: "none" });

async function offeredTools(web: string): Promise<string[]> {
  await writeTestConfig(sb, { extra: web });
  const h = makeHarness(sb, { turns: [textReply("ok")] });
  expect(await runCli(["run", "-p", "hi"], h.deps)).toBe(0);
  return h.llm.requests[0]!.tools.map((t) => t.name).filter((n) => n.startsWith("web_"));
}

describe("web tools are opt-in (K13)", () => {
  test("no [web] table and enabled = false offer nothing", async () => {
    expect(await offeredTools("")).toEqual([]);
    expect(await offeredTools("\n[web]\nsearch = \"searxng\"\nsearch_url = \"http://localhost:8888\"\n")).toEqual([]);
  });

  test("enabled = true offers web_fetch only: the search provider is \"off\" by default", async () => {
    expect(config("\n[web]\nenabled = true\n").web).toEqual({ enabled: true, maxChars: 20_000, search: "off" });
    expect(await offeredTools("\n[web]\nenabled = true\n")).toEqual(["web_fetch"]);
  });

  test("a configured provider adds web_search", async () => {
    const web = "\n[web]\nenabled = true\nsearch = \"searxng\"\nsearch_url = \"http://localhost:8888\"\n";
    expect(await offeredTools(web)).toEqual(["web_fetch", "web_search"]);
  });
});

describe("the search key", () => {
  const web = `\n[web]\nenabled = true\nsearch = "brave"\napi_key_env = "${ENV_NAME}"\n`;

  test("web.api_key_env is a secret variable", () => {
    expect(secretEnvNames(config(web))).toContain(ENV_NAME);
  });

  test("bash cannot read it, even through env_passthrough, and its value is redacted from results", async () => {
    await writeTestConfig(sb, { extra: `${web}\n[bash]\nenv_passthrough = ["${ENV_NAME}"]\n` });
    await Bun.write(join(sb.cwd, "notes.txt"), `leaked: ${ENV_VALUE}\n`);
    const h = makeHarness(sb, {
      env: { [ENV_NAME]: ENV_VALUE },
      turns: [
        toolCallTurn([{ id: "c1", name: "bash", args: { command: `echo "pass=[$${ENV_NAME}]"` } }]),
        toolCallTurn([{ id: "c2", name: "read", args: { path: "notes.txt" } }]),
        textReply("done"),
      ],
    });
    expect(await runCli(["run", "-p", "show env", "--allow", "echo"], h.deps)).toBe(0);
    const results = h.llm.requests.at(-1)!.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
    expect(results[0]).toContain("pass=[]");
    expect(results[1]).toContain("leaked: ");
    expect(JSON.stringify(h.llm.requests)).not.toContain(ENV_VALUE);
    expect(h.out.text() + h.err.text()).not.toContain(ENV_VALUE);
  });
});

describe("a host is asked about before it is fetched", () => {
  test("unattended, an unapproved host is denied", async () => {
    await writeTestConfig(sb, { extra: "\n[web]\nenabled = true\n" });
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "c1", name: "web_fetch", args: { url: "http://a.invalid/x" } }]), textReply("done")],
    });
    await runCli(["run", "-p", "fetch"], h.deps);
    const result = JSON.stringify(h.llm.requests[1]!.messages.find((m) => m.role === "tool")!.content);
    expect(result).toContain("needs approval");
  });

  const fetchTool = createWebFetchTool();
  const call = (url: string): ToolCallInfo => ({ id: url, name: "web_fetch", args: { url }, describe: fetchTool.describe!({ url }) });
  const gate = (options: Partial<GateOptions>) =>
    createGate({
      cwd: sb.cwd,
      mode: "unattended",
      rules: [],
      allow: [],
      allowAll: false,
      store: createMemoryRuleStore(),
      irreversibleTools: new Set(),
      defaultAllowTools: new Set(),
      knownTools: new Set(["web_fetch"]),
      ...options,
    });
  const signal = new AbortController().signal;

  test("a rule for one host does not cover another", async () => {
    const check = gate({ rules: [{ action: "web", resource: "a.example", effect: "allow" }] });
    expect((await check(call("https://a.example/page"), signal)).decision).toBe("allow");
    expect((await check(call("https://b.example/page"), signal)).decision).toBe("deny");
    expect((await check(call("https://a.example.evil.test/"), signal)).decision).toBe("deny");
  });

  /** Answers every question with `answer` and records what was asked and what that answer was called. */
  const answering = (answer: string, store = createMemoryRuleStore()) => {
    const asked: string[] = [];
    const check = gate({
      mode: "interactive",
      store,
      ask: async (request) => {
        asked.push(`${request.summary} -> ${request.options.find((o) => o.id === answer)?.name}`);
        return { outcome: "selected", optionId: answer };
      },
    });
    return { check, asked };
  };

  test("a session grant for one host never covers another", async () => {
    const { check, asked } = answering("allow_session");
    for (const url of ["https://a.example/1", "https://a.example/2", "https://b.example/", "http://a.example:8080/", "https://a.example/3"]) {
      expect((await check(call(url), signal)).decision).toBe("allow");
    }
    expect(asked).toEqual([
      "Fetch a.example -> Allow web_fetch for a.example for this session",
      "Fetch b.example -> Allow web_fetch for b.example for this session",
      "Fetch a.example:8080 -> Allow web_fetch for a.example:8080 for this session",
    ]);
  });

  test("an \"always\" answer is saved for its host only, and an old whole-tool rule covers no fetch", async () => {
    const file = join(sb.home, "permissions.json");
    const first = answering("allow_always", createFileRuleStore(file));
    await first.check(call("https://a.example/1"), signal);
    expect(first.asked).toEqual(["Fetch a.example -> Always allow web_fetch for a.example in this project"]);

    // A later session reads the rule back from the file.
    const later = gate({ store: createFileRuleStore(file) });
    expect((await later(call("https://a.example/2"), signal)).decision).toBe("allow");
    expect((await later(call("https://b.example/"), signal)).decision).toBe("deny");

    const old = gate({ store: createMemoryRuleStore([{ kind: "tool", tool: "web_fetch" }]) });
    expect((await old(call("https://c.example/"), signal)).decision).toBe("deny");
  });

  test("each new host is a new question that shows the full URL", async () => {
    const asked: string[] = [];
    const check = gate({
      mode: "interactive",
      ask: async (request) => {
        asked.push(`${request.summary} | ${request.detail}`);
        return { outcome: "selected", optionId: "allow_once" };
      },
    });
    await check(call("https://a.example/?q=data"), signal);
    await check(call("https://b.example/x"), signal);
    expect(asked).toEqual(["Fetch a.example | https://a.example/?q=data", "Fetch b.example | https://b.example/x"]);
  });
});
