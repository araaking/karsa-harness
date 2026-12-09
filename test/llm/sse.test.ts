import { describe, expect, test } from "bun:test";
import { parseSse, SseParser, type SseEvent } from "../../src/llm/sse";
import { byteChunks } from "./helpers";

function parseAll(chunks: Array<string | Uint8Array>): SseEvent[] {
  const p = new SseParser();
  const out: SseEvent[] = [];
  for (const c of chunks) out.push(...p.push(c));
  out.push(...p.end());
  return out;
}

async function collectStream(chunks: Uint8Array[], signal?: AbortSignal): Promise<SseEvent[]> {
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
  const out: SseEvent[] = [];
  for await (const e of parseSse(stream, signal)) out.push(e);
  return out;
}

describe("SseParser", () => {
  const sample =
    ": a comment\n" +
    "event: greet\n" +
    "data: héllo 世界 😀\n" +
    "\n" +
    "data: line one\n" +
    "data: line two\n" +
    "\n" +
    "data:no-space\n\n" +
    "event: only-event\n\n" + // no data: not dispatched
    "data\n\n"; // field without colon: empty data line

  const expected: SseEvent[] = [
    { event: "greet", data: "héllo 世界 😀" },
    { event: undefined, data: "line one\nline two" },
    { event: undefined, data: "no-space" },
    { event: undefined, data: "" },
  ];

  test("parses events, comments, names, multi-line data", () => {
    expect(parseAll([sample])).toEqual(expected);
  });

  test("same result for every chunk size, including cuts inside multi-byte characters", () => {
    for (let size = 1; size <= 9; size++) {
      expect(parseAll(byteChunks(sample, size))).toEqual(expected);
    }
  });

  test("a line split across string chunks is reassembled", () => {
    expect(parseAll(["da", "ta: hel", "lo\n", "\n"])).toEqual([{ event: undefined, data: "hello" }]);
  });

  test("CRLF and bare CR line endings, including CRLF split across chunks", () => {
    expect(parseAll(["data: a\r\n\r\ndata: b\r", "\n\r\ndata: c\r\r"])).toEqual([
      { event: undefined, data: "a" },
      { event: undefined, data: "b" },
      { event: undefined, data: "c" },
    ]);
  });

  test("strips a leading BOM and only one space after the colon", () => {
    expect(parseAll(["﻿data:  two spaces\n\n"])).toEqual([{ event: undefined, data: " two spaces" }]);
  });

  test("a last event without the final blank line is still delivered at end()", () => {
    expect(parseAll(["data: last"])).toEqual([{ event: undefined, data: "last" }]);
  });

  test("event name does not leak into the next event", () => {
    expect(parseAll(["event: a\ndata: 1\n\ndata: 2\n\n"])).toEqual([
      { event: "a", data: "1" },
      { event: undefined, data: "2" },
    ]);
  });
});

describe("parseSse", () => {
  test("stops at [DONE] and ignores whatever follows", async () => {
    const events = await collectStream(byteChunks("data: 1\n\ndata: [DONE]\n\ndata: 2\n\n", 4));
    expect(events).toEqual([{ event: undefined, data: "1" }]);
  });

  test("ends promptly when aborted while a read is pending", async () => {
    const controller = new AbortController();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("data: 1\n\n"));
      },
    });
    const out: SseEvent[] = [];
    const run = (async () => {
      for await (const e of parseSse(stream, controller.signal)) {
        out.push(e);
        controller.abort();
      }
    })();
    const winner = await Promise.race([run.then(() => "done"), Bun.sleep(1000).then(() => "timeout")]);
    expect(winner).toBe("done");
    expect(out).toHaveLength(1);
  });
});
