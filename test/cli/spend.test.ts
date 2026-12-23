import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { createReviewRun } from "../../src/cli/session/review";
import { openSession } from "../../src/cli/session/session";
import { appendSpend, readSpend, type SpendEntry } from "../../src/cli/store/spend";
import { spendDir, spendLogPath } from "../../src/config";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
});
afterEach(async () => {
  await sb.cleanup();
});

/** The harness clock starts here. */
const NOW = Date.UTC(2026, 11, 9, 10, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const PRICE = `[pricing."fake-model"]\ninput = 1\noutput = 2`;
/** Costs $1 with the price above. */
const ONE_DOLLAR = { usage: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } };

function entry(over: Partial<SpendEntry> = {}): SpendEntry {
  return {
    t: NOW,
    surface: "run",
    session: "old",
    model: "fake-model",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
    cost: 1,
    kind: "prompt",
    ...over,
  };
}

const ledger = () => readSpend(sb.home, 0);
const readCall = { id: "c1", name: "read", args: { path: "a.txt" } };

describe("the spend ledger", () => {
  test("one private line per finished prompt, without prompt text or paths", async () => {
    await writeTestConfig(sb, { extra: PRICE, contextWindow: 10_000_000 });
    const h = makeHarness(sb, { turns: [textReply("ok", ONE_DOLLAR)] });
    expect(await runCli(["run", "-p", "SECRET-PROMPT-TEXT"], h.deps)).toBe(0);
    const entries = await ledger();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      surface: "run",
      session: "sess0001",
      model: "fake-model",
      cost: 1,
      kind: "prompt",
      usage: ONE_DOLLAR.usage,
    });
    const path = spendLogPath(sb.home, entries[0]!.t);
    const text = await Bun.file(path).text();
    expect(text).not.toContain("SECRET-PROMPT-TEXT");
    expect(text).not.toContain(sb.cwd);
    if (process.platform !== "win32") {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(spendDir(sb.home))).mode & 0o777).toBe(0o700);
    }
  });

  test("an unknown price is written as null, not 0", async () => {
    await writeTestConfig(sb);
    await runCli(["run", "-p", "x"], makeHarness(sb, { turns: [textReply("ok")] }).deps);
    expect((await ledger())[0]!.cost).toBeNull();
  });

  test("a torn or corrupt line is skipped and does not swallow the next one", async () => {
    await appendSpend(sb.home, entry());
    const path = spendLogPath(sb.home, NOW);
    await Bun.write(path, `${await Bun.file(path).text()}{"t":1,"nonsense\n[1]\nnull\n{"t":`);
    await appendSpend(sb.home, entry({ cost: 2 }));
    expect((await ledger()).map((e) => e.cost)).toEqual([1, 2]);
  });

  test("one file per month; older months are not read", async () => {
    await appendSpend(sb.home, entry({ t: NOW - 60 * DAY }));
    await appendSpend(sb.home, entry());
    expect(await readdir(spendDir(sb.home))).toHaveLength(2);
    expect(await readSpend(sb.home, NOW - DAY)).toHaveLength(1);
    expect(await ledger()).toHaveLength(2);
  });

  test("a sub-agent's spend is counted once, inside its parent's prompt", async () => {
    await writeTestConfig(sb, { extra: PRICE, contextWindow: 10_000_000 });
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "s1", name: "subagent", args: { prompt: "look around" } }], ONE_DOLLAR),
        textReply("child", ONE_DOLLAR),
        textReply("done", ONE_DOLLAR),
      ],
    });
    expect(await runCli(["run", "-p", "x", "--allow", "subagent"], h.deps)).toBe(0);
    const entries = await ledger();
    expect(entries).toHaveLength(1);
    expect(entries[0]!.cost).toBe(3);
  });

  test("a background review is written as its own line", async () => {
    await writeTestConfig(sb, { extra: PRICE, contextWindow: 10_000_000 });
    const h = makeHarness(sb, { turns: [textReply("nothing to save", ONE_DOLLAR)] });
    const session = await openSession({
      mode: "interactive",
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      allow: [],
      allowAll: false,
      surface: "web",
      onWarning: () => {},
    });
    const run = createReviewRun(session.reviewKit!, { kind: "skill", index: 1, history: [] });
    await run.agent.prompt("review");
    await run.agent.close?.();
    await session.stop();
    expect(await ledger()).toMatchObject([{ kind: "review", surface: "web", cost: 1 }]);
  });
});

