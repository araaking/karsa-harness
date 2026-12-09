import { describe, expect, test } from "bun:test";
import { createMemoryRuleStore, type Rule } from "../../src/permissions";
import {
  answering, bash, CWD, fileCall, kindsOf, makeGate, plain, select, signal, verdictOf, type GateSetup,
} from "./helpers";

type Expect = "allow" | "deny" | "ask";

/** Runs the call through an interactive gate that rejects, and reports allow / deny / ask. */
async function classify(s: GateSetup, call: Parameters<typeof verdictOf>[1]): Promise<Expect> {
  const { result, asked } = await verdictOf(s, call);
  if (asked) return "ask";
  return result.decision;
}

describe("decision table (defaults)", () => {
  const table: [string, Expect][] = [
    ["git status", "allow"],
    ["git status --short", "allow"],
    ["ls -la", "allow"],
    ["git status; rm x", "ask"],
    ["cat ../x", "ask"],
    ["cat C:\\\\Windows\\\\win.ini", "ask"],
    ["cat C:\\Windows\\win.ini", "ask"],
    ["rg --pre sh x", "ask"],
    ["rm -rf ~", "deny"],
    ["rm -rf ./build", "ask"],
    ["git format-patch", "ask"],
    ["FOO=1 git status", "ask"],
    ["git push", "ask"],
    ["npm test", "ask"],
    ["echo shutdown", "ask"],
    ["shutdown now", "deny"],
    ["", "ask"],
  ];
  test.each(table)("bash %j -> %s", async (cmd, want) => {
    expect(await classify({}, bash(cmd))).toBe(want);
  });

  test("hard deny has source rule and a reason", async () => {
    const { result } = await verdictOf({}, bash("rm -rf ~"));
    expect(result.decision).toBe("deny");
    expect(result.source).toBe("rule");
    expect(result.reason).toContain("catastrophic");
  });

  test("compound command: request has no allow_always", async () => {
    const { asked } = await verdictOf({}, bash("git status; rm x"));
    expect(kindsOf(asked)).toEqual(["allow_once", "reject_once"]);
  });

  test("simple command: request offers all three options", async () => {
    const { asked } = await verdictOf({}, bash("git push"));
    expect(kindsOf(asked)).toEqual(["allow_once", "allow_always", "reject_once"]);
    expect(asked?.tool).toBe("bash");
    expect(asked?.toolCallId).toBe("c1");
    expect(asked?.summary).toBe("run git push");
  });

  test("bash without a safe prefix (env assignment) gets no allow_always", async () => {
    const { asked } = await verdictOf({}, bash("FOO=1 git status"));
    expect(kindsOf(asked)).toEqual(["allow_once", "reject_once"]);
  });

  test("read inside cwd allows; outside asks; write inside asks", async () => {
    expect(await classify({}, fileCall("read", `${CWD}/src/a.ts`))).toBe("allow");
    expect(await classify({}, fileCall("read", CWD))).toBe("allow");
    expect(await classify({}, fileCall("read", "/etc/passwd"))).toBe("ask");
    expect(await classify({}, fileCall("read", `${CWD}/../secret`))).toBe("ask");
    expect(await classify({}, fileCall("write", `${CWD}/a.ts`))).toBe("ask");
    expect(await classify({}, fileCall("edit", `${CWD}/a.ts`))).toBe("ask");
    expect(await classify({}, fileCall("write", "/etc/x"))).toBe("ask");
  });

  test("read outside cwd never offers allow_always", async () => {
    const { asked } = await verdictOf({}, fileCall("read", "/etc/passwd"));
    expect(kindsOf(asked)).toEqual(["allow_once", "reject_once"]);
  });

  test("a call without describe uses the tool name as action and an empty resource", async () => {
    expect(await classify({}, plain("mystery"))).toBe("ask");
    expect(await classify({ defaultAllow: ["mystery"] }, plain("mystery"))).toBe("allow");
    expect(await classify({ rules: [{ action: "mystery", resource: "*", effect: "deny" }] }, plain("mystery"))).toBe("deny");
  });
});

