import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createLineSource } from "../../src/shared/line-source";

async function collect(lines: AsyncIterable<string>): Promise<string[]> {
  const out: string[] = [];
  for await (const line of lines) out.push(line);
  return out;
}

describe("createLineSource", () => {
  test("drops an oversized line across multiple chunks without emitting its tail", async () => {
    const stream = new PassThrough();
    const oversize: number[] = [];
    const src = createLineSource(stream, { maxLineChars: 10, onOversize: (max) => oversize.push(max) });
    const done = collect(src.lines);
    stream.write("0123456");
    stream.write("789abc");
    stream.write("TAIL\nnext\r\nlast\r");
    stream.end();
    expect(await done).toEqual(["next", "last"]);
    expect(oversize).toEqual([10]);
  });

  test("handles null input and stop()", async () => {
    const empty = createLineSource(null);
    expect(empty.ended).toBe(true);
    expect(await collect(empty.lines)).toEqual([]);

    const stream = new PassThrough();
    const src = createLineSource(stream);
    const done = collect(src.lines);
    stream.write("one\n");
    src.stop();
    const got = await done;
    expect(src.ended).toBe(true);
    expect(got.every((l) => l === "one")).toBe(true);
  });
});
