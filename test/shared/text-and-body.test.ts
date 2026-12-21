import { describe, expect, test } from "bun:test";
import { BodyTooLargeError, readBodyCapped } from "../../src/shared/capped-body";
import { stripTerminalControls, stripTerminalControlsMultiline } from "../../src/shared/terminal-text";

describe("terminal text", () => {
  const hostile = "a\x1b[2K\x1b[Gb\x1b]52;c;ZXZpbA==\x07c\x1b]0;title\x1b\\d\x9b31me\x08f";
  test("escape sequences and control characters are removed", () => {
    expect(stripTerminalControls(hostile)).toBe("abcdef");
    expect(stripTerminalControls("a\nb\tc")).toBe("abc");
  });
  test("the multi-line form keeps newlines and tabs only", () => {
    expect(stripTerminalControlsMultiline(`x\r\ny\tz\r${hostile}`)).toBe("x\ny\tzabcdef");
  });
});

describe("readBodyCapped", () => {
  const chunks = (n: number, size: number) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(size).fill(97));
          c.close();
        },
      }),
    );
  test("returns the text under the cap", async () => {
    expect(await readBodyCapped(chunks(3, 10), 30)).toBe("a".repeat(30));
  });
  test("stops over the cap, declared or streamed", async () => {
    await expect(readBodyCapped(chunks(4, 10), 30)).rejects.toBeInstanceOf(BodyTooLargeError);
    const declared = new Response("x", { headers: { "content-length": "999" } });
    await expect(readBodyCapped(declared, 30)).rejects.toBeInstanceOf(BodyTooLargeError);
  });
  test("a multi-byte character split over chunks survives", async () => {
    const bytes = new TextEncoder().encode("héé");
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const b of bytes) c.enqueue(new Uint8Array([b]));
        c.close();
      },
    });
    expect(await readBodyCapped(new Response(body), 30)).toBe("héé");
  });
});
