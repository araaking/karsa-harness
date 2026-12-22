import { describe, expect, test } from "bun:test";
import { createFileStateStore, hashContent } from "../../src/core/file-state";

describe("file state store", () => {
  const st = { mtimeMs: 1000, size: 5 };

  test("unread until recorded, then fresh for the same stat", () => {
    const s = createFileStateStore();
    expect(s.check("/tmp/x/a.txt", st)).toBe("unread");
    s.recordRead("/tmp/x/a.txt", st, hashContent("hello"));
    expect(s.check("/tmp/x/a.txt", st)).toBe("fresh");
  });

  test("stat decides without a hash; a changed mtime or size is stale", () => {
    const s = createFileStateStore();
    s.recordRead("/tmp/x/a.txt", st, hashContent("hello"));
    expect(s.check("/tmp/x/a.txt", { mtimeMs: 2000, size: 5 })).toBe("stale");
    expect(s.check("/tmp/x/a.txt", { mtimeMs: 1000, size: 6 })).toBe("stale");
  });

  test("the hash wins when given: touched-but-identical is fresh, changed content is stale", () => {
    const s = createFileStateStore();
    s.recordRead("/tmp/x/a.txt", st, hashContent("hello"));
    expect(s.check("/tmp/x/a.txt", { mtimeMs: 9, size: 5, hash: hashContent("hello") })).toBe("fresh");
    expect(s.check("/tmp/x/a.txt", { mtimeMs: 1000, size: 5, hash: hashContent("hellO") })).toBe("stale");
  });

  test("recordWrite makes the agent's own write fresh; forget returns to unread", () => {
    const s = createFileStateStore();
    s.recordRead("/tmp/x/a.txt", st, hashContent("a"));
    s.recordWrite("/tmp/x/a.txt", { mtimeMs: 5, size: 1 }, hashContent("b"));
    expect(s.check("/tmp/x/a.txt", { mtimeMs: 5, size: 1, hash: hashContent("b") })).toBe("fresh");
    s.forget("/tmp/x/a.txt");
    expect(s.check("/tmp/x/a.txt", st)).toBe("unread");
  });

  test("paths are canonicalised: dot segments map to the same record", () => {
    const s = createFileStateStore();
    s.recordRead("/tmp/x/sub/../a.txt", st, hashContent("h"));
    expect(s.check("/tmp/x/a.txt", st)).toBe("fresh");
  });

  test("hashContent is sha1 hex of the UTF-8 bytes", () => {
    expect(hashContent("abc")).toBe("a9993e364706816aba3e25717850c26c9cd0d89d");
    expect(hashContent(new TextEncoder().encode("abc"))).toBe(hashContent("abc"));
  });

  test("seen lines add up for the same content, start over for new content, and stale wins", () => {
    const s = createFileStateStore();
    const at = (hash: string) => s.check("/tmp/x/p.txt", { ...st, hash });
    s.recordRead("/tmp/x/p.txt", st, "h1", { first: 1, last: 4, total: 10 });
    expect(at("h1")).toBe("partial");
    expect(at("h2")).toBe("stale");
    expect(s.check("/tmp/x/p.txt", st)).toBe("partial");
    s.recordRead("/tmp/x/p.txt", st, "h1", { first: 5, last: 10, total: 10 });
    expect(at("h1")).toBe("fresh");
    s.recordRead("/tmp/x/p.txt", st, "h2", { first: 5, last: 10, total: 10 });
    expect(at("h2")).toBe("partial");
    // A write without `seen` means the caller supplied the whole text.
    s.recordWrite("/tmp/x/p.txt", st, "h3");
    expect(at("h3")).toBe("fresh");
    s.recordWrite("/tmp/x/p.txt", st, "h4", { first: 1, last: 0, total: 10 });
    expect(at("h4")).toBe("partial");
  });
});
