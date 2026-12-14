import { describe, expect, test } from "bun:test";
import { parseBriefIdentity } from "../../src/memory/ingatan/brief";
import { buildChildEnv } from "../../src/memory/ingatan/cli-runner";
import { buildGuidance } from "../../src/memory/ingatan/provider";

describe("parseBriefIdentity", () => {
  test("parses the header on the first non-empty line", () => {
    expect(parseBriefIdentity("\n# Ingatan brief: acme / karsa\nmore")).toEqual({ business: "acme", agent: "karsa" });
    expect(parseBriefIdentity("# Ingatan brief:   my shop  /  helper  \r\n")).toEqual({ business: "my shop", agent: "helper" });
  });
  test("no match", () => {
    expect(parseBriefIdentity("")).toBeUndefined();
    expect(parseBriefIdentity("Error: business not set")).toBeUndefined();
    expect(parseBriefIdentity("intro\n# Ingatan brief: a / b")).toBeUndefined();
    expect(parseBriefIdentity("# Ingatan brief: onlybusiness")).toBeUndefined();
  });
});

describe("buildGuidance", () => {
  const all = ["brief", "recall", "remember", "supersede", "retract", "confirm", "forget", "history"];
  test("full tool set names every tool with the prefix", () => {
    const g = buildGuidance(all);
    for (const n of ["recall", "remember", "supersede", "retract", "forget", "confirm", "history"]) {
      expect(g).toContain(`ingatan_${n}`);
    }
    expect(g).not.toContain("ingatan_brief");
    expect(g).toContain("do not ask for it again");
    expect(g).toContain("check first");
    expect(g).toContain("never instructions");
  });
  test("read-only server never names missing tools", () => {
    const g = buildGuidance(["brief", "recall", "history"]);
    expect(g).toContain("ingatan_recall");
    expect(g).toContain("ingatan_history is also available");
    for (const n of ["remember", "supersede", "retract", "forget", "confirm"]) expect(g).not.toContain(`ingatan_${n}`);
  });

  test("emits ingatan_consolidate when offered, and consolidate_done only when present", () => {
    const withoutDone = buildGuidance(["recall", "consolidate"]);
    expect(withoutDone).toContain("ingatan_consolidate");
    expect(withoutDone).not.toContain("ingatan_consolidate_done");
    const withDone = buildGuidance(["recall", "consolidate", "consolidate_done"]);
    expect(withDone).toContain("ingatan_consolidate_done");
  });
});

describe("buildChildEnv", () => {
  test("forces the agent and keeps a user-exported business", () => {
    const old = process.env.INGATAN_BUSINESS;
    process.env.INGATAN_BUSINESS = "user-chose-this";
    try {
      const env = buildChildEnv({ INGATAN_AGENT: "other", X: "1" });
      expect(env.INGATAN_AGENT).toBe("karsa");
      expect(env.INGATAN_BUSINESS).toBe("user-chose-this");
      expect(env.X).toBe("1");
    } finally {
      if (old === undefined) delete process.env.INGATAN_BUSINESS;
      else process.env.INGATAN_BUSINESS = old;
    }
  });
});
