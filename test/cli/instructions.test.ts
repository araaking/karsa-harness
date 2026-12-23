// User-global and nested instructions through a real session (F1-15): what the model is sent, in an
// untrusted folder, after a compaction and in a sub-agent. Temp KARSA_HOME and project only.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { guardedWrite } from "../../src/permissions/policy";
import type { LlmRequest } from "../../src/llm/types";
import { textReply, type Turn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { call, openHost, script } from "./subagent-support";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await Bun.write(join(sb.home, "AGENTS.md"), "USER PREFERENCE");
  await Bun.write(join(sb.cwd, "AGENTS.md"), "PROJECT RULES");
  await mkdir(join(sb.cwd, "pkg"), { recursive: true });
  await Bun.write(join(sb.cwd, "pkg", "AGENTS.md"), "PKG RULES");
  await Bun.write(join(sb.cwd, "pkg", "x.ts"), "export const x = 1;\n");
});
afterEach(async () => {
  await sb.cleanup();
});

const textOf = (req: LlmRequest): string =>
  req.messages.flatMap((m) => m.content.map((c) => (c.type === "text" ? c.text : ""))).join("\n");
const count = (text: string, needle: string): number => text.split(needle).length - 1;

const NESTED = "[instructions]\nnested = true\n";
const readX = (id: string) => call(id, "read", { path: "pkg/x.ts" });

/** A nested file as it was appended to a result (a compaction summary folds it onto one line). */
const PKG_BLOCK = "\nPKG RULES\n</project_instructions>";

async function run(turns: Turn[], config: string, env: Record<string, string | undefined> = {}) {
  await writeTestConfig(sb, { extra: config });
  const h = makeHarness(sb, { turns, env });
  const { host } = await openHost(h, {}, { allow: ["subagent"] });
  return { h, host };
}

describe("instructions in a session (F1-15)", () => {
  test("defaults: the user's file before the project's, nested files not loaded", async () => {
    const { h, host } = await run([readX("r1"), textReply("done")], "");
    await host.prompt("look");
    const first = textOf(h.llm.requests[0]!);
    expect(first.indexOf("USER PREFERENCE")).toBeGreaterThan(-1);
    expect(first.indexOf("USER PREFERENCE")).toBeLessThan(first.indexOf("PROJECT RULES"));
    expect(textOf(h.llm.requests[1]!)).not.toContain("PKG RULES");
    await host.close();
  });

  test("user = false leaves the user's file out", async () => {
    const { h, host } = await run([textReply("done")], "[instructions]\nuser = false\n");
    await host.prompt("look");
    expect(textOf(h.llm.requests[0]!)).not.toContain("USER PREFERENCE");
    expect(textOf(h.llm.requests[0]!)).toContain("PROJECT RULES");
    await host.close();
  });

  test("untrusted folder: only the user's file, neither project nor nested", async () => {
    const { h, host } = await run([readX("r1"), textReply("done")], NESTED, { KARSA_TRUST_PROJECT: undefined });
    await host.prompt("look");
    const all = textOf(h.llm.requests[1]!);
    expect(all).toContain("USER PREFERENCE");
    expect(all).not.toContain("PROJECT RULES");
    expect(all).not.toContain("PKG RULES");
    await host.close();
  });

  test("after a compaction both the user's file and the nested one come back", async () => {
    const long = "word ".repeat(200);
    const { h, host } = await run(
      [readX("r1"), textReply(long), textReply(long), textReply(long), readX("r2"), textReply("done")],
      `${NESTED}[compaction]\nkeep_recent = 2\nllm = false\n`,
    );
    await host.prompt("first");
    expect(count(textOf(h.llm.requests[1]!), PKG_BLOCK)).toBe(1);
    await host.prompt("second");
    await host.prompt("third");
    expect(await host.dispatchLine("/compact")).toMatchObject({ output: expect.stringContaining("Conversation compacted") });
    await host.prompt("fourth");
    const after = textOf(h.llm.requests.at(-2)!);
    expect(count(after, "USER PREFERENCE")).toBe(1);
    expect(count(after, "PROJECT RULES")).toBe(1);
    expect(after).not.toContain(PKG_BLOCK);
    expect(count(textOf(h.llm.requests.at(-1)!), PKG_BLOCK)).toBe(1);
    await host.close();
  });

  test("a sub-agent gets the nested file of what it reads", async () => {
    const seen: string[] = [];
    const { host } = await run(
      script([call("s1", "subagent", { prompt: "look at pkg" })], (req) => {
        seen.push(textOf(req));
        return seen.length === 1 ? readX("r1") : textReply("child done");
      }),
      NESTED,
    );
    await host.prompt("delegate");
    expect(seen).toHaveLength(2);
    expect(count(seen[1]!, PKG_BLOCK)).toBe(1);
    await host.close();
  });

  test("a user AGENTS.md in a custom Karsa home is never written on a shortcut", () => {
    const write = { id: "w", name: "write", args: { path: join(sb.home, "AGENTS.md") } };
    const asked = guardedWrite(
      { ...write, describe: { action: "write", resource: join(sb.home, "AGENTS.md"), summary: "write" } },
      { cwd: sb.cwd, platform: process.platform },
    );
    expect(asked).toBe("agent-config");
  });
});
