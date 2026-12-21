import { describe, expect, test } from "bun:test";
import { createMemoryRuleStore, type Rule } from "../../src/permissions";
import {
  answering, bash, CWD, fileCall, KNOWN, kindsOf, makeGate, plain, select, signal, verdictOf, type GateSetup,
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

  test("compound command: no saved rule, but the session grant is offered", async () => {
    const { asked } = await verdictOf({}, bash("git status; rm x"));
    expect(kindsOf(asked)).toEqual(["allow_once", "allow_always", "reject_once"]); // allow_always = the session grant
  });

  test("simple command: request offers all three options", async () => {
    const { asked } = await verdictOf({}, bash("git push"));
    expect(kindsOf(asked)).toEqual(["allow_once", "allow_always", "allow_always", "reject_once"]); // saved rule + session grant
    expect(asked?.tool).toBe("bash");
    expect(asked?.toolCallId).toBe("c1");
    expect(asked?.summary).toBe("run git push");
  });

  test("bash without a safe prefix (env assignment) gets no saved rule, only the session grant", async () => {
    const { asked } = await verdictOf({}, bash("FOO=1 git status"));
    expect(kindsOf(asked)).toEqual(["allow_once", "allow_always", "reject_once"]); // allow_always = the session grant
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

  test("read outside cwd offers no saved rule, only the session grant", async () => {
    const { asked } = await verdictOf({}, fileCall("read", "/etc/passwd"));
    expect(kindsOf(asked)).toEqual(["allow_once", "allow_always", "reject_once"]); // allow_always = the session grant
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
    expect(kindsOf(asked)).toEqual(["allow_once", "reject_once"]); // never a session grant either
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
    expect(await names(bash("git status --short; x"))).toEqual(["Allow once", "Allow all bash commands for this session", "Reject"]);
    expect(await names(bash("git push origin"))).toEqual([
      "Allow once",
      "Always allow `git push` commands in this project",
      "Allow all bash commands for this session",
      "Reject",
    ]);
    expect(await names(fileCall("write", `${CWD}/a`))).toEqual([
      "Allow once",
      "Always allow write inside this project",
      "Allow write for this session",
      "Reject",
    ]);
    expect(await names(plain("mystery"))).toEqual([
      "Allow once",
      "Always allow the tool `mystery` in this project",
      "Allow mystery for this session",
      "Reject",
    ]);
  });
});

describe("session grants", () => {
  const SESSION = "allow_session";

  /** An interactive gate whose every answer is "allow for this session". */
  function granted(s: GateSetup = {}) {
    const { ask, requests } = answering(select(SESSION));
    const made = makeGate({ ...s, mode: "interactive", ask });
    return { ...made, requests };
  }

  test("the option is allow_always-kinded, named by scope, and offered even for compound bash", async () => {
    const { asked } = await verdictOf({}, bash("git status; rm x"));
    const opt = asked?.options.find((o) => o.id === SESSION);
    expect(opt).toEqual({ id: SESSION, name: "Allow all bash commands for this session", kind: "allow_always" });
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", SESSION, "reject_once"]);
    const w = await verdictOf({}, fileCall("write", `${CWD}/a.ts`));
    expect(w.asked?.options.map((o) => o.id)).toEqual(["allow_once", "allow_always", SESSION, "reject_once"]);
  });

  test("choosing it allows this call and later calls of the same tool without asking; nothing is saved", async () => {
    const { gate, store, requests } = granted();
    expect(await gate(bash("git push"), signal)).toEqual({ decision: "allow", source: "user" });
    expect(requests).toHaveLength(1);
    expect(await gate(bash("npm test && rm -rf ./build; echo x | tee y > z"), signal)).toEqual({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    expect(store.list()).toEqual([]);
  });

  test("it is per tool: a bash grant does not cover write", async () => {
    const { gate, requests } = granted();
    await gate(bash("git push"), signal);
    const r = await gate(fileCall("write", `${CWD}/a.ts`, "c2"), signal);
    expect(requests).toHaveLength(2); // write asked again
    expect(requests[1]?.tool).toBe("write");
    expect(r.decision).toBe("allow");
  });

  test("it does not leak to a new gate (a new session)", async () => {
    const first = granted();
    await first.gate(bash("git push"), signal);
    const { ask, requests } = answering(select("reject_once"));
    const second = makeGate({ mode: "interactive", ask });
    await second.gate(bash("git push"), signal);
    expect(requests).toHaveLength(1);
  });

  test("hard deny still wins over a session grant", async () => {
    const { gate } = granted();
    await gate(bash("git push"), signal);
    const r = await gate(bash("rm -rf ~"), signal);
    expect(r).toMatchObject({ decision: "deny", source: "rule" });
  });

  test("config deny rules still win over a session grant", async () => {
    const rules: Rule[] = [{ action: "bash", resource: "git push*", effect: "deny" }];
    const { gate, requests } = granted({ rules });
    await gate(bash("npm test"), signal);
    const r = await gate(bash("git push origin"), signal);
    expect(r).toMatchObject({ decision: "deny", source: "rule" });
    expect(requests).toHaveLength(1);
  });

  test("a config ask rule is not overridden, and the option is not offered for it", async () => {
    const rules: Rule[] = [{ action: "write", resource: "*", effect: "ask" }];
    const { asked } = await verdictOf({ rules }, fileCall("write", `${CWD}/a.ts`));
    expect(asked?.options.map((o) => o.id)).not.toContain(SESSION);
  });

  test("it comes after config allow and saved rules (those are not asked either) and before built-in allows", async () => {
    // Config allow / saved rules answer first: no question at all, with or without a grant.
    const store = createMemoryRuleStore([{ kind: "bash_prefix", prefix: "git push" }]);
    const { gate, requests } = granted({ store, allow: ["npm test"] });
    expect((await gate(bash("git push"), signal)).source).toBe("rule");
    expect((await gate(bash("npm test"), signal)).source).toBe("rule");
    expect(requests).toHaveLength(0);
    // Reported step: a grant sits between "saved" and "builtin".
    const { evaluate } = await import("../../src/permissions/policy");
    const ctx = {
      cwd: CWD, platform: "linux" as const, rules: [], allow: [], allowAll: false, saved: [],
      irreversibleTools: new Set(["forget"]), defaultAllowTools: new Set(["note"]), knownTools: KNOWN,
      sessionGrants: new Set(["bash", "note"]),
    };
    expect(evaluate(bash("make"), ctx)).toEqual({ kind: "allow", step: "session" });
    expect(evaluate(bash("git status"), ctx)).toEqual({ kind: "allow", step: "session" }); // would be builtin without the grant
    expect(evaluate(bash("git status"), { ...ctx, sessionGrants: new Set() })).toEqual({ kind: "allow", step: "builtin" });
    const saved = [{ kind: "bash_prefix" as const, prefix: "make" }];
    expect(evaluate(bash("make"), { ...ctx, saved })).toEqual({ kind: "allow", step: "saved" });
  });

  test("irreversible tools never get the option, and a forged allow_session is not a grant", async () => {
    const { asked } = await verdictOf({}, plain("forget"));
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
    const { ask, requests } = answering(select(SESSION));
    const { gate } = makeGate({ mode: "interactive", ask });
    expect(await gate(plain("forget"), signal)).toMatchObject({ decision: "deny", reason: "the request was cancelled" });
    await gate(plain("forget", "c2"), signal);
    expect(requests).toHaveLength(2); // still asked
  });

  test("secret files still ask under a grant (bash, write, edit, read)", async () => {
    const { gate, requests } = granted();
    await gate(bash("git push"), signal);
    await gate(fileCall("write", `${CWD}/ok.ts`, "c2"), signal);
    const before = requests.length;
    expect(before).toBe(2);
    const calls = [
      bash("cat .env"), bash("npm test && cat ./config/.env.production"), bash("echo x > ~/.ssh/id_rsa"),
      fileCall("write", `${CWD}/.env`), fileCall("edit", `${CWD}/key.pem`), fileCall("read", "/home/u/.npmrc"),
    ];
    for (const c of calls) await gate(c, signal);
    // Every one of them was asked — except the redirect onto ~/.ssh/id_rsa, which the shell
    // scan now blocks outright instead of asking.
    expect(requests.length).toBe(before + calls.length - 1);
    for (const q of requests.slice(before)) expect(q.options.map((o) => o.id)).not.toContain(SESSION);
  });
});

describe("skill deletes ask every time", () => {
  const manageCall = (action: string, name = "foo", id = "c1") => ({
    id,
    name: "skill_manage",
    args: { action, name },
    describe: { action: "skill_manage", resource: name, summary: `Skill ${action}: ${name}` },
  });

  test("the request offers only once/reject: no saved rule, no session grant", async () => {
    const { asked } = await verdictOf({}, manageCall("delete"));
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
  });

  test("patching still offers always + session (the contrast case)", async () => {
    const { asked } = await verdictOf({}, manageCall("patch"));
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", "allow_always", "allow_session", "reject_once"]);
  });

  test("--allow-all does not cover a delete, but an explicit tool allow does", async () => {
    expect(await classify({ allowAll: true }, manageCall("delete"))).toBe("ask");
    expect(await classify({ allow: ["skill_manage"] }, manageCall("delete"))).toBe("allow");
  });

  test("a saved whole-tool rule from earlier does not cover a delete", async () => {
    const store = createMemoryRuleStore([{ kind: "tool", tool: "skill_manage" }]);
    expect(await classify({ store }, manageCall("patch"))).toBe("allow");
    expect(await classify({ store }, manageCall("delete"))).toBe("ask");
  });

  // import_url writes remote instructions into a persistent skill: confirmed one call at a time, like a delete.
  test("import_url offers only once/reject, and --allow-all does not cover it (an explicit tool allow does)", async () => {
    const { asked } = await verdictOf({}, manageCall("import_url", "https://example.com/SKILL.md"));
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
    expect(await classify({ allowAll: true }, manageCall("import_url", "https://example.com/SKILL.md"))).toBe("ask");
    expect(await classify({ allow: ["skill_manage"] }, manageCall("import_url", "https://example.com/SKILL.md"))).toBe("allow");
  });

  test("neither a saved whole-tool rule nor a session grant from a patch covers import_url", async () => {
    const store = createMemoryRuleStore([{ kind: "tool", tool: "skill_manage" }]);
    expect(await classify({ store }, manageCall("import_url", "https://example.com/SKILL.md"))).toBe("ask");

    const { ask, requests } = answering(select("allow_session"));
    const { gate } = makeGate({ mode: "interactive", ask });
    await gate(manageCall("patch", "foo", "p1"), signal);
    await gate(manageCall("patch", "bar", "p2"), signal);
    expect(requests).toHaveLength(1);
    await gate(manageCall("import_url", "https://example.com/SKILL.md", "i1"), signal);
    expect(requests).toHaveLength(2);
  });

  test("symlinked folder escape and config rule matching search tools are caught by resolved target", async () => {
    const { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-gate-sym-")));
    try {
      const work = join(root, "work");
      const outside = join(root, "outside");
      mkdirSync(work);
      mkdirSync(outside);
      writeFileSync(join(outside, ".env"), "SECRET=1\n");
      symlinkSync(outside, join(work, "link"), "junction");

      // Even with a session grant for `read`, a symlinked target resolving to a secret path still asks.
      const { ask, requests } = answering(select("allow_session"));
      const { gate } = makeGate({ mode: "interactive", cwd: work, ask, platform: process.platform });
      await gate(fileCall("read", join(outside, "normal.txt")), signal);
      expect(requests).toHaveLength(1);
      await gate(fileCall("read", join(work, "link", ".env")), signal);
      expect(requests).toHaveLength(2);

      // Outside-cwd read via symlink inside cwd is not silently allowed in default mode.
      const escaped = await classify({ cwd: work, platform: process.platform }, fileCall("read", join(work, "link", "note.txt")));
      expect(escaped).toBe("ask");

      // Config rule matching toolName fallback ("grep" + resource) applies to grep.
      const ruleHit = await classify(
        {
          cwd: work,
          platform: process.platform,
          rules: [{ action: "grep", resource: `${join(work, "src")}*`, effect: "deny" }],
        },
        { id: "g1", name: "grep", args: { path: join(work, "src") }, describe: { action: "read", resource: join(work, "src"), summary: "grep" } },
      );
      expect(ruleHit).toBe("deny");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("protected targets: .git and Karsa's data folder (BUG-25)", () => {
  const gitConfig = `${CWD}/.git/config`;
  const hook = `${CWD}/.git/hooks/pre-commit`;
  const protectedFiles = [gitConfig, hook, `${CWD}/sub/.git/config`, "/work/proj/.git/info/exclude", `${CWD}/.karsa/permissions.json`];

  /** An interactive gate answering `answer` to every prompt. */
  function answered(answer: string, s: GateSetup = {}) {
    const { ask, requests } = answering(select(answer));
    return { ...makeGate({ ...s, mode: "interactive", ask }), requests };
  }

  test.each(protectedFiles)("a write session grant does not cover %s, but does cover ordinary files", async (file) => {
    const { gate, requests } = answered("allow_session");
    await gate(fileCall("write", `${CWD}/notes.txt`, "c0"), signal); // the user grants write for the session
    expect(requests).toHaveLength(1);
    expect(await gate(fileCall("write", `${CWD}/other.txt`, "c1"), signal)).toEqual({ decision: "allow", source: "rule" });
    expect(requests).toHaveLength(1);
    await gate(fileCall("write", file, "c2"), signal);
    expect(requests).toHaveLength(2); // asked
    await gate(fileCall("edit", file, "c3"), signal);
    expect(requests).toHaveLength(3);
  });

  test("the request for a protected write offers neither a session grant nor an \"always in this folder\" rule", async () => {
    const { asked } = await verdictOf({}, fileCall("write", gitConfig));
    expect(asked?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
    const ordinary = await verdictOf({}, fileCall("write", `${CWD}/notes.txt`));
    expect(ordinary.asked?.options.map((o) => o.id)).toEqual(["allow_once", "allow_always", "allow_session", "reject_once"]);
  });

  test("a saved \"always write in this folder\" rule does not cover .git; the same rule covers notes.txt", async () => {
    const store = createMemoryRuleStore([
      { kind: "tool_in_cwd", tool: "write", cwd: CWD },
      { kind: "tool_in_cwd", tool: "edit", cwd: CWD },
    ]);
    expect(await classify({ store }, fileCall("write", `${CWD}/notes.txt`))).toBe("allow");
    expect(await classify({ store }, fileCall("write", gitConfig))).toBe("ask");
    expect(await classify({ store }, fileCall("edit", hook))).toBe("ask");
    expect(await classify({ store }, fileCall("write", `${CWD}/.karsa/x.json`))).toBe("ask");
  });

  test("--allow-all still asks for protected writes; ordinary writes and .env reads behave as before", async () => {
    expect(await classify({ allowAll: true }, fileCall("write", gitConfig))).toBe("ask");
    expect(await classify({ allowAll: true }, fileCall("write", hook))).toBe("ask");
    expect(await classify({ allowAll: true }, fileCall("write", `${CWD}/notes.txt`))).toBe("allow");
    expect(await classify({ allowAll: true }, fileCall("write", "/etc/x"))).toBe("allow");
    expect(await classify({}, bash("cat .env"))).toBe("ask");
  });

  test("an explicit config allow rule still wins", async () => {
    const rules: Rule[] = [{ action: "write", resource: `${CWD}/.git/*`, effect: "allow" }];
    expect(await classify({ rules, allowAll: true }, fileCall("write", gitConfig))).toBe("allow");
    expect(await classify({ rules }, fileCall("write", gitConfig))).toBe("allow");
  });

  test("--allow write (an explicit flag) still wins, like a config rule", async () => {
    expect(await classify({ allow: ["write"] }, fileCall("write", gitConfig))).toBe("allow");
  });

  test("unattended: a protected write is denied even with --allow-all", async () => {
    const { gate } = makeGate({ allowAll: true, mode: "unattended" });
    expect((await gate(fileCall("write", gitConfig), signal)).decision).toBe("deny");
    expect((await gate(fileCall("write", `${CWD}/notes.txt`), signal)).decision).toBe("allow");
  });

  test("`..` and mixed spellings do not hide .git", async () => {
    expect(await classify({ allowAll: true }, fileCall("write", `${CWD}/src/../.git/config`))).toBe("ask");
    expect(await classify({ allowAll: true }, fileCall("write", ".git/config"))).toBe("ask");
    expect(await classify({ allowAll: true }, fileCall("write", `${CWD}/.GIT/config`))).toBe("ask");
  });

  test("a symlink into .git does not hide it", async () => {
    const { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "karsa-prot-")));
    try {
      const work = join(root, "work");
      mkdirSync(join(work, ".git"), { recursive: true });
      symlinkSync(join(work, ".git"), join(work, "innocent"), "junction");
      const verdict = await classify({ cwd: work, platform: process.platform, allowAll: true }, fileCall("write", join(work, "innocent", "config")));
      expect(verdict).toBe("ask");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("policy level: repoConfigTouched switches the built-in git allow and saved git prefixes off, nothing else", async () => {
    const { evaluate, sessionGrantApplies } = await import("../../src/permissions/policy");
    const ctx = {
      cwd: CWD, platform: "linux" as const, rules: [], allow: [], allowAll: false, saved: [],
      irreversibleTools: new Set(["forget"]), defaultAllowTools: new Set(["note"]), knownTools: KNOWN,
    };
    expect(evaluate(bash("git status"), ctx)).toEqual({ kind: "allow", step: "builtin" });
    expect(evaluate(bash("git status"), { ...ctx, repoConfigTouched: true })).toEqual({ kind: "ask" });
    expect(evaluate(bash("ls"), { ...ctx, repoConfigTouched: true })).toEqual({ kind: "allow", step: "builtin" });
    const saved = [{ kind: "bash_prefix" as const, prefix: "git status" }];
    expect(evaluate(bash("git status"), { ...ctx, saved })).toEqual({ kind: "allow", step: "saved" });
    expect(evaluate(bash("git status"), { ...ctx, saved, repoConfigTouched: true })).toEqual({ kind: "ask" });
    // the grant check on its own
    const grantCtx = { irreversibleTools: new Set<string>(), cwd: CWD, platform: "linux" as const };
    expect(sessionGrantApplies(fileCall("write", gitConfig), grantCtx)).toBe(false);
    expect(sessionGrantApplies(fileCall("edit", `${CWD}/a.ts`), grantCtx)).toBe(true);
    expect(sessionGrantApplies(fileCall("write", gitConfig), { irreversibleTools: new Set<string>() })).toBe(false);
  });

  describe("once the session let something write into .git, the git allows are off", () => {
    const GIT_COMMANDS = ["git status", "git diff", "git log --oneline", "git show HEAD"];

    test.each(GIT_COMMANDS)("%s is allowed in a fresh session", async (cmd) => {
      expect(await classify({}, bash(cmd))).toBe("allow");
    });

    test.each(GIT_COMMANDS)("%s asks after an approved write to .git/config", async (cmd) => {
      const { gate, requests } = answered("allow_once");
      await gate(fileCall("write", gitConfig, "w1"), signal); // the user said yes, once
      expect(requests).toHaveLength(1);
      await gate(bash(cmd, "b1"), signal);
      expect(requests).toHaveLength(2); // the built-in allow is gone
      expect(requests[1]?.tool).toBe("bash");
    });

    test("a write allowed by an explicit rule disables it too; non-git read-only commands stay allowed", async () => {
      const { gate, requests } = answered("reject_once", { rules: [{ action: "write", resource: "*", effect: "allow" }] });
      expect(await gate(fileCall("write", hook, "w1"), signal)).toEqual({ decision: "allow", source: "rule" });
      expect(requests).toHaveLength(0);
      await gate(bash("git status", "b1"), signal);
      expect(requests).toHaveLength(1);
      expect(await gate(bash("ls -la", "b2"), signal)).toEqual({ decision: "allow", source: "rule" });
      expect(await gate(bash("cat README.md", "b3"), signal)).toEqual({ decision: "allow", source: "rule" });
      expect(requests).toHaveLength(1);
    });

    test("so does an approved `git config` or a command that names .git", async () => {
      for (const touch of ["git config core.fsmonitor ./x.sh", "echo x >> .git/config", "cp hook.sh .git/hooks/pre-commit"]) {
        const { gate, requests } = answered("allow_once");
        await gate(bash(touch, "t1"), signal);
        const before = requests.length;
        await gate(bash("git status", "t2"), signal);
        expect(requests.length).toBe(before + 1);
      }
    });

    test("a saved `git status` prefix no longer applies either, and a rejected write changes nothing", async () => {
      const store = createMemoryRuleStore([{ kind: "bash_prefix", prefix: "git status" }]);
      const rejected = answered("reject_once", { store });
      await rejected.gate(fileCall("write", gitConfig, "w1"), signal); // rejected: nothing was written
      expect(await rejected.gate(bash("git status", "b1"), signal)).toEqual({ decision: "allow", source: "rule" });
      const approved = answered("allow_once", { store });
      await approved.gate(fileCall("write", gitConfig, "w2"), signal);
      await approved.gate(bash("git status", "b2"), signal);
      expect(approved.requests).toHaveLength(2);
    });

    test("it is per session: a new gate starts clean", async () => {
      const first = answered("allow_once");
      await first.gate(fileCall("write", gitConfig, "w1"), signal);
      expect(await classify({}, bash("git status"))).toBe("allow");
    });
  });
});

describe("permission request detail", () => {
  test("the full text goes along with a cut summary", async () => {
    const { ask, requests } = answering(select("reject_once"));
    const { gate } = makeGate({ mode: "interactive", ask });
    const call = bash("echo a\nmake deploy");
    await gate({ ...call, describe: { ...call.describe!, detail: "echo a\nmake deploy" } }, signal);
    await gate(bash("make"), signal);
    expect(requests[0]?.detail).toBe("echo a\nmake deploy");
    expect(requests[1]?.detail).toBeUndefined();
  });
});
