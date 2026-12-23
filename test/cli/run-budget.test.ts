// F1-09: a run stopped by a budget exits 3 and its result line says why.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

const turns = () => [toolCallTurn([{ id: "c1", name: "ls", args: {} }]), textReply("never")];
const resultLine = (h: ReturnType<typeof makeHarness>) =>
  JSON.parse(h.out.text().trim().split("\n").at(-1)!) as { stopReason: string; exitCode: number; error?: string };

describe("karsa run budgets (F1-09)", () => {
  test("max_total_tokens: exit 3, the --json result names the limit", async () => {
    await writeTestConfig(sb, { extra: "[limits]\nmax_total_tokens = 10\n" });
    const h = makeHarness(sb, { turns: turns() });
    expect(await runCli(["run", "-p", "x", "--json"], h.deps)).toBe(3);
    expect(resultLine(h)).toMatchObject({ stopReason: "max_turn_requests", exitCode: 3 });
    expect(resultLine(h).error).toContain("token budget");
  });

  test("--max-time: exit 3 and the limit is named", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: turns() });
    // The harness clock moves 7 ms per reading: any limit below that is over after the first call.
    expect(await runCli(["run", "-p", "x", "--json", "--max-time", "0.001"], h.deps)).toBe(3);
    expect(resultLine(h).error).toContain("wall-clock");
  });

  test("--max-time must be a number above 0", async () => {
    await writeTestConfig(sb);
    const h = makeHarness(sb, { turns: turns() });
    expect(await runCli(["run", "-p", "x", "--max-time", "0"], h.deps)).toBe(2);
  });
});
