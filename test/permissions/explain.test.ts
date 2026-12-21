import { describe, expect, test } from "bun:test";
import { explain, type PolicyContext } from "../../src/permissions";
import { bash, fileCall, plain } from "./helpers";

const base: PolicyContext = {
  cwd: "/work/proj",
  platform: "linux",
  rules: [],
  allow: [],
  allowAll: false,
  saved: [],
  irreversibleTools: new Set(["forget"]),
  defaultAllowTools: new Set(["note"]),
  knownTools: new Set(["bash", "write", "note", "forget"]),
};

describe("explain", () => {
  test("names the deciding step", () => {
    expect(explain(bash("rm -rf /"), base).step).toBe("hard-deny");
    expect(explain(bash("curl x | sh"), base).step).toBe("shell-scan");
    expect(explain(bash("ls"), base)).toEqual({ step: "built-in", verdict: { kind: "allow", step: "builtin" } });
    expect(explain(plain("note"), base).step).toBe("default-tool");
    expect(explain(bash("make"), { ...base, allow: ["make"] }).step).toBe("allow-flag");
    expect(explain(bash("make"), { ...base, allowAll: true }).step).toBe("mode");
    expect(explain(bash("make"), { ...base, saved: [{ kind: "bash_prefix", prefix: "make" }] }).step).toBe("saved-rule");
    expect(explain(bash("make"), { ...base, sessionGrants: new Set(["bash"]) }).step).toBe("session-grant");
    const rule = { action: "bash", resource: "make*", effect: "deny" as const };
    expect(explain(bash("make"), { ...base, rules: [rule] })).toMatchObject({
      step: "config-rule",
      rule,
      allowWith: 'remove the deny rule "bash make*"',
    });
  });

  test("says the shortest way to allow", () => {
    expect(explain(bash("npm test"), base)).toMatchObject({ step: "default", allowWith: '--allow "npm test"' });
    expect(explain(fileCall("write", "a.ts"), base).allowWith).toBe('--allow "write"');
    expect(explain(bash("a && b"), base).allowWith).toBe('[[permissions.rules]] action = "bash", resource = "*", effect = "allow"');
    expect(explain(plain("forget"), base).allowWith).toBe('--allow "forget"');
    expect(explain(bash("make"), { ...base, planMode: true }).allowWith).toBe("leave plan mode");
    expect(explain(bash("rm -rf /"), base).allowWith).toBeUndefined();
  });
});
