import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PermissionMode } from "../../src/config";
import type { AskPermission, ToolCallInfo } from "../../src/core";
import { createGate, createMemoryRuleStore, type Rule, type RuleStore } from "../../src/permissions";
import { createApplyPatchTool } from "../../src/tools/apply-patch";
import { answering, bash, fileCall, select, signal } from "./helpers";

let cwd = "";
beforeEach(() => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "karsa-patch-gate-")));
  mkdirSync(join(cwd, ".git"), { recursive: true });
  writeFileSync(join(cwd, "a.txt"), "a\n");
  writeFileSync(join(cwd, "b.txt"), "b\n");
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

type Spec = { path: string; op?: "update" | "create" | "delete"; content?: string; edits?: { oldText: string; newText: string }[] };
const edit = (path: string, oldText = "a", newText = "z"): Spec => ({ path, edits: [{ oldText, newText }] });
const create = (path: string): Spec => ({ path, content: "new\n" });
const remove = (path: string): Spec => ({ path, op: "delete" });

function patch(...files: Spec[]): ToolCallInfo {
  const tool = createApplyPatchTool({ cwd });
  const args = { files };
  return {
    id: "p1",
    name: "apply_patch",
    args,
    describe: tool.describe!(args),
    resources: tool.resources!(args),
    preview: () => tool.preview!(args),
  };
}

function gate(o: { ask?: AskPermission; mode?: PermissionMode; rules?: Rule[]; store?: RuleStore; diffPreview?: boolean } = {}) {
  return createGate({
    cwd,
    mode: o.ask ? "interactive" : "unattended",
    ...(o.ask ? { ask: o.ask } : {}),
    rules: o.rules ?? [],
    allow: [],
    allowAll: false,
    store: o.store ?? createMemoryRuleStore(),
    irreversibleTools: new Set(),
    defaultAllowTools: new Set(),
    knownTools: new Set(["apply_patch", "bash", "write"]),
    folderTrusted: true,
    // The targets are real paths of this machine.
    platform: process.platform,
    ...(o.mode ? { getPermissionMode: () => o.mode! } : {}),
    ...(o.diffPreview !== undefined ? { diffPreview: o.diffPreview } : {}),
  });
}