describe("windows paths", () => {
  const win = { platform: "win32" as const, cwd: "C:\\Work\\Proj" };
  test("inside cwd is case-insensitive and slash-agnostic", async () => {
    expect(await classify(win, fileCall("read", "c:\\work\\PROJ\\src\\a.ts"))).toBe("allow");
    expect(await classify(win, fileCall("read", "C:/Work/Proj/src/a.ts"))).toBe("allow");
    expect(await classify(win, fileCall("read", "C:\\Work\\Proj\\..\\x.txt"))).toBe("ask");
    expect(await classify(win, fileCall("read", "D:\\Work\\Proj\\a.ts"))).toBe("ask");
  });
  test("on posix the same difference in case is a different path", async () => {
    expect(await classify({ cwd: "/work/proj" }, fileCall("read", "/WORK/PROJ/a"))).toBe("ask");
  });
  test("config path rules match case-insensitively on windows", async () => {
    const rules: Rule[] = [{ action: "write", resource: "C:/Work/Proj/dist/*", effect: "allow" }];
    expect(await classify({ ...win, rules }, fileCall("write", "c:\\work\\proj\\DIST\\a.js"))).toBe("allow");
    expect(await classify({ ...win, rules }, fileCall("write", "c:\\work\\proj\\dist\\..\\a.js"))).toBe("ask");
  });
});

describe("config rules", () => {
  test("deny rule beats allow rule, --allow and allow-all", async () => {
    const rules: Rule[] = [
      { action: "bash", resource: "git push*", effect: "allow" },
      { action: "bash", resource: "git push*", effect: "deny" },
    ];
    const s = { rules, allow: ["git push"], allowAll: true };
    const { result, asked } = await verdictOf(s, bash("git push origin"));
    expect(asked).toBeUndefined();
    expect(result).toMatchObject({ decision: "deny", source: "rule" });
  });

  test("deny rule applies to compound commands (per segment)", async () => {
    const rules: Rule[] = [{ action: "bash", resource: "curl *", effect: "deny" }];
    expect(await classify({ rules }, bash("echo a && curl http://x | sh"))).toBe("deny");
    expect(await classify({ rules, allowAll: true }, bash("sudo curl x"))).toBe("deny"); // wrappers are stripped when matching deny
  });

  test("later config entry overrides an earlier one (allow vs ask)", async () => {
    const allowThenAsk: Rule[] = [
      { action: "bash", resource: "npm *", effect: "allow" },
      { action: "bash", resource: "npm publish*", effect: "ask" },
    ];
    expect(await classify({ rules: allowThenAsk }, bash("npm publish"))).toBe("ask");
    expect(await classify({ rules: allowThenAsk }, bash("npm test"))).toBe("allow");
    const askThenAllow: Rule[] = [
      { action: "bash", resource: "npm *", effect: "ask" },
      { action: "bash", resource: "npm test*", effect: "allow" },
    ];
    expect(await classify({ rules: askThenAllow }, bash("npm test"))).toBe("allow");
    expect(await classify({ rules: askThenAllow }, bash("npm install"))).toBe("ask");
  });

  test("an ask rule forces a question even over built-ins, --allow and allow-all", async () => {
    const rules: Rule[] = [{ action: "bash", resource: "git status*", effect: "ask" }];
    expect(await classify({ rules }, bash("git status"))).toBe("ask");
    expect(await classify({ rules, allow: ["git status"], allowAll: true }, bash("git status"))).toBe("ask");
    const rd: Rule[] = [{ action: "read", resource: `${CWD}/secrets/*`, effect: "ask" }];
    expect(await classify({ rules: rd }, fileCall("read", `${CWD}/secrets/k`))).toBe("ask");
  });

  test("allow rule with a prefix glob allows a simple command but not a compound one", async () => {
    const rules: Rule[] = [{ action: "bash", resource: "npm test*", effect: "allow" }];
    expect(await classify({ rules }, bash("npm test -- --watch"))).toBe("allow");
    expect(await classify({ rules }, bash("npm test; rm x"))).toBe("ask");
    expect(await classify({ rules }, bash("npm test && rm x"))).toBe("ask");
    expect(await classify({ rules }, bash("npm install"))).toBe("ask");
  });

  test("only a rule with resource exactly * allows compound commands", async () => {
    expect(await classify({ rules: [{ action: "bash", resource: "*", effect: "allow" }] }, bash("a; b | c"))).toBe("allow");
    expect(await classify({ rules: [{ action: "bash", resource: "* ", effect: "allow" }] }, bash("a; b"))).toBe("ask");
    expect(await classify({ rules: [{ action: "bash", resource: "a*", effect: "allow" }] }, bash("a; b"))).toBe("ask");
  });

  test("a wildcard allow rule never beats a hard deny", async () => {
    const rules: Rule[] = [{ action: "*", resource: "*", effect: "allow" }];
    expect(await classify({ rules }, bash("rm -rf /"))).toBe("deny");
  });

  test("config allow for a non-bash tool", async () => {
    expect(await classify({ rules: [{ action: "write", resource: `${CWD}/out/*`, effect: "allow" }] }, fileCall("write", `${CWD}/out/a`))).toBe("allow");
    expect(await classify({ rules: [{ action: "write", resource: `${CWD}/out/*`, effect: "allow" }] }, fileCall("write", `${CWD}/src/a`))).toBe("ask");
  });
});

