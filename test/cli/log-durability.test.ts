// `[sessions] durability` reaches the session log (F2-19 f); `[memory] upkeep` no longer exists.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { openSession } from "../../src/cli/session/session";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { parseConfig, stringifyConfig } from "../../src/config";
import * as core from "../../src/core";
import { configToml, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

const parse = (extra: string) => parseConfig(configToml({ extra }), { defaultMemoryProvider: "none" });

let sb: Sandbox | undefined;
afterEach(async () => {
  await sb?.cleanup();
  sb = undefined;
});

describe("session log durability", () => {
  test("is read from [sessions], survives a rewrite, and refuses other values", () => {
    const config = parse('[sessions]\ndurability = "entry"\n');
    expect(config.sessions?.durability).toBe("entry");
    expect(parseConfig(stringifyConfig(config), { defaultMemoryProvider: "none" }).sessions).toEqual(config.sessions!);
    expect(parse("[sessions]\nmax_spill_mb = 5\n").sessions?.durability).toBeUndefined();
    expect(() => parse('[sessions]\ndurability = "never"\n')).toThrow("sessions.durability");
  });

  test("the session opens its log with it", async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb, { extra: '[sessions]\ndurability = "close"\n' });
    const h = makeHarness(sb, { turns: [] });
    const sink = spyOn(core, "createFileSink");
    try {
      const session = await openSession({ mode: "unattended", allow: [], allowAll: false, deps: h.deps, loaded: await loadCliConfig(h.deps), onWarning: () => {} });
      await session.stop();
      expect(sink.mock.calls[0]![1]).toEqual({ durability: "close" });
    } finally {
      sink.mockRestore();
    }
  });
});

describe("[memory] upkeep", () => {
  test("is not a key: upkeep is the read-only `/memory maintain`, never automatic", () => {
    expect(() => parseConfig(configToml().replace('provider = "none"', 'provider = "none"\nupkeep = true'), { defaultMemoryProvider: "none" })).toThrow(
      "memory.upkeep",
    );
  });
});
