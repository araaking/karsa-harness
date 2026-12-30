import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryRuleStore } from "../../src/permissions";
import { mentionsSecretPath } from "../../src/permissions/bash-analysis";
import { setPermsWasmDisabledForTest } from "../../src/permissions/perms-wasm";
import { answering, bash, CWD, fileCall, makeGate, select, signal, verdictOf } from "./helpers";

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

  describe.each([["WASM kernel", false], ["TypeScript fallback", true]])("file tools (%s)", (_name, disabled) => {
    beforeEach(() => setPermsWasmDisabledForTest(disabled));
    afterEach(() => setPermsWasmDisabledForTest(false));
    const FILE_TOOLS = ["read", "write", "edit"] as const;
    const SECRETS = [".env", "config/id_rsa", "certs/server.key", ".npmrc"];

    test("auto mode does not cover a secret file: unattended denies it and says how to allow it", async () => {
      const { gate } = makeGate({ allowAll: true });
      for (const tool of FILE_TOOLS) {
        for (const file of SECRETS) {
          const result = await gate(fileCall(tool, `${CWD}/${file}`), signal);
          expect([tool, file, result]).toMatchObject([tool, file, { decision: "deny", source: "unattended" }]);
          expect(result.decision === "deny" ? result.reason : "").toContain(`--allow ${tool}`);
        }
        expect((await gate(fileCall(tool, `${CWD}/src/a.ts`), signal)).decision).toBe("allow");
        expect((await gate(fileCall(tool, `${CWD}/.env.example`), signal)).decision).toBe("allow");
        expect((await gate(fileCall(tool, "/elsewhere/a.txt"), signal)).decision).toBe("allow");
      }
    });

    test("a link to a secret file counts as one", async () => {
      const dir = mkdtempSync(join(tmpdir(), "karsa-secret-"));
      try {
        writeFileSync(join(dir, ".env"), "A=1\n");
        symlinkSync(join(dir, ".env"), join(dir, "notes.txt"));
        writeFileSync(join(dir, "plain.txt"), "x\n");
        const { gate } = makeGate({ allowAll: true, cwd: dir, platform: process.platform });
        expect((await gate(fileCall("read", join(dir, "notes.txt")), signal)).decision).toBe("deny");
        expect((await gate(fileCall("read", join(dir, "plain.txt")), signal)).decision).toBe("allow");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test("interactive: asks, with no way to make it permanent, in auto mode or not", async () => {
      for (const allowAll of [true, false]) {
        for (const tool of FILE_TOOLS) {
          const { asked } = await verdictOf({ allowAll }, fileCall(tool, `${CWD}/.env`));
          expect([allowAll, tool, asked?.options.map((o) => o.id)]).toEqual([allowAll, tool, ["allow_once", "reject_once"]]);
        }
      }
    });

    test("'always in this folder' does not cover a secret file; --allow and a config rule do", async () => {
      const store = createMemoryRuleStore([{ kind: "tool_in_cwd", tool: "write", cwd: CWD }]);
      expect((await verdictOf({ store }, fileCall("write", `${CWD}/.env`))).asked).toBeDefined();
      expect((await verdictOf({ store }, fileCall("write", `${CWD}/a.ts`))).asked).toBeUndefined();
      const rules = [{ action: "write", resource: `${CWD}/.env`, effect: "allow" as const }];
      for (const setup of [{ allow: ["write"] }, { rules }]) {
        expect(await makeGate({ ...setup, allowAll: true, store }).gate(fileCall("write", `${CWD}/.env`), signal)).toMatchObject({
          decision: "allow",
          source: "rule",
        });
      }
    });

    test("one secret file in a patch makes the whole patch ask", async () => {
      const target = (file: string) => ({ action: "edit", resource: `${CWD}/${file}`, summary: `edit ${file}` });
      const patch = (...files: string[]) => ({ id: "c1", name: "apply_patch", args: {}, resources: files.map(target), describe: target(files[0]!) });
      const { gate } = makeGate({ allowAll: true });
      expect((await gate(patch("a.ts", "b.ts"), signal)).decision).toBe("allow");
      const denied = await gate(patch("a.ts", ".env"), signal);
      expect(denied).toMatchObject({ decision: "deny", source: "unattended" });
      expect(denied.decision === "deny" ? denied.reason : "").toContain("secret file");
    });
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