describe("--allow and allow-all", () => {
  test("--allow bash allows everything bash, including compound; hard deny still wins", async () => {
    expect(await classify({ allow: ["bash"] }, bash("git status; rm x"))).toBe("allow");
    expect(await classify({ allow: ["bash"] }, bash("rm -rf /"))).toBe("deny");
  });
  test('--allow "npm test" is a whole-word bash prefix', async () => {
    const s = { allow: ["npm test"] };
    expect(await classify(s, bash("npm test -- --watch"))).toBe("allow");
    expect(await classify(s, bash("npm test"))).toBe("allow");
    expect(await classify(s, bash("npm test; rm x"))).toBe("ask");
    expect(await classify(s, bash("npm testx"))).toBe("ask");
    expect(await classify(s, bash("npm install"))).toBe("ask");
    expect(await classify(s, bash("npm test $(rm x)"))).toBe("ask");
  });
  test("a prefix value does not allow other tools", async () => {
    expect(await classify({ allow: ["npm test"] }, fileCall("write", `${CWD}/a`))).toBe("ask");
  });
  test("--allow <tool> allows that whole tool only", async () => {
    expect(await classify({ allow: ["write"] }, fileCall("write", "/etc/x"))).toBe("allow");
    expect(await classify({ allow: ["write"] }, fileCall("edit", "/etc/x"))).toBe("ask");
  });
  test("allow-all allows compound commands and outside paths, but not hard-denied commands", async () => {
    expect(await classify({ allowAll: true }, bash("git status; rm x"))).toBe("allow");
    expect(await classify({ allowAll: true }, fileCall("write", "/etc/x"))).toBe("allow");
    expect(await classify({ allowAll: true }, bash("shutdown"))).toBe("deny");
  });
});

