// The child pool and task graph (F2-05): running and queue limits, dependency order, cycles.

import { describe, expect, test } from "bun:test";
import { createChildPool, type PoolRunResult } from "../../src/cli/session/child-pool";
import { validateTaskGraph } from "../../src/cli/session/task-graph";

function controlled() {
  const started: string[] = [];
  const finish = new Map<string, (r?: Partial<PoolRunResult>) => void>();
  const wakes: string[] = [];
  const pool = createChildPool({
    maxRunning: 2,
    maxQueued: 2,
    maxWakes: 1,
    runTask: (job) =>
      new Promise((resolve) => {
        const name = job.id.split("-")[1]!;
        started.push(name);
        finish.set(name, (r) => resolve({ text: `out ${name}`, stopReason: "end_turn", ...r }));
        job.signal.addEventListener("abort", () => resolve({ text: "", stopReason: "cancelled" }), { once: true });
      }),
    onWake: (s) => void wakes.push(s),
  });
  return { pool, started, finish, wakes };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const task = (id: string, after?: string[]) => ({ id, prompt: `do ${id}`, ...(after ? { after } : {}) });

describe("child pool", () => {
  test("runs at most max_running and refuses a batch over the queue", async () => {
    const { pool, started, finish } = controlled();
    const first = pool.submit([task("a"), task("b"), task("c")]);
    expect(first.ok).toBe(true);
    expect(started).toEqual(["a", "b"]);
    const tooMany = pool.submit([task("d"), task("e")]);
    expect(tooMany).toEqual({ ok: false, error: "Child queue full (max_queued=2, max_running=2)." });
    finish.get("a")!();
    await settle();
    expect(started).toEqual(["a", "b", "c"]);
    pool.stopAll();
  });

  test("starts a task only after its dependencies, with their output", async () => {
    const prompts: string[] = [];
    const pool = createChildPool({
      runTask: async (job) => {
        prompts.push(job.prompt);
        return { text: `out ${job.id}`, stopReason: "end_turn" };
      },
    });
    const sub = pool.submit([task("late", ["early"]), task("early")]);
    if (!sub.ok) throw new Error(sub.error);
    const done = await sub.wait;
    expect(done.map((j) => j.state)).toEqual(["completed", "completed"]);
    expect(prompts[0]).toBe("do early");
    expect(prompts[1]).toContain("out b1-early");
  });

  test("a failed dependency blocks what waits for it", async () => {
    const { pool, started, finish } = controlled();
    const sub = pool.submit([task("a"), task("b", ["a"])]);
    if (!sub.ok) throw new Error(sub.error);
    finish.get("a")!({ stopReason: "error" });
    const done = await sub.wait;
    expect(done.map((j) => j.state)).toEqual(["failed", "blocked"]);
    expect(started).toEqual(["a"]);
  });

  test("cycles, unknown ids, duplicates and more than 8 tasks are refused", () => {
    const error = (tasks: ReturnType<typeof task>[]) => {
      const r = validateTaskGraph(tasks);
      return r.ok ? "" : r.error;
    };
    expect(error([task("a", ["b"]), task("b", ["a"])])).toContain("cycle");
    expect(error([task("a", ["a"])])).toContain("itself");
    expect(error([task("a", ["x"])])).toContain("unknown task");
    expect(error([task("a"), task("a")])).toContain("Duplicate");
    expect(error(Array.from({ length: 9 }, (_, i) => task(`t${i}`)))).toContain("maximum 8");
  });

  test("background wake-ups stop at max_wakes; stopAll leaves nothing running", async () => {
    const { pool, finish, wakes } = controlled();
    pool.submit([task("a"), task("b"), task("c")], { background: true });
    finish.get("a")!();
    await settle();
    finish.get("b")!();
    await settle();
    expect(wakes).toHaveLength(1);
    pool.stopAll();
    await pool.wait();
    expect(pool.list().map((j) => j.state)).toEqual(["completed", "completed", "stopped"]);
    expect(pool.submit([task("z")]).ok).toBe(false);
  });
});
