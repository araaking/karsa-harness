import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseConfig, stringifyConfig, type Config } from "../../src/config";
import { buildVerifyHooks } from "../../src/cli/session/session-verify";
import { createEditBatches, createVerifyHook, formatVerifyBlock, runVerifyCommand } from "../../src/cli/session/verify";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeAgent, textOfMessage, textTool } from "../support/agent-helpers";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

describe("runVerifyCommand (real shell)", () => {
  test("runs a command and captures output + exit code", async () => {
    const ok = await runVerifyCommand("echo verify-works", tmp.dir);
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toContain("verify-works");
    const bad = await runVerifyCommand("echo oops; exit 3", tmp.dir);
    expect(bad.exitCode).toBe(3);
    expect(bad.output).toContain("oops");
  }, 30_000);

  test("the verify command sees the same filtered environment as the bash tool", async () => {
    const baseEnv = { ...process.env, KARSA_V_TOKEN: "t", KARSA_V_DATABASE_URL: "d", KARSA_V_COOKIE: "c", KARSA_V_PLAIN: "ok" };
    const run = await runVerifyCommand('echo "[$KARSA_V_TOKEN$KARSA_V_DATABASE_URL$KARSA_V_COOKIE] $KARSA_V_PLAIN"', tmp.dir, { baseEnv });
    expect(run.output).toContain("[] ok");
  }, 30_000);

  test("times out instead of hanging", async () => {
    const run = await runVerifyCommand("sleep 10", tmp.dir, { timeoutS: 1 });
    expect(run.timedOut).toBe(true);
  }, 30_000);

  test("formatVerifyBlock caps long output", () => {
    const block = formatVerifyBlock("bun test", {
      exitCode: 1,
      output: "x".repeat(50_000),
      timedOut: false,
      durationMs: 1500,
    });
    expect(block).toContain("[verify] bun test -> exit 1 (2s)");
    expect(block.length).toBeLessThan(10_000);
  });
});

describe("createVerifyHook through the agent loop", () => {
  test("appends the verify block after write only", async () => {
    const hook = createVerifyHook({
      command: "bun run typecheck",
      cwd: tmp.dir,
      run: async () => ({ exitCode: 2, output: "src/a.ts(1,1): error TS0000", timedOut: false, durationMs: 10 }),
    });
    const { agent } = makeAgent(
      [
        toolCallTurn([{ id: "c1", name: "write", args: { path: "a.ts" } }]),
        toolCallTurn([{ id: "c2", name: "read", args: {} }]),
        textReply("done"),
      ],
      {
        tools: [textTool("write", () => "wrote"), textTool("read", () => "read it")],
        hooks: { afterToolCall: hook },
      },
    );
    await agent.prompt("go");
    const tools = agent.messages.filter((m) => m.role === "tool").map((m) => textOfMessage(m));
    expect(tools[0]).toContain("wrote");
    expect(tools[0]).toContain("[verify] bun run typecheck -> exit 2");
    expect(tools[0]).toContain("error TS0000");
    expect(tools[1]).toBe("read it");
  });

  test("a throwing hook leaves the result untouched and is reported", async () => {
    const { agent, errors } = makeAgent(
      [toolCallTurn([{ id: "c1", name: "write", args: {} }]), textReply("done")],
      {
        tools: [textTool("write", () => "wrote")],
        hooks: {
          afterToolCall: async () => {
            throw new Error("hook boom");
          },
        },
      },
    );
    await agent.prompt("go");
    const tool = agent.messages.find((m) => m.role === "tool")!;
    expect(textOfMessage(tool)).toBe("wrote");
    expect(errors).toHaveLength(1);
  });

  test("runVerifyCommand honours AbortSignal and createVerifyHook serializes concurrent edits", async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const aborted = await runVerifyCommand("sleep 10", tmp.dir, { timeoutS: 30, signal: ac.signal });
    expect(aborted.exitCode).not.toBe(0);

    let inFlight = 0;
    let maxInFlight = 0;
    const hook = createVerifyHook({
      command: "echo check",
      cwd: tmp.dir,
      run: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 25));
        inFlight--;
        return { exitCode: 0, output: "ok", timedOut: false, durationMs: 25 };
      },
    });
    const baseCall = { id: "c", name: "edit", args: {}, describe: { action: "edit", resource: "a", summary: "e" } };
    const res = { content: [{ type: "text" as const, text: "edited" }] };
    await Promise.all([
      hook(baseCall, res),
      hook({ ...baseCall, id: "c2" }, res),
    ]);
    expect(maxInFlight).toBe(1);
  }, 30_000);
});

