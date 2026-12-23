// F1-14: the request trace is opt-in, private and keyless; the cache-miss notice fires once per miss.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { buildLlmClient } from "../../src/cli/session/llm";
import { createCacheMissWatcher } from "../../src/cli/store/trace";
import type { LlmConfig } from "../../src/config";
import type { FetchFn } from "../../src/llm";
import { fixtureResponse, collect } from "../llm/helpers";
import { makeTmp } from "../tools/helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
});
afterEach(async () => {
  await tmp.cleanup();
});

const KEY = "sk-ant-trace-SECRET-0123456789";
const llm = { provider: "anthropic", model: "test-model", apiKeyEnv: "TRACE_KEY" } as LlmConfig;
const fetch: FetchFn = async () => fixtureResponse("anthropic-text.sse");

async function call(extra: Parameters<typeof buildLlmClient>[3]): Promise<void> {
  await collect(buildLlmClient(llm, KEY, fetch, extra));
}

describe("request trace (F1-14)", () => {
  test("no opt-in: no trace folder", async () => {
    await call({ home: tmp.dir, sessionId: "s1", env: {} });
    expect(await readdir(tmp.dir)).toEqual([]);
  });

  for (const [label, extra] of [
    ["[debug] trace = true", { trace: true }],
    ["KARSA_TRACE=1", { env: { KARSA_TRACE: "1" } }],
  ] as const) {
    test(`${label}: a 0600 file without the key`, async () => {
      await call({ home: tmp.dir, sessionId: "s1", ...extra });
      const file = join(tmp.dir, "traces", "s1.jsonl");
      const text = await readFile(file, "utf8");
      expect(text.trim().split("\n")).toHaveLength(2);
      expect(text).not.toContain(KEY);
      expect(text).toContain("[REDACTED]");
      if (process.platform !== "win32") {
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await stat(join(tmp.dir, "traces"))).mode & 0o777).toBe(0o700);
      }
    });
  }
});

describe("cache-miss notice", () => {
  const usage = (cacheRead: number) => ({ input: 100, output: 1, cacheRead, cacheWrite: cacheRead ? 0 : 5000 });

  test("once per drop to zero on the same model", () => {
    const notices: string[] = [];
    const watch = createCacheMissWatcher((m) => notices.push(m));
    watch.observe("m", usage(5000));
    watch.observe("m", usage(0));
    watch.observe("m", usage(0));
    expect(notices).toHaveLength(1);
    watch.observe("m", usage(5000));
    watch.observe("m", usage(0));
    expect(notices).toHaveLength(2);
  });

  test("not after a model switch", () => {
    const notices: string[] = [];
    const watch = createCacheMissWatcher((m) => notices.push(m));
    watch.observe("m", usage(5000));
    watch.observe("other", usage(0));
    expect(notices).toEqual([]);
  });
});
