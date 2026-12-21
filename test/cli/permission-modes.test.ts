import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { parseConfig, stringifyConfig } from "../../src/config";
import { createGate, createMemoryRuleStore } from "../../src/permissions";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";

const OPTS = { defaultMemoryProvider: "none" };
const BASE = `[llm]\nprovider = "openai-compat"\nmodel = "m"\nbase_url = "https://x/v1"\napi_key_env = "K"\n`;

describe("permission modes (strict, ask, auto-edit, auto)", () => {
  let sb: Sandbox;
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  test("config parses and round-trips [permissions] default_mode", () => {
    const cfg = parseConfig(`${BASE}\n[permissions]\ndefault_mode = "auto-edit"\n`, OPTS);
    expect(cfg.permissions.defaultMode).toBe("auto-edit");
    expect(stringifyConfig(cfg)).toContain('default_mode = "auto-edit"');

    const askCfg = parseConfig(`${BASE}\n[permissions]\ndefault_mode = "ask"\n`, OPTS);
    expect(stringifyConfig(askCfg)).not.toContain("default_mode");
  });

  test("gate enforces strict, ask, auto-edit, and auto while preserving hard-deny, secrets, and irreversible guards", async () => {
    let mode: "strict" | "ask" | "auto-edit" | "auto" = "strict";
    let asked = 0;
    const gate = createGate({
      cwd: sb.cwd,
      mode: "interactive",
      rules: [],
      allow: [],
      allowAll: false,
      getPermissionMode: () => mode,
      store: createMemoryRuleStore(),
      irreversibleTools: new Set(["forget"]),
      defaultAllowTools: new Set(["todo"]),
      knownTools: new Set(["read", "write", "edit", "bash", "forget", "todo"]),
      ask: async () => {
        asked++;
        return { outcome: "selected", optionId: "allow_once" };
      },
    })!;
    const sig = new AbortController().signal;
    const readOnlyBash = { id: "b1", name: "bash", args: { command: "git status" }, describe: { action: "bash", resource: "git status", summary: "Run: git status" } };
    const mutatingBash = { id: "b2", name: "bash", args: { command: "echo hi > a.txt" }, describe: { action: "bash", resource: "echo hi > a.txt", summary: "Run: echo" } };
    const writeInCwd = { id: "w1", name: "write", args: { path: join(sb.cwd, "app.ts"), content: "x" }, describe: { action: "write", resource: join(sb.cwd, "app.ts"), summary: "Write app.ts" } };
    const writeSecret = { id: "w2", name: "write", args: { path: join(sb.cwd, ".env"), content: "SECRET=1" }, describe: { action: "write", resource: join(sb.cwd, ".env"), summary: "Write .env" } };
    const writeOutside = { id: "w3", name: "write", args: { path: join(sb.root, "outside.ts"), content: "x" }, describe: { action: "write", resource: join(sb.root, "outside.ts"), summary: "Write outside" } };
    const forgetCall = { id: "f1", name: "forget", args: {}, describe: { action: "forget", resource: "", summary: "Forget" } };
    const catastrophic = { id: "d1", name: "bash", args: { command: "rm -rf /" }, describe: { action: "bash", resource: "rm -rf /", summary: "rm" } };

    // strict: even read-only bash asks
    asked = 0;
    expect((await gate(readOnlyBash, sig)).decision).toBe("allow");
    expect(asked).toBe(1);

    // ask: read-only bash auto-allows; write asks
    mode = "ask";
    asked = 0;
    expect((await gate(readOnlyBash, sig)).decision).toBe("allow");
    expect(asked).toBe(0);
    await gate(writeInCwd, sig);
    expect(asked).toBe(1);

    // auto-edit: write inside cwd auto-allows; secret, outside, and mutating bash still ask
    mode = "auto-edit";
    asked = 0;
    await gate(writeInCwd, sig);
    expect(asked).toBe(0);
    await gate(writeSecret, sig);
    await gate(writeOutside, sig);
    await gate(mutatingBash, sig);
    expect(asked).toBe(3);

    // auto: write & mutating bash auto-allow; irreversible & catastrophic still ask/deny
    mode = "auto";
    asked = 0;
    await gate(writeInCwd, sig);
    await gate(mutatingBash, sig);
    expect(asked).toBe(0);
    await gate(forgetCall, sig);
    expect(asked).toBe(1);
    expect((await gate(catastrophic, sig)).decision).toBe("deny");
  });

  test("live /perm command and --permission flag work in karsa chat", async () => {
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "auto.txt", content: "ok" } }]),
        textReply("written-without-prompt"),
      ],
      stdin: scriptedStdin(["/perm", "/perm auto-edit", "write it", "/exit"]),
    });
    expect(await runCli(["chat", "--permission", "strict"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Permission mode: strict");
    expect(out).toContain("Permission mode set to auto-edit");
    expect(out).not.toContain("Permission needed");
    expect(await Bun.file(join(sb.cwd, "auto.txt")).text()).toBe("ok");
  });
});