describe("one verify run per batch of edits", () => {
  const reply = toolCallTurn([1, 2, 3].map((n) => ({ id: `e${n}`, name: "edit", args: { text: `${n}` } })));
  for (const parallel of [false, true]) {
    test(`only the last edit of a ${parallel ? "parallel" : "sequential"} batch reports`, async () => {
      const batches = createEditBatches();
      let runs = 0;
      const hook = createVerifyHook({
        command: "check",
        cwd: tmp.dir,
        batches,
        parallel: () => parallel,
        run: async () => {
          runs++;
          await new Promise((r) => setTimeout(r, 20));
          return { exitCode: 0, output: "ok", timedOut: false, durationMs: 20 };
        },
      });
      const { agent } = makeAgent([reply, textReply("done")], {
        tools: [textTool("edit", () => "edited")],
        hooks: { afterToolCall: hook },
        limits: { parallelTools: parallel },
      });
      agent.subscribe((e) => {
        if (e.type === "message_end" && e.message.role === "assistant") batches.note(e.message.content);
      });
      await agent.prompt("go");
      const results = agent.messages.filter((m) => m.role === "tool").map((m) => textOfMessage(m));
      expect(results).toHaveLength(3);
      // In parallel the first edit may already be verifying when the others arrive.
      expect(runs).toBeLessThanOrEqual(parallel ? 2 : 1);
      expect(results.filter((t) => t.includes("not run yet"))).toHaveLength(3 - runs);
      expect(results.find((_, i) => i === 2) ?? "").toContain("[verify] check -> exit 0");
    });
  }
});

describe("[verify] config", () => {
  const OPTS = { defaultMemoryProvider: "default-mem" };
  const base = `
[llm]
provider = "openai-compat"
model = "m"
base_url = "http://localhost:8080/v1"
api_key_env = ""
`;
  test("parses and round-trips", () => {
    const c = parseConfig(`${base}\n[verify]\ncommand = "bun run typecheck"\ntimeout_s = 30\n`, OPTS);
    expect(c.verify).toEqual({ command: "bun run typecheck", timeoutS: 30 });
    expect(parseConfig(stringifyConfig(c), OPTS).verify).toEqual(c.verify);
  });
  test("absent section stays absent; empty command rejected", () => {
    expect(parseConfig(base, OPTS).verify).toBeUndefined();
    expect(() => parseConfig(`${base}\n[verify]\ncommand = ""\n`, OPTS)).toThrow("verify.command");
  });
});

describe("buildVerifyHooks: where [verify] never runs (F1-20)", () => {
  const hooksFor = (over: { trusted: boolean; clientDelegatedFs: boolean }, warnings: string[]) =>
    buildVerifyHooks({
      config: { verify: { command: "touch ran.marker" }, bash: { envPassthrough: [] } } as unknown as Config,
      cwd: tmp.dir,
      deps: { env: process.env, platform: process.platform },
      hiddenEnv: [],
      trust: { trusted: over.trusted, root: tmp.dir, quotedRoot: tmp.dir },
      clientDelegatedFs: over.clientDelegatedFs,
      batches: createEditBatches(),
      parallel: () => false,
      onWarning: (m) => warnings.push(m),
    });
  const afterWrite = async (hooks: ReturnType<typeof buildVerifyHooks>) => {
    const { agent } = makeAgent([toolCallTurn([{ id: "c1", name: "write", args: { path: "a.ts" } }]), textReply("done")], {
      tools: [textTool("write", () => "written")],
      ...(hooks.afterToolCall ? { hooks: { afterToolCall: hooks.afterToolCall } } : {}),
    });
    await agent.prompt("go");
    return existsSync(join(tmp.dir, "ran.marker"));
  };

  test("a trusted folder with local files runs it", async () => {
    const warnings: string[] = [];
    expect(await afterWrite(hooksFor({ trusted: true, clientDelegatedFs: false }, warnings))).toBe(true);
    expect(warnings).toEqual([]);
  }, 30_000);

  test.each([
    ["an untrusted folder", { trusted: false, clientDelegatedFs: false }, "not trusted"],
    ["files delegated to the ACP client", { trusted: true, clientDelegatedFs: true }, "delegated to the ACP client"],
  ])("%s gets a warning and no hook", async (_name, over, why) => {
    const warnings: string[] = [];
    const hooks = hooksFor(over, warnings);
    expect(hooks).toEqual({});
    expect(await afterWrite(hooks)).toBe(false);
    expect(warnings.join()).toContain(why);
  }, 30_000);
});
