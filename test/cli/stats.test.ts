import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli";
import { appendSpend, type SpendEntry } from "../../src/cli/store/spend";
import { makeHarness, makeSandbox, type Sandbox } from "./helpers";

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

function entry(over: Partial<SpendEntry>): SpendEntry {
  return {
    t: NOW,
    surface: "chat",
    session: "s",
    model: "model-a",
    usage: { input: 100, output: 50, cacheRead: 300, cacheWrite: 0 },
    cost: 0.5,
    kind: "prompt",
    ...over,
  };
}

async function stats(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const h = makeHarness(sb);
  const code = await runCli(["stats", ...args], h.deps);
  return { code, out: h.out.text(), err: h.err.text() };
}

const rowOf = (out: string, name: string) => out.split("\n").find((l) => l.startsWith(`${name} `))?.split(/ +/);

describe("karsa stats", () => {
  test("an empty ledger is one plain line, without a config", async () => {
    const r = await stats();
    expect(r).toMatchObject({ code: 0, out: "No prompts recorded in the last 30 days.\n", err: "" });
  });

  test("totals, days, models and surfaces; reviews cost but are not prompts", async () => {
    await appendSpend(sb.home, entry({}));
    await appendSpend(sb.home, entry({ t: NOW - DAY, surface: "run", model: "a-model-with-a-very-long-name-indeed", cost: null }));
    await appendSpend(sb.home, entry({ kind: "review", cost: 0.25 }));
    await appendSpend(sb.home, entry({ t: NOW - 40 * DAY, cost: 100 }));
    const r = await stats();
    expect(r.code).toBe(0);
    expect(rowOf(r.out, "total")).toEqual(["total", "2", "1200", "150", "75%", "$0.7500", "1"]);
    expect(rowOf(r.out, "model-a")).toEqual(["model-a", "1", "800", "100", "75%", "$0.7500", "-"]);
    // A cost nobody knows is not shown as $0.
    expect(rowOf(r.out, "run")).toEqual(["run", "1", "400", "50", "75%", "unknown", "1"]);
    expect(r.out).toContain("2026-12-09");
    expect(r.out).toContain("2026-12-08");
    expect(r.out).toContain("Background reviews: 1, $0.2500");
    expect(r.out).toContain("1 without a known price");
    for (const line of r.out.split("\n")) expect(line.length).toBeLessThanOrEqual(80);
  });

  test("--days narrows or widens the period", async () => {
    await appendSpend(sb.home, entry({ t: NOW - 40 * DAY }));
    expect((await stats("--days", "1")).out).toBe("No prompts recorded today.\n");
    expect(rowOf((await stats("--days", "60")).out, "total")?.[1]).toBe("1");
  });

  test("wrong usage exits 2", async () => {
    for (const args of [["--days", "0"], ["--days", "x"], ["--days", "1.5"], ["--nope"], ["extra"]]) {
      expect((await stats(...args)).code).toBe(2);
    }
  });
});
