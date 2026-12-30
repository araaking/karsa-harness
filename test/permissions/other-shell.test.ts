import { describe, expect, test } from "bun:test";
import { createMemoryRuleStore, explain, type PolicyContext } from "../../src/permissions";
import { bash, CWD, fileCall, KNOWN } from "./helpers";

const ctx = (shell: string | undefined, over: Partial<PolicyContext> = {}): PolicyContext => ({
  cwd: CWD, platform: "linux", rules: [], allow: [], allowAll: false,
  saved: createMemoryRuleStore([{ kind: "bash_prefix", prefix: "make" }]).list(),
  irreversibleTools: new Set(), defaultAllowTools: new Set(), knownTools: KNOWN,
  ...(shell !== undefined ? { shell } : {}),
  ...over,
});
const kind = (shell: string | undefined, command: string, over?: Partial<PolicyContext>) => explain(bash(command), ctx(shell, over)).verdict.kind;

describe("a configured shell other than bash", () => {
  test("bash and its like keep the built-in list and saved prefixes", () => {
    for (const shell of [undefined, "bash", "/bin/sh", "/usr/bin/dash", "C:\\Program Files\\Git\\bin\\bash.exe"]) {
      expect([shell, kind(shell, "ls src"), kind(shell, "make build")]).toEqual([shell, "allow", "allow"]);
    }
  });

  test("zsh and fish keep them, except where a bare parenthesis could run a command", () => {
    for (const shell of ["zsh", "/usr/bin/fish"]) {
      expect([shell, kind(shell, "ls src"), kind(shell, "make build")]).toEqual([shell, "allow", "allow"]);
      expect([shell, kind(shell, "cat (id)"), kind(shell, "make (id)")]).toEqual([shell, "ask", "ask"]);
    }
  });

  test("any other shell asks, says why, and still obeys explicit choices", () => {
    for (const shell of ["pwsh", "nu", "/opt/xonsh"]) {
      const asked = explain(bash("ls src"), ctx(shell));
      expect(asked).toMatchObject({ step: "default", verdict: { kind: "ask" }, allowWith: '--allow "ls"' });
      expect(asked.verdict.kind === "ask" ? asked.verdict.reason : "").toContain("configured shell");
      expect(kind(shell, "ls src", { allow: ["ls"] })).toBe("allow");
      expect(kind(shell, "ls src", { allowAll: true })).toBe("allow");
      expect(kind(shell, "ls src", { sessionGrants: new Set(["bash"]) })).toBe("allow");
      expect(kind(shell, "rm -rf /")).toBe("deny");
      expect(explain(fileCall("read", `${CWD}/a.ts`), ctx(shell)).verdict.kind).toBe("allow");
    }
  });
});
