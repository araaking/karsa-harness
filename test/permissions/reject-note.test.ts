import { describe, expect, test } from "bun:test";
import type { PermissionOutcome, ToolCallInfo } from "../../src/core";
import { answering, bash, CWD, fileCall, makeGate, select, signal } from "./helpers";

const inBatch = (call: ToolCallInfo, batch: object): ToolCallInfo => ({ ...call, batch });
const rejectWith = (feedback?: string): PermissionOutcome => ({
  outcome: "selected",
  optionId: "reject_once",
  ...(feedback !== undefined ? { feedback } : {}),
});

/** The first question is answered with `first`, every later one with "allow once". */
function scripted(first: PermissionOutcome) {
  let n = 0;
  return answering(() => (n++ === 0 ? first : select("allow_once")));
}

describe("reject with a note (F1-02)", () => {
  test("the other calls of the same batch are rejected with the same note, without a second question", async () => {
    const { ask, requests } = scripted(rejectWith("use bun instead"));
    const { gate } = makeGate({ mode: "interactive", ask });
    const batch = {};
    const first = await gate(inBatch(bash("npm test", "a"), batch), signal);
    const second = await gate(inBatch(bash("npm publish", "b"), batch), signal);
    expect(first).toEqual({ decision: "deny", source: "user", reason: "the user rejected this call: use bun instead" });
    expect(second).toEqual(first);
    expect(requests).toHaveLength(1);
  });

  test("a call of a later batch is asked again", async () => {
    const { ask, requests } = scripted(rejectWith("not that way"));
    const { gate } = makeGate({ mode: "interactive", ask });
    await gate(inBatch(bash("make build", "a"), {}), signal);
    const later = await gate(inBatch(bash("npm publish", "b"), {}), signal);
    expect(later.decision).toBe("allow");
    expect(requests).toHaveLength(2);
  });

  test("a call that carries no batch never inherits a note", async () => {
    const { ask, requests } = scripted(rejectWith("no"));
    const { gate } = makeGate({ mode: "interactive", ask });
    await gate(bash("make build", "a"), signal);
    expect((await gate(bash("npm publish", "b"), signal)).decision).toBe("allow");
    expect(requests).toHaveLength(2);
  });

  test("a note does not deny a call of the batch that needs no question", async () => {
    const { ask } = scripted(rejectWith("no"));
    const { gate } = makeGate({ mode: "interactive", ask });
    const batch = {};
    await gate(inBatch(bash("make build", "a"), batch), signal);
    expect((await gate(inBatch(fileCall("read", `${CWD}/a.ts`, "b"), batch), signal)).decision).toBe("allow");
  });

  test("control characters are dropped from the note and it is capped at 2000 characters", async () => {
    const { ask } = scripted(rejectWith(`\x1b[31mred\x1b[0m\r\n${"x".repeat(5000)}`));
    const { gate } = makeGate({ mode: "interactive", ask });
    const d = await gate(inBatch(bash("make build"), {}), signal);
    expect(d.reason).not.toContain("\x1b");
    expect(d.reason).not.toContain("\n");
    expect(d.reason!.length).toBe("the user rejected this call: ".length + 2000);
  });

  test("a reject without a note keeps the old reason, and the next call of the batch is asked", async () => {
    const { ask, requests } = scripted(rejectWith());
    const { gate } = makeGate({ mode: "interactive", ask });
    const batch = {};
    const first = await gate(inBatch(bash("make build", "a"), batch), signal);
    expect(first.reason).toBe("the user rejected this call");
    expect((await gate(inBatch(bash("npm publish", "b"), batch), signal)).decision).toBe("allow");
    expect(requests).toHaveLength(2);
  });
});
