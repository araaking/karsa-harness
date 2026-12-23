// F2-11: an outline appears only on a read that was cut off by the caps, never on a ranged read.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createReadTool } from "../../src/tools/read";
import { makeTmp, textOf } from "./helpers";

let tmp: Awaited<ReturnType<typeof makeTmp>>;
beforeEach(async () => {
  tmp = await makeTmp();
  const lines = Array.from({ length: 3000 }, (_, i) => (i % 500 === 0 ? `export function at${i}() {}` : `// filler ${i}`));
  await writeFile(join(tmp.dir, "big.ts"), `${lines.join("\n")}\n`);
});
afterEach(async () => {
  await tmp.cleanup();
});

const read = (params: Record<string, unknown>) => createReadTool({ cwd: tmp.dir }).execute("1", { path: "big.ts", ...params });

describe("read outline (F2-11)", () => {
  test("a read cut off by the line cap lists the symbols it did not show", async () => {
    const out = textOf(await read({}));
    expect(out).toContain("[showing lines 1-2000 of 3000");
    expect(out).toContain("[outline (partial): fn at2000@L2001, fn at2500@L2501]");
  });

  test("a ranged read gets no outline", async () => {
    for (const params of [{ limit: 10 }, { offset: 100, limit: 10 }, { offset: 2 }, { offset: 1001 }]) {
      expect(textOf(await read(params))).not.toContain("[outline");
    }
  });

  test("a whole file gets none", async () => {
    await writeFile(join(tmp.dir, "small.ts"), "export function a() {}\n");
    expect(textOf(await createReadTool({ cwd: tmp.dir }).execute("1", { path: "small.ts" }))).not.toContain("[outline");
  });
});