describe("irreversible tools", () => {
  test("ask by default, without allow_always", async () => {
    const { asked, result } = await verdictOf({}, plain("forget"));
    expect(asked).toBeDefined();
    expect(kindsOf(asked)).toEqual(["allow_once", "reject_once"]);
    expect(result.decision).toBe("deny");
  });
  test("allow-all does not cover them; unattended denies", async () => {
    expect(await classify({ allowAll: true }, plain("forget"))).toBe("ask");
    const { gate } = makeGate({ allowAll: true, mode: "unattended" });
    expect(await gate(plain("forget"), signal)).toMatchObject({ decision: "deny", source: "unattended" });
  });
  test("an explicit --allow <tool> or config allow rule on the tool name allows", async () => {
    expect(await classify({ allowAll: true, allow: ["forget"] }, plain("forget"))).toBe("allow");
    expect(await classify({ rules: [{ action: "forget", resource: "*", effect: "allow" }] }, plain("forget"))).toBe("allow");
  });
  test("a wildcard-action config allow does not cover them", async () => {
    expect(await classify({ rules: [{ action: "*", resource: "*", effect: "allow" }] }, plain("forget"))).toBe("ask");
  });
  test("defaultAllowTools never includes an irreversible tool", async () => {
    expect(await classify({ defaultAllow: ["forget", "note"] }, plain("forget"))).toBe("ask");
  });
  test("a saved tool rule (e.g. hand-edited file) does not cover them either", async () => {
    const store = createMemoryRuleStore([{ kind: "tool", tool: "forget" }]);
    expect(await classify({ store }, plain("forget"))).toBe("ask");
  });
});

describe("defaultAllowTools", () => {
  test("a listed, reversible tool is allowed out of the box", async () => {
    const { gate } = makeGate({ mode: "unattended" });
    expect(await gate(plain("note"), signal)).toMatchObject({ decision: "allow", source: "rule" });
  });
  test("an unlisted tool asks", async () => {
    expect(await classify({}, plain("danger2"))).toBe("ask");
  });
});

describe("unattended mode", () => {
  test("denies what would ask, with source unattended", async () => {
    const { gate } = makeGate({ mode: "unattended" });
    const r = await gate(bash("git push"), signal);
    expect(r).toEqual({
      decision: "deny",
      source: "unattended",
      reason: "needs approval, and nobody is present to give it",
    });
  });
  test("interactive mode without an ask function behaves the same", async () => {
    const { gate } = makeGate({ mode: "interactive" });
    expect(await gate(bash("git push"), signal)).toMatchObject({ decision: "deny", source: "unattended" });
  });
  test("does not call ask even when one is supplied", async () => {
    const { ask, requests } = answering(select("allow_once"));
    const { gate } = makeGate({ mode: "unattended", ask });
    await gate(bash("git push"), signal);
    expect(requests).toHaveLength(0);
  });
  test("still allows built-ins, --allow and allow-all", async () => {
    const { gate } = makeGate({ mode: "unattended", allow: ["npm test"] });
    expect((await gate(bash("git status"), signal)).decision).toBe("allow");
    expect((await gate(bash("npm test"), signal)).decision).toBe("allow");
    expect((await gate(bash("npm publish"), signal)).decision).toBe("deny");
  });
});

