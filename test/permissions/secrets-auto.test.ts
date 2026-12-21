import { describe, expect, test } from "bun:test";
import { createMemoryRuleStore } from "../../src/permissions";
import { mentionsSecretPath } from "../../src/permissions/bash-analysis";
import { answering, bash, makeGate, select, signal } from "./helpers";

const SECRET_COMMANDS = ["cat .env", "grep -r SECRET prod.env", "cat ~/.ssh/id_rsa", `cat ".e"nv`, "cat ./.e\\nv", "cat .en*", "cat ~/.ssh/id_r?a", "cat ~/.kube/config"];

describe("secret files under auto / --allow-all", () => {
  test.each(SECRET_COMMANDS)("unattended: %s is denied and says how to allow it", async (command) => {
    const { gate } = makeGate({ allowAll: true });
    const result = await gate(bash(command), signal);
    expect(result).toMatchObject({ decision: "deny", source: "unattended" });
    expect(result.decision === "deny" ? result.reason : "").toContain("--allow");
  });

  test("interactive: asks, with no way to make it permanent", async () => {
    const { ask, requests } = answering(select("allow_once"));
    const { gate } = makeGate({ allowAll: true, mode: "interactive", ask });
    expect(await gate(bash("cat .env"), signal)).toEqual({ decision: "allow", source: "user" });
    expect(requests[0]?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
  });

  test("a config rule or --allow still covers it; a saved prefix does not", async () => {
    const allowed = { decision: "allow", source: "rule" } as const;
    expect(await makeGate({ allow: ["cat"] }).gate(bash("cat .env"), signal)).toEqual(allowed);
    const rules = [{ action: "bash", resource: "cat *", effect: "allow" as const }];
    expect(await makeGate({ allowAll: true, rules }).gate(bash("cat .env"), signal)).toEqual(allowed);
    const store = createMemoryRuleStore([{ kind: "bash_prefix", prefix: "cat" }]);
    expect(await makeGate({ store }).gate(bash("cat .env"), signal)).toMatchObject({ decision: "deny" });
  });

  test("a glob that is not aimed at a secret file is left alone", () => {
    for (const c of ["wc -l *", "ls .*", "ls src/**/*.ts", "cat ind*.html", "rm -rf .next*", "grep '[a-z]' x"]) {
      expect([c, mentionsSecretPath(c)]).toEqual([c, false]);
    }
  });

  test("code that reads the environment is not a secret file", () => {
    expect(mentionsSecretPath("grep -rn process.env src")).toBe(false);
    expect(mentionsSecretPath("node -e 'console.log(import.meta.env)'")).toBe(false);
    expect(mentionsSecretPath("cp .env.example sample.env")).toBe(false);
  });
});
