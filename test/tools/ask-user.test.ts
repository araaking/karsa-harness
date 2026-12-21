import { describe, expect, test } from "bun:test";
import { createAskUserTool } from "../../src/tools";
import { evaluate, PLAN_MODE_DENY_REASON } from "../../src/permissions/policy";

describe("P1-10 ask_user tool", () => {
  test("returns selected option label/id, free text, cancel error, and unattended error", async () => {
    const optTool = createAskUserTool(async () => ({ kind: "option", id: "b" }));
    expect(optTool.readOnly).toBe(true);
    const r1 = await optTool.execute("1", {
      question: "Pick one",
      options: [
        { id: "a", label: "Alpha" },
        { id: "b", label: "Beta" },
      ],
    });
    expect(r1.isError).toBeUndefined();
    expect(r1.content[0]).toEqual({ type: "text", text: "User selected: Beta (id: b)" });

    const textTool = createAskUserTool(async () => ({ kind: "text", text: "custom" }));
    const r2 = await textTool.execute("2", { question: "Why?" });
    expect(r2.content[0]).toEqual({ type: "text", text: "User answered: custom" });

    const cancelTool = createAskUserTool(async () => ({ kind: "cancelled" }));
    const r3 = await cancelTool.execute("3", { question: "Sure?" });
    expect(r3.isError).toBe(true);
    expect(r3.content[0]?.type === "text" && r3.content[0].text).toContain("cancelled");

    const unattended = createAskUserTool(undefined);
    const r4 = await unattended.execute("4", { question: "Pick?" });
    expect(r4.isError).toBe(true);
    expect(r4.content[0]?.type === "text" && r4.content[0].text).toContain("no interactive user");

    // Max 6 options enforced by schema.
    const r5 = await optTool.execute("5", {
      question: "Too many",
      options: Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, label: `Opt ${i}` })),
    });
    expect(r5.isError).toBe(true);
  });
});

describe("P1-10 plan mode gate", () => {
  const baseCtx = {
    cwd: "/work",
    platform: "linux" as const,
    rules: [],
    allow: [],
    allowAll: true, // even --allow-all must NOT beat plan mode
    saved: [],
    irreversibleTools: new Set<string>(),
    defaultAllowTools: new Set<string>(["todo", "ask_user"]),
    knownTools: new Set<string>(["read", "write", "edit", "bash", "grep", "skill_manage", "todo", "ask_user"]),
    readOnlyTools: new Set<string>(["read", "grep", "ask_user"]),
    planMode: true,
  };

  test("denies mutating calls even with --allow-all, allows read-only calls", () => {
    expect(evaluate({ id: "1", name: "write", args: {}, describe: { action: "write", resource: "/work/a", summary: "w" } }, baseCtx))
      .toEqual({ kind: "deny", reason: PLAN_MODE_DENY_REASON });
    expect(evaluate({ id: "2", name: "edit", args: {}, describe: { action: "edit", resource: "/work/a", summary: "e" } }, baseCtx))
      .toEqual({ kind: "deny", reason: PLAN_MODE_DENY_REASON });
    expect(evaluate({ id: "3", name: "bash", args: {}, describe: { action: "bash", resource: "rm x", summary: "rm" } }, baseCtx))
      .toEqual({ kind: "deny", reason: PLAN_MODE_DENY_REASON });
    expect(evaluate({ id: "4", name: "skill_manage", args: { action: "create" }, describe: { action: "skill_manage", resource: "", summary: "s" } }, baseCtx))
      .toEqual({ kind: "deny", reason: PLAN_MODE_DENY_REASON });

    expect(evaluate({ id: "5", name: "read", args: {}, describe: { action: "read", resource: "/work/a", summary: "r" } }, baseCtx).kind).toBe("allow");
    expect(evaluate({ id: "6", name: "grep", args: {}, describe: { action: "grep", resource: "foo", summary: "g" } }, baseCtx).kind).toBe("allow");
    expect(evaluate({ id: "7", name: "bash", args: {}, describe: { action: "bash", resource: "ls", summary: "ls" } }, baseCtx).kind).toBe("allow");
    expect(evaluate({ id: "8", name: "todo", args: {}, describe: { action: "todo", resource: "", summary: "t" } }, baseCtx).kind).toBe("allow");
    expect(evaluate({ id: "9", name: "ask_user", args: {}, describe: { action: "ask_user", resource: "", summary: "a" } }, baseCtx).kind).toBe("allow");
  });
});
