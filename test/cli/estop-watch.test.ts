// One watcher of the emergency stop for all sessions of a process.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ESTOP_WATCH_MS, watchEstop, writeEstopState, type EstopState } from "../../src/cli/store/estop-store";
import type { Timers } from "../../src/cli/timers";

let home: string;
let ticks: (() => void)[];
let stopped: number;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "karsa-estop-"));
  ticks = [];
  stopped = 0;
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const timers: Pick<Timers, "every"> = {
  every(ms, fn) {
    expect(ms).toBe(ESTOP_WATCH_MS);
    ticks.push(fn);
    return () => void stopped++;
  },
};

describe("watching the emergency stop", () => {
  test("one timer and one read serve every watcher, and the last to go stops it", () => {
    const a: EstopState[] = [];
    const b: EstopState[] = [];
    const offA = watchEstop(home, (s) => void a.push(s), timers);
    const offB = watchEstop(home, (s) => void b.push(s), timers);
    expect(ticks).toHaveLength(1);
    writeEstopState(home, { all: true, network: false, tools: [], updatedAt: 1 });
    ticks[0]!();
    expect(a[0]!.all).toBe(true);
    expect(b[0]).toBe(a[0]!);
    offA();
    offA();
    ticks[0]!();
    expect([a.length, b.length, stopped]).toEqual([1, 2, 0]);
    offB();
    expect(stopped).toBe(1);
    // Nobody left: the next one starts a timer again.
    watchEstop(home, () => {}, timers)();
    expect([ticks.length, stopped]).toEqual([2, 2]);
  });

  test("a watcher that throws does not keep the others from the state", () => {
    const seen: EstopState[] = [];
    const offs = [
      watchEstop(
        home,
        () => {
          throw new Error("this one is broken");
        },
        timers,
      ),
      watchEstop(home, (s) => void seen.push(s), timers),
    ];
    ticks[0]!();
    expect(seen).toHaveLength(1);
    for (const off of offs) off();
  });

  test("another home has its own", () => {
    const other = mkdtempSync(join(tmpdir(), "karsa-estop-"));
    const offs = [watchEstop(home, () => {}, timers), watchEstop(other, () => {}, timers)];
    expect(ticks).toHaveLength(2);
    for (const off of offs) off();
    rmSync(other, { recursive: true, force: true });
  });
});