describe("spend caps", () => {
  const capped = (key: string, cap: number) => writeTestConfig(sb, { extra: `${PRICE}\n[limits]\n${key} = ${cap}`, contextWindow: 10_000_000 });

  test("a prompt is refused once today's spend reached the daily cap", async () => {
    await capped("max_cost_usd_per_day", 2);
    await appendSpend(sb.home, entry({ cost: 2 }));
    const h = makeHarness(sb, { turns: [textReply("never")] });
    expect(await runCli(["run", "-p", "x", "--json"], h.deps)).toBe(3);
    expect(h.llm.calls).toBe(0);
    expect(h.err.text()).toContain("Daily spend cap reached: $2.00 used of $2.00 (limits.max_cost_usd_per_day");
    expect(JSON.parse(h.out.text().trim().split("\n").at(-1)!)).toMatchObject({ type: "result", exitCode: 3, costUsd: 0 });
    expect(await ledger()).toHaveLength(1);
  });

  test("yesterday does not count for the day, but does for the month", async () => {
    await appendSpend(sb.home, entry({ t: NOW - 2 * DAY, cost: 5 }));
    await capped("max_cost_usd_per_day", 2);
    expect(await runCli(["run", "-p", "x"], makeHarness(sb, { turns: [textReply("ok", ONE_DOLLAR)] }).deps)).toBe(0);

    await capped("max_cost_usd_per_month", 2);
    const month = makeHarness(sb, { turns: [textReply("never")] });
    expect(await runCli(["run", "-p", "x"], month.deps)).toBe(3);
    expect(month.err.text()).toContain("Monthly spend cap reached");
    expect(month.err.text()).toContain("limits.max_cost_usd_per_month");
  });

  test("one long prompt stops before the model call that would follow the cap", async () => {
    await capped("max_cost_usd_per_day", 2);
    await appendSpend(sb.home, entry({ cost: 1 }));
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    const h = makeHarness(sb, { turns: [toolCallTurn([readCall], ONE_DOLLAR), textReply("never")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(3);
    expect(h.llm.calls).toBe(1);
    expect(h.err.text()).toContain("Daily spend cap reached: $2.00 used of $2.00");
  });

  test("a sub-agent is held to the same cap", async () => {
    await capped("max_cost_usd_per_day", 2);
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "s1", name: "subagent", args: { prompt: "read a lot" } }], ONE_DOLLAR),
        toolCallTurn([readCall], ONE_DOLLAR),
        textReply("never"),
      ],
    });
    expect(await runCli(["run", "-p", "x", "--allow", "subagent"], h.deps)).toBe(3);
    expect(h.llm.calls).toBe(2);
    expect((await ledger()).at(-1)!.cost).toBe(2);
  });

  test("a model without a price is warned about once, naming the config table", async () => {
    await writeTestConfig(sb, { extra: "[limits]\nmax_cost_usd_per_day = 1" });
    const h = makeHarness(sb, { turns: [toolCallTurn([readCall]), textReply("ok")] });
    await Bun.write(join(sb.cwd, "a.txt"), "a");
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(0);
    expect(h.err.text().split('[pricing."fake-model"]')).toHaveLength(2);
  });

  test("a ledger that cannot be read refuses the prompt when a cap is set, and only then", async () => {
    await mkdir(sb.home, { recursive: true });
    await Bun.write(spendDir(sb.home), "a file where the folder should be");
    await writeTestConfig(sb, { extra: PRICE, contextWindow: 10_000_000 });
    const free = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await runCli(["run", "-p", "x"], free.deps)).toBe(0);
    expect(free.err.text()).toContain("the spend ledger cannot be written");

    await capped("max_cost_usd_per_day", 100);
    const h = makeHarness(sb, { turns: [textReply("never")] });
    expect(await runCli(["run", "-p", "x"], h.deps)).toBe(3);
    expect(h.err.text()).toContain("the spend ledger cannot be read");
    expect(h.llm.calls).toBe(0);
  });
});
