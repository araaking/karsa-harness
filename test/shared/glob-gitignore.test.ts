// The shared wildcard matcher (permission rules) and `.gitignore` line reader (F2-19 b).

import { describe, expect, test } from "bun:test";
import { gitignorePatterns } from "../../src/shared/gitignore";
import { compileWildcard } from "../../src/shared/glob";

/** What the permission rules used before: a `RegExp` with `*` as `.*`. */
const old = (pattern: string, ignoreCase: boolean) =>
  new RegExp(`^${pattern.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, ignoreCase ? "is" : "s");

describe("compileWildcard", () => {
  test("matches exactly what the regular expression it replaces matched", () => {
    const patterns = ["*", "", "git status*", "*secret*", "a*b*c", "**/x", "npm run ?", "[ab]", "{a,b}", "C:\\Users\\*", "Ünïcode*", "K*"];
    const texts = ["", "git status --short", "git  status", "my secret\nfile", "abc", "axxbyyc", "acb", "d/x", "/x", "npm run ?", "npm run a", "[ab]", "a", "{a,b}", "c:\\users\\me", "ünïCODE!", "\u212Aelvin", "kelvin"];
    for (const ignoreCase of [false, true]) {
      for (const pattern of patterns) {
        const match = compileWildcard(pattern, ignoreCase);
        for (const text of texts) {
          expect([pattern, text, ignoreCase, match(text)]).toEqual([pattern, text, ignoreCase, old(pattern, ignoreCase).test(text)]);
        }
      }
    }
  });

  test("a long command with many stars does not blow up", () => {
    const text = `${"a".repeat(100_000)}!`;
    expect(compileWildcard("*a*a*a*a*b")(text)).toBe(false);
  });
});

describe("gitignorePatterns", () => {
  test("comments, blanks and negations are left out; anchoring and folder slashes are reported", () => {
    expect(gitignorePatterns("# c\n\n!keep\n  dist/  \r\n/build\na/b\n//\n")).toEqual([
      { line: "dist/", pattern: "dist", anchored: false, dirOnly: true },
      { line: "/build", pattern: "build", anchored: true, dirOnly: false },
      { line: "a/b", pattern: "a/b", anchored: false, dirOnly: false },
    ]);
  });
});