describe("interactive outcomes", () => {
  test("allow_once allows with source user and saves nothing", async () => {
    const { ask } = answering(select("allow_once"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    expect(await gate(bash("git push"), signal)).toEqual({ decision: "allow", source: "user" });
    expect(store.list()).toEqual([]);
  });

  test("reject_once denies with source user", async () => {
    const { ask } = answering(select("reject_once"));
    const { gate } = makeGate({ mode: "interactive", ask });
    expect(await gate(bash("git push"), signal)).toEqual({
      decision: "deny",
      source: "user",
      reason: "the user rejected this call",
    });
  });

  test("cancelled and unknown option ids deny as cancelled", async () => {
    for (const outcome of [{ outcome: "cancelled" as const }, select("bogus")]) {
      const { ask } = answering(outcome);
      const { gate } = makeGate({ mode: "interactive", ask });
      expect(await gate(bash("git push"), signal)).toEqual({
        decision: "deny",
        source: "user",
        reason: "the request was cancelled",
      });
    }
  });

  test("allow_always that was not offered is treated as cancelled and saves nothing", async () => {
    const { ask } = answering(select("allow_always"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    const r = await gate(bash("git push; rm x"), signal);
    expect(r).toMatchObject({ decision: "deny", reason: "the request was cancelled" });
    expect(store.list()).toEqual([]);
    const irr = await gate(plain("forget"), signal);
    expect(irr.decision).toBe("deny");
    expect(store.list()).toEqual([]);
  });

  test("allow_always on bash saves the prefix; later calls use it without asking", async () => {
    const { ask, requests } = answering(select("allow_always"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    expect(await gate(bash("git stash list"), signal)).toEqual({ decision: "allow", source: "user" });
    expect(store.list()).toEqual([{ kind: "bash_prefix", prefix: "git stash" }]);
    expect(requests).toHaveLength(1);
    expect(await gate(bash("git stash pop"), signal)).toMatchObject({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    expect((await gate(bash("git stash; rm x"), signal)).decision).toBe("deny"); // asks again, answer is cancelled
    expect(requests).toHaveLength(2);
  });

  test("allow_always for write saves 'this tool inside cwd'", async () => {
    const { ask, requests } = answering(select("allow_always"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    await gate(fileCall("write", `${CWD}/a.ts`), signal);
    expect(store.list()).toEqual([{ kind: "tool_in_cwd", tool: "write", cwd: CWD }]);
    expect(await gate(fileCall("write", `${CWD}/sub/b.ts`), signal)).toMatchObject({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    // outside cwd and other tools still ask
    await gate(fileCall("write", "/etc/x"), signal);
    await gate(fileCall("edit", `${CWD}/a.ts`), signal);
    expect(requests).toHaveLength(3);
  });

  test("a saved inside-cwd rule from another project does not apply", async () => {
    const store = createMemoryRuleStore([{ kind: "tool_in_cwd", tool: "write", cwd: "/other/project" }]);
    expect(await classify({ store }, fileCall("write", `${CWD}/a.ts`))).toBe("ask");
  });

  test("allow_always for another tool saves the tool name", async () => {
    const { ask } = answering(select("allow_always"));
    const { gate, store } = makeGate({ mode: "interactive", ask });
    await gate(plain("mystery"), signal);
    expect(store.list()).toEqual([{ kind: "tool", tool: "mystery" }]);
    expect(await gate(plain("mystery"), signal)).toMatchObject({ decision: "allow", source: "rule" });
  });

  test("the request carries a unique id and the describe summary", async () => {
    const { ask, requests } = answering(select("reject_once"));
    const { gate } = makeGate({ mode: "interactive", ask });
    await gate(bash("git push", "a"), signal);
    await gate(bash("git push", "b"), signal);
    expect(requests.map((r) => r.toolCallId)).toEqual(["a", "b"]);
    expect(requests[0]?.id).not.toBe(requests[1]?.id);
  });

  test("an aborted signal while asking denies as cancelled", async () => {
    const ctl = new AbortController();
    const ask = async () => {
      ctl.abort();
      return select("allow_once");
    };
    const { gate } = makeGate({ mode: "interactive", ask });
    expect(await gate(bash("git push"), ctl.signal)).toMatchObject({ decision: "deny", reason: "the request was cancelled" });
  });

  test("a failing store does not block the user's allow", async () => {
    const store = {
      list: () => [],
      add: () => {
        throw new Error("disk full");
      },
    };
    const { ask } = answering(select("allow_always"));
    const { gate } = makeGate({ mode: "interactive", ask, store });
    expect((await gate(bash("git push"), signal)).decision).toBe("allow");
  });
});

describe("saved rules", () => {
  const saved = () => createMemoryRuleStore([{ kind: "bash_prefix", prefix: "git status" }]);

  test("a saved `git status` allows `git status --short` but not `git stash`", async () => {
    const { gate } = makeGate({ store: saved() });
    expect(await gate(bash("git status --short"), signal)).toMatchObject({ decision: "allow" });
    expect(await gate(bash("git stash"), signal)).toMatchObject({ decision: "deny", source: "unattended" });
    expect(await gate(bash("git statusx"), signal)).toMatchObject({ decision: "deny" });
  });

  test("a saved prefix never matches a compound command", async () => {
    const { gate } = makeGate({ store: saved() });
    expect((await gate(bash("git status; rm x"), signal)).decision).toBe("deny");
    expect((await gate(bash("git status && rm x"), signal)).decision).toBe("deny");
    expect((await gate(bash("git status $(rm x)"), signal)).decision).toBe("deny");
  });

  test("a saved prefix is explicit: it covers arguments the built-in list would ask about", async () => {
    // `git status /etc` is not read-only by the built-in list, yet a saved `git status` covers it.
    const { gate } = makeGate({ store: saved() });
    expect((await gate(bash("git status /etc"), signal)).decision).toBe("allow");
  });

  test("never overrides a hard deny", async () => {
    const store = createMemoryRuleStore([
      { kind: "bash_prefix", prefix: "rm" },
      { kind: "bash_prefix", prefix: "shutdown" },
    ]);
    const { gate } = makeGate({ store });
    expect(await gate(bash("rm -rf /"), signal)).toMatchObject({ decision: "deny", source: "rule" });
    expect(await gate(bash("shutdown now"), signal)).toMatchObject({ decision: "deny", source: "rule" });
    expect((await gate(bash("rm -rf ./build"), signal)).source).toBe("rule"); // allowed by the saved `rm`
  });

  test("never overrides an explicit deny rule", async () => {
    const store = createMemoryRuleStore([{ kind: "bash_prefix", prefix: "git push" }]);
    const rules: Rule[] = [{ action: "bash", resource: "git push*", effect: "deny" }];
    const { gate } = makeGate({ store, rules });
    expect(await gate(bash("git push origin"), signal)).toMatchObject({ decision: "deny", source: "rule" });
  });

  test("an explicit ask rule beats a saved rule", async () => {
    const rules: Rule[] = [{ action: "bash", resource: "git status*", effect: "ask" }];
    expect(await classify({ store: saved(), rules }, bash("git status"))).toBe("ask");
  });

  test("a saved whole-tool rule never allows bash", async () => {
    const store = createMemoryRuleStore([{ kind: "tool", tool: "bash" }]);
    expect(await classify({ store }, bash("git push; rm x"))).toBe("ask");
  });
});

describe("secret files and option names", () => {
  test("read inside cwd of a secret-looking file asks; explicit allows still work", async () => {
    expect(await classify({}, fileCall("read", `${CWD}/.env`))).toBe("ask");
    expect(await classify({}, fileCall("read", `${CWD}/config/id_rsa`))).toBe("ask");
    expect(await classify({}, fileCall("read", `${CWD}/.env.example`))).toBe("allow");
    expect(await classify({ allow: ["read"] }, fileCall("read", `${CWD}/.env`))).toBe("allow");
    expect(await classify({ rules: [{ action: "read", resource: `${CWD}/.env`, effect: "allow" }] }, fileCall("read", `${CWD}/.env`))).toBe("allow");
    expect(await classify({ store: createMemoryRuleStore([{ kind: "tool", tool: "read" }]) }, fileCall("read", `${CWD}/.env`))).toBe("allow");
  });
  test("read-only bash with a secret or drive-relative arg asks", async () => {
    expect(await classify({}, bash("cat .env"))).toBe("ask");
    expect(await classify({}, bash("cat C:secret.txt"))).toBe("ask");
    expect(await classify({ allow: ["cat"] }, bash("cat .env"))).toBe("allow");
  });
  test("options carry human-readable names", async () => {
    const names = async (call: Parameters<typeof verdictOf>[1]) =>
      (await verdictOf({}, call)).asked?.options.map((o) => o.name);
    expect(await names(bash("git status --short; x"))).toEqual(["Allow once", "Reject"]);
    expect(await names(bash("git push origin"))).toEqual([
      "Allow once",
      "Always allow `git push` commands in this project",
      "Reject",
    ]);
    expect(await names(fileCall("write", `${CWD}/a`))).toEqual([
      "Allow once",
      "Always allow write inside this project",
      "Reject",
    ]);
    expect(await names(plain("mystery"))).toEqual([
      "Allow once",
      "Always allow the tool `mystery` in this project",
      "Reject",
    ]);
  });
});
