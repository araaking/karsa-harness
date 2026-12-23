// session/request_permission <-> Karsa's permission question.

import { describe, expect, test } from "bun:test";
import { createPermissionResponder, type AcpPermissionHooks, type AcpPermissionResponse, type AcpToolCall } from "../../src/acp";
import type { PermissionOutcome, PermissionRequest } from "../../src/core";
import { tick } from "./helpers";

const OPTIONS = [
  { optionId: "never", name: "Always reject", kind: "reject_always" },
  { optionId: "allow", name: "Allow once", kind: "allow_once" },
  { optionId: "always", name: "Always allow", kind: "allow_always" },
  { optionId: "reject", name: "Reject", kind: "reject_once" },
];

const params = (toolCall: Record<string, unknown> = { toolCallId: "t" }, options: unknown = OPTIONS) => ({
  sessionId: "s",
  toolCall,
  options,
});

function responder(answer: (req: PermissionRequest) => PermissionOutcome | Promise<PermissionOutcome>, hooks: Partial<AcpPermissionHooks> = {}) {
  const asked: PermissionRequest[] = [];
  const respond = createPermissionResponder({
    ask: async (req) => {
      asked.push(req);
      return answer(req);
    },
    ...hooks,
  });
  const run = (p: unknown, known?: AcpToolCall, signal = new AbortController().signal) => respond(p, signal, () => known);
  return { asked, respond, run };
}

const select = (optionId: string) => (): PermissionOutcome => ({ outcome: "selected", optionId });
const cancelled: AcpPermissionResponse = { outcome: { outcome: "cancelled" } };

describe("acp permission mapping", () => {
  test("options keep their ids and names; reject_always is offered after reject_once", async () => {
    const t = responder(select("never"));
    expect(await t.run(params())).toEqual({ outcome: { outcome: "selected", optionId: "never" } });
    expect(t.asked[0]!.options).toEqual([
      { id: "allow", name: "Allow once", kind: "allow_once" },
      { id: "always", name: "Always allow", kind: "allow_always" },
      { id: "reject", name: "Reject", kind: "reject_once" },
      { id: "never", name: "Always reject", kind: "reject_once" },
    ]);
  });

  test("only one of the offered ids is an answer", async () => {
    for (const answer of [select("nope"), (): PermissionOutcome => ({ outcome: "cancelled" })]) {
      expect(await responder(answer).run(params())).toEqual(cancelled);
    }
    const failing = responder(() => {
      throw new Error("front end gone");
    });
    expect(await failing.run(params())).toEqual(cancelled);
  });

  test("unknown option kinds are not offered, and nothing to offer is cancelled", async () => {
    const t = responder(select("x"));
    expect(await t.run(params({ toolCallId: "t" }, [{ optionId: "x", name: "?", kind: "allow_forever" }]))).toEqual(cancelled);
    expect(await t.run(params({ toolCallId: "t" }, "nope"))).toEqual(cancelled);
    expect(await t.run({})).toEqual(cancelled);
    expect(t.asked).toEqual([]);
  });

  test("the question shows what will run, in full", async () => {
    const t = responder(select("allow"));
    const command = "set -e\nrm -rf build";
    await t.run(params({ toolCallId: "t", title: command, name: "Bash", kind: "execute", rawInput: { command, dangerouslyDisableSandbox: true } }));
    const req = t.asked[0]!;
    expect(req).toMatchObject({ toolCallId: "t", tool: "Bash", summary: "set -e rm -rf build" });
    expect(req.detail).toContain(command);
    expect(req.detail).toContain("dangerouslyDisableSandbox");
    expect(typeof req.id).toBe("string");
  });

  test("a title that says it all has no detail", async () => {
    const t = responder(select("allow"));
    await t.run(params({ toolCallId: "t", title: "ls", rawInput: { command: "ls" } }));
    expect(t.asked[0]).not.toHaveProperty("detail");
  });

  test("what is already known about the call is used: name, input and diffs", async () => {
    const t = responder(select("allow"));
    await t.run(params(), {
      toolCallId: "t",
      name: "Edit",
      kind: "edit",
      title: "Edit /a",
      rawInput: { file_path: "/a", old_string: "old line", new_string: "new line", replace_all: true },
      diffs: [{ path: "/a", oldText: "old line", newText: "new line" }],
    });
    const req = t.asked[0]!;
    expect(req).toMatchObject({ tool: "Edit", summary: "Edit /a" });
    expect(req.detail).toContain("/a");
    expect(req.detail).toContain("- old line");
    expect(req.detail).toContain("+ new line");
    expect(req.detail).toContain("replace_all");
    // shown once, as the diff
    expect(req.detail!.match(/new line/g)).toHaveLength(1);
  });

  test("invisible and control characters are spelled out or removed", async () => {
    const t = responder(select("allow"));
    await t.run(
      params({ toolCallId: "t", title: "cat a‮b\u001b[2K", rawInput: { command: "cat a‮b" } }, [
        { optionId: "allow", name: "Allow\u001b[31m​", kind: "allow_once" },
      ]),
    );
    const req = t.asked[0]!;
    expect(req.summary).toBe("cat a\\u{202E}b");
    expect(req.options[0]!.name).toBe("Allow\\u{200B}");
    expect(JSON.stringify(req)).not.toContain("\\u001b");
  });
});

