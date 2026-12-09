import { describe, expect, test } from "bun:test";
import { MAX_BYTES, MAX_LINES, byteLength, truncateMiddle } from "../../src/tools/truncate";

describe("truncateMiddle", () => {
  test("input under the limits is untouched", () => {
    const text = "a\nb\nc\n";
    expect(truncateMiddle(text, "/x/out.txt")).toEqual({ text, truncated: false, omittedLines: 0 });
  });

  test("line limit keeps head and tail and cuts the middle", () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const r = truncateMiddle(lines.join("\n"), "/x/out.txt");
    expect(r.truncated).toBe(true);
    const out = r.text.split("\n");
    expect(out.length).toBeLessThanOrEqual(MAX_LINES);
    expect(out[0]).toBe("line 1");
    expect(out[out.length - 1]).toBe("line 5000");
    expect(r.text).toContain(`[${r.omittedLines} lines truncated; full output: /x/out.txt]`);
    expect(r.omittedLines).toBe(5000 - (out.length - 1));
  });

  test("byte limit keeps head and tail", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `${i + 1}:${"x".repeat(500)}`);
    const r = truncateMiddle(lines.join("\n"), "/x/o.txt");
    expect(r.truncated).toBe(true);
    expect(byteLength(r.text)).toBeLessThanOrEqual(MAX_BYTES);
    expect(r.text.startsWith("1:")).toBe(true);
    expect(r.text.endsWith(`400:${"x".repeat(500)}`)).toBe(true);
    expect(r.text).toMatch(/\[\d+ lines truncated; full output: \/x\/o\.txt\]/);
  });

  test("a single enormous line is cut by bytes without breaking characters", () => {
    const r = truncateMiddle("é".repeat(100_000), "/x/o.txt");
    expect(r.truncated).toBe(true);
    expect(byteLength(r.text)).toBeLessThanOrEqual(MAX_BYTES);
    expect(r.text).not.toContain("�");
    expect(r.text).toContain("lines truncated");
  });

  test("custom limits", () => {
    const r = truncateMiddle("1\n2\n3\n4\n5\n6\n7\n8", "/p", { maxLines: 5 });
    expect(r.text.split("\n").length).toBeLessThanOrEqual(5);
    expect(r.text.startsWith("1\n")).toBe(true);
    expect(r.text.endsWith("\n8")).toBe(true);
  });
});
