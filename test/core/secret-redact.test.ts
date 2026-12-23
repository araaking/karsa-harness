// F1-11 AC1: the registry of secret values.
import { describe, expect, test } from "bun:test";
import { createSecretRedactor } from "../../src/core";

// Assembled at runtime so secret scanners do not flag a fake key in the source.
const KEY = ["karsa", "test", "key", "0123456789"].join("-");
const redactorOf = (values: Record<string, string>, patterns = false) => {
  const r = createSecretRedactor({ patterns });
  for (const [name, value] of Object.entries(values)) r.register(name, value);
  return r;
};

describe("registered values", () => {
  test("every occurrence is replaced by a placeholder naming the variable", () => {
    expect(redactorOf({ API_KEY: KEY }).redact(`a ${KEY} b ${KEY}`)).toBe("a [REDACTED:API_KEY] b [REDACTED:API_KEY]");
  });

  test("the URL-encoded and the JSON-escaped forms too", () => {
    const value = 'p@ss word/"quoted"\\tail';
    const r = redactorOf({ PASS: value });
    for (const form of [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)]) {
      expect(r.redact(`x=${form};`)).toBe("x=[REDACTED:PASS];");
    }
    expect(r.redact(JSON.stringify({ password: value }))).not.toContain("quoted");
  });

  test("a value shorter than 8 characters is ignored: it would eat ordinary text", () => {
    const r = redactorOf({ SHORT: "abc1234", EMPTY: "", EIGHT: "abcd1234" });
    expect(r.count).toBe(1);
    expect(r.redact("abc1234 abcd1234")).toBe("abc1234 [REDACTED:EIGHT]");
  });

  test("a value that contains another one is replaced whole, whichever was registered first", () => {
    const r = redactorOf({ INNER: "secret-12345", OUTER: "secret-12345-and-more" });
    expect(r.redact("secret-12345-and-more, secret-12345")).toBe("[REDACTED:OUTER], [REDACTED:INNER]");
  });

  test("patterns apply in redact() only, never in redactValuesOnly()", () => {
    const text = `password = hunter2-in-a-file ${KEY}`;
    const r = redactorOf({ API_KEY: KEY }, true);
    expect(r.redactValuesOnly(text)).toBe("password = hunter2-in-a-file [REDACTED:API_KEY]");
    expect(r.redact(text)).not.toContain("hunter2");
    expect(redactorOf({ API_KEY: KEY }).redact(text)).toContain("hunter2");
  });

  test("a new placeholder is told apart from one that was already there", () => {
    const r = redactorOf({});
    for (const marker of ["[REDACTED]", "[REDACTED:API_KEY]", "[REDACTED:lower_case.name-1]"]) {
      expect([marker, r.hasNewPlaceholder("x", `x ${marker}`)]).toEqual([marker, true]);
      expect([marker, r.hasNewPlaceholder(marker, marker)]).toEqual([marker, false]);
    }
  });
});

describe("linear time", () => {
  const timed = (run: () => void): number => {
    const t0 = performance.now();
    run();
    return performance.now() - t0;
  };
  const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`S${i}`, `secret-value-${i}-abcdefgh`]));

  test("1 MB of near misses against 50 secrets, with patterns", () => {
    const r = redactorOf(many, true);
    const text = "secret-value- ".repeat(75_000);
    expect(timed(() => r.redact(text))).toBeLessThan(1000);
  });

  test("a long run that keeps almost matching", () => {
    const r = redactorOf({ A: `${"a".repeat(64)}b` });
    const text = "a".repeat(1_000_000);
    expect(timed(() => r.redact(text))).toBeLessThan(1000);
  });

  test("counting placeholders in text full of unfinished ones", () => {
    const r = redactorOf({});
    const text = `${"[REDACTED:".repeat(50_000)}${"[REDACTED:x".repeat(50_000)}${"a".repeat(200_000)}`;
    expect(timed(() => r.hasNewPlaceholder("", text))).toBeLessThan(1000);
  });
});

describe("streamed text: what may not be shown yet", () => {
  test("the longest start of a registered value at the end; nothing for ordinary text", () => {
    const r = redactorOf({ API_KEY: KEY });
    expect(r.heldBack("hello world")).toBe(0);
    expect(r.heldBack(`the key is ${KEY.slice(0, 7)}`)).toBe(7);
    expect(r.heldBack(`${KEY.slice(0, KEY.length - 1)}`)).toBe(KEY.length - 1);
    // A complete value is masked by `redact`, not held.
    expect(r.heldBack(r.redact(`x ${KEY}`))).toBe(0);
  });

  test("with patterns on, a whole unfinished line is held", () => {
    const r = redactorOf({}, true);
    expect(r.heldBack("done\npassword = hun")).toBe("password = hun".length);
    expect(r.heldBack("done\n")).toBe(0);
  });
});
