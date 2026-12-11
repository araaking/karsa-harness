import { describe, expect, test } from "bun:test";
import { parseDoctorOutput } from "../../src/memory/ingatan/doctor";
import { MIN_VERSION, compareVersions, isVersionSupported, parseVersion } from "../../src/memory/ingatan/version";

describe("version", () => {
  test("parses", () => {
    expect(parseVersion("ingatan 0.2.0\n")).toBe("0.2.0");
    expect(parseVersion("ingatan 1.10.3")).toBe("1.10.3");
    expect(parseVersion("garbage")).toBeUndefined();
  });
  test("compares numerically", () => {
    expect(compareVersions("0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("0.10.0", "0.2.0")).toBeGreaterThan(0);
    expect(compareVersions("0.1.9", "0.2.0")).toBeLessThan(0);
  });
  test("minimum", () => {
    expect(MIN_VERSION).toBe("0.2.0");
    expect(isVersionSupported("0.2.0")).toBe(true);
    expect(isVersionSupported("0.3.1")).toBe(true);
    expect(isVersionSupported("0.1.9")).toBe(false);
  });
});

describe("doctor parsing", () => {
  const out = [
    "[pass] python: Python 3.14.3",
    "[pass] config: business b, agent karsa",
    "       config file: C:\\x\\.ingatan.toml",
    "[FAIL] database b: missing",
    "[skip] embeddings: none (FTS5 only)",
    "",
    "1 check(s) failed.",
  ].join("\r\n");
  test("parses statuses, names and details, ignoring other lines", () => {
    expect(parseDoctorOutput(out)).toEqual([
      { name: "python", status: "pass", detail: "Python 3.14.3" },
      { name: "config", status: "pass", detail: expect.stringContaining("business b, agent karsa") }, // + its continuation line
      { name: "database b", status: "fail", detail: "missing" },
      { name: "embeddings", status: "skip", detail: "none (FTS5 only)" },
    ]);
  });
  test("empty output", () => {
    expect(parseDoctorOutput("")).toEqual([]);
  });
});