describe("every target of a patch is judged (F2-13)", () => {
  const guarded: [string, string][] = [
    ["a protected file", ".git/config"],
    ["agent config", "AGENTS.md"],
    ["a secret file", ".env"],
    ["a file outside the project", "../outside.txt"],
  ];
  test.each(guarded)("%s as the second target is not approved by auto-edit", async (_what, path) => {
    const d = await gate({ mode: "auto-edit" })(patch(create("ok.txt"), create(path)), signal);
    expect(d.decision).toBe("deny");
    expect(d.source).toBe("unattended");
  });

  test("auto-edit approves a patch whose targets are all ordinary files of the project", async () => {
    expect((await gate({ mode: "auto-edit" })(patch(edit("a.txt"), create("c.txt")), signal)).decision).toBe("allow");
  });

  test("auto-edit does not approve a delete on its own", async () => {
    const g = gate({ mode: "auto-edit" });
    expect((await g(patch(remove("a.txt")), signal)).decision).toBe("deny");
    expect((await g(patch(create("c.txt"), remove("b.txt")), signal)).decision).toBe("deny");
  });

  test("a deny rule on one target denies the whole patch", async () => {
    const rules: Rule[] = [{ action: "edit", resource: join(cwd, "b.txt"), effect: "deny" }];
    const d = await gate({ mode: "auto-edit", rules })(patch(edit("a.txt"), edit("b.txt", "b")), signal);
    expect(d).toMatchObject({ decision: "deny", source: "rule" });
  });

  test("an allow rule for edits does not cover a delete; one that names apply_patch does", async () => {
    const edits: Rule[] = [{ action: "edit", resource: "*", effect: "allow" }];
    expect((await gate({ rules: edits })(patch(remove("a.txt")), signal)).decision).toBe("deny");
    const named: Rule[] = [{ action: "apply_patch", resource: "*", effect: "allow" }];
    expect((await gate({ rules: named })(patch(remove("a.txt")), signal)).decision).toBe("allow");
  });

  test("a protected second target makes the session ask for later git commands (F0-02)", async () => {
    const { ask, requests } = answering(select("allow_once"));
    const g = gate({ ask });
    await g(patch(create("x.txt"), create(".git/config")), signal);
    await g(bash("git status", "g1"), signal);
    expect(requests.map((r) => r.tool)).toEqual(["apply_patch", "bash"]);
  });

  test("the question lists every target, with the diff preview off too, and marks guarded ones", async () => {
    for (const diffPreview of [true, false]) {
      const { ask, requests } = answering(select("reject_once"));
      await gate({ ask, diffPreview })(patch(edit("a.txt"), create("AGENTS.md"), remove("b.txt")), signal);
      const shown = requests[0]!;
      for (const line of [`update ${join(cwd, "a.txt")}`, `create ${join(cwd, "AGENTS.md")}`, `delete ${join(cwd, "b.txt")}`]) {
        expect(shown.detail).toContain(line);
      }
      expect(shown.summary).toContain("asked every time");
      expect(shown.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
      expect(shown.detail!.includes("+new")).toBe(diffPreview);
    }
  });

  test("'always allow' covers later ordinary patches, not deletes or secret files", async () => {
    const store = createMemoryRuleStore();
    const { ask } = answering(select("allow_always"));
    await gate({ ask, store })(patch(edit("a.txt")), signal);
    const later = gate({ store });
    expect((await later(patch(edit("b.txt", "b"), create("c.txt")), signal)).decision).toBe("allow");
    expect((await later(patch(create("c.txt"), remove("b.txt")), signal)).decision).toBe("deny");
    expect((await later(patch(create("c.txt"), create(".env")), signal)).decision).toBe("deny");
    expect((await later(patch(create("c.txt"), create(".git/config")), signal)).decision).toBe("deny");
  });

  test("a patch with a delete, a secret or a guarded file offers no lasting answer", async () => {
    for (const files of [[edit("a.txt"), remove("b.txt")], [edit("a.txt"), create(".git/config")]]) {
      const { ask, requests } = answering(select("reject_once"));
      await gate({ ask })(patch(...files), signal);
      expect(requests[0]!.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
    }
  });

  test("a session grant for apply_patch does not cover a later delete", async () => {
    let n = 0;
    const { ask, requests } = answering(() => (n++ === 0 ? select("allow_session") : select("reject_once")));
    const g = gate({ ask });
    await g(patch(edit("a.txt")), signal);
    expect((await g(patch(edit("b.txt", "b")), signal)).decision).toBe("allow");
    expect((await g(patch(remove("b.txt")), signal)).decision).toBe("deny");
    expect(requests).toHaveLength(2);
  });

  test("a config ask rule on a first target is not overridden by a later plain ask", async () => {
    const { ask, requests } = answering(select("reject_once"));
    const rules: Rule[] = [{ action: "edit", resource: join(cwd, "a.txt"), effect: "ask" }];
    await gate({ ask, rules })(patch(edit("a.txt"), edit("b.txt", "b")), signal);
    expect(requests[0]!.options.map((o) => o.id)).not.toContain("allow_session");
  });

  test("the preview is not asked for when the verdict is allow or deny", async () => {
    let previews = 0;
    const counted = (call: ToolCallInfo): ToolCallInfo => ({ ...call, preview: async () => (previews++, undefined) });
    const { ask } = answering(select("reject_once"));
    await gate({ ask, mode: "auto-edit" })(counted(patch(edit("a.txt"))), signal);
    await gate({ ask, rules: [{ action: "edit", resource: "*", effect: "deny" }] })(counted(patch(edit("a.txt"))), signal);
    await gate({ ask })(counted(fileCall("read", join(cwd, "a.txt"))), signal);
    expect(previews).toBe(0);
    await gate({ ask })(counted(patch(edit("a.txt"))), signal);
    expect(previews).toBe(1);
  });
});