describe("acp permission: emergency stop and cancellation", () => {
  test("a stop denies with reject_once, never reject_always, without asking", async () => {
    const decisions: unknown[] = [];
    const t = responder(select("allow"), { estop: () => "stopped", onDecision: (d) => decisions.push(d) });
    expect(await t.run(params({ toolCallId: "t", name: "Bash" }))).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(t.asked).toEqual([]);
    expect(decisions).toEqual([{ toolCallId: "t", name: "Bash", decision: "deny", source: "rule", reason: "stopped" }]);
    // with no one-time rejection there is no answer at all
    expect(await t.run(params({ toolCallId: "t" }, OPTIONS.slice(0, 3)))).toEqual(cancelled);
  });

  test("a stop raised while the user was deciding still denies", async () => {
    let stopped: string | undefined;
    const decisions: unknown[] = [];
    const t = responder(
      () => {
        stopped = "stopped meanwhile";
        return { outcome: "selected", optionId: "allow" };
      },
      { estop: () => stopped, onDecision: (d) => decisions.push(d) },
    );
    expect(await t.run(params())).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(decisions).toEqual([{ toolCallId: "t", name: "other", decision: "deny", source: "rule", reason: "stopped meanwhile" }]);
  });

  test("a failing stop check denies", async () => {
    const t = responder(select("allow"), {
      estop: () => {
        throw new Error("unreadable state");
      },
    });
    expect(await t.run(params())).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(t.asked).toEqual([]);
  });

  test("an aborted turn is cancelled: before the check, during it, and during the ask", async () => {
    const before = new AbortController();
    before.abort();
    const t = responder(select("allow"));
    expect(await t.run(params(), undefined, before.signal)).toEqual(cancelled);
    expect(t.asked).toEqual([]);

    const inCheck = new AbortController();
    const c = responder(select("allow"), { estop: () => (inCheck.abort(), "all stopped") });
    expect(await c.run(params(), undefined, inCheck.signal)).toEqual(cancelled);

    const during = new AbortController();
    const d = responder(() => (during.abort(), { outcome: "selected", optionId: "allow" }));
    expect(await d.run(params(), undefined, during.signal)).toEqual(cancelled);

    const hanging = new AbortController();
    const h = responder(() => new Promise<PermissionOutcome>(() => {}));
    const pending = h.run(params(), undefined, hanging.signal);
    await tick();
    hanging.abort();
    expect(await pending).toEqual(cancelled);
  });

  test("questions are asked one at a time", async () => {
    let open = 0;
    let most = 0;
    const t = responder(async () => {
      most = Math.max(most, ++open);
      await tick();
      open--;
      return { outcome: "selected", optionId: "allow" };
    });
    await Promise.all([t.run(params()), t.run(params()), t.run(params())]);
    expect(most).toBe(1);
    expect(t.asked).toHaveLength(3);
  });

  test("decisions and a reject note are reported; the note is not sent", async () => {
    const decisions: unknown[] = [];
    const notes: unknown[] = [];
    const t = responder(() => ({ outcome: "selected", optionId: "reject", feedback: "use pnpm" }), {
      onDecision: (d) => decisions.push(d),
      onFeedback: (note, call) => notes.push([note, call.toolCallId]),
    });
    expect(await t.run(params())).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
    expect(notes).toEqual([["use pnpm", "t"]]);
    expect(decisions).toEqual([
      { toolCallId: "t", name: "other", decision: "deny", source: "user", reason: "the user rejected this call: use pnpm" },
    ]);
    const c = responder(() => ({ outcome: "cancelled" }), { onDecision: (d) => decisions.push(d) });
    await c.run(params());
    expect(decisions.at(-1)).toMatchObject({ decision: "deny", reason: "the request was cancelled" });
  });
});
