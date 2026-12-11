import { describe, expect, test } from "bun:test";
import { createMemoryProvider, createNoneProvider, memoryProviderNames, startMemory } from "../../src/memory";
import type { MemoryProvider } from "../../src/memory";

describe("none provider", () => {
  test("does nothing", async () => {
    const p = createNoneProvider();
    expect(p.name).toBe("none");
    expect(await p.doctor()).toEqual([]);
    await p.setup({ info() {}, confirm: async () => true, input: async () => "" }, { yes: true, cwd: ".", options: {} });
    const s = await p.start({ cwd: ".", sessionId: "s" });
    expect(s.guidance).toBe("");
    expect(s.tools).toEqual([]);
    expect(s.contextProvider).toBeUndefined();
    await s.onTurnEnd({ sessionId: "s", userText: "u", assistantText: "a", messages: [], stopReason: "end_turn" });
    await s.stop();
  });
});

describe("registry", () => {
  test("names", () => {
    expect([...memoryProviderNames].sort()).toEqual(["ingatan", "mcp", "none"]);
  });
  test("creates all providers", () => {
    expect(createMemoryProvider("none", {}).name).toBe("none");
    expect(createMemoryProvider("ingatan", {}).name).toBe("ingatan");
    expect(createMemoryProvider("mcp", {}).name).toBe("mcp");
  });
  test("unknown name lists the valid ones", () => {
    expect(() => createMemoryProvider("nope", {})).toThrow(/Unknown memory provider "nope".*ingatan.*none/);
    expect(() => createMemoryProvider("toString", {})).toThrow(/Unknown memory provider/);
  });
});

describe("startMemory", () => {
  const ctx = { cwd: ".", sessionId: "s" };
  function broken(start: MemoryProvider["start"]): MemoryProvider {
    return { name: "broken", setup: async () => {}, doctor: async () => [], start };
  }

  test("returns the provider session on success", async () => {
    const session = await createNoneProvider().start(ctx);
    const got = await startMemory(broken(async () => session), ctx, () => {
      throw new Error("no warning expected");
    });
    expect(got).toBe(session);
  });

  test("falls back to none with a warning when start throws", async () => {
    const warnings: string[] = [];
    const s = await startMemory(
      broken(async () => {
        throw new Error("boom");
      }),
      ctx,
      (m) => warnings.push(m),
    );
    expect(s.guidance).toBe("");
    expect(s.tools).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("boom");
    expect(warnings[0]).toContain("broken");
  });

  test("falls back when start throws synchronously", async () => {
    const warnings: string[] = [];
    const s = await startMemory(
      broken(() => {
        throw new Error("sync");
      }),
      ctx,
      (m) => warnings.push(m),
    );
    expect(s.tools).toEqual([]);
    expect(warnings[0]).toContain("sync");
  });

  test("falls back on timeout and stops a late session", async () => {
    const warnings: string[] = [];
    let stopped = false;
    const late = {
      ...(await createNoneProvider().start(ctx)),
      stop: async () => {
        stopped = true;
      },
    };
    const s = await startMemory(
      broken(() => new Promise((r) => setTimeout(() => r(late), 60))),
      ctx,
      (m) => warnings.push(m),
      10,
    );
    expect(s.tools).toEqual([]);
    expect(warnings[0]).toContain("timed out");
    await new Promise((r) => setTimeout(r, 150));
    expect(stopped).toBe(true);
  });
});
