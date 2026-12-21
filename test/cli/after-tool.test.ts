import { expect, test } from "bun:test";
import { composeAfterToolCall } from "../../src/cli/session/after-tool";
import { ok } from "../support/agent-helpers";

test("a hook that throws does not lose what the others added", async () => {
  const warnings: string[] = [];
  const add = (text: string) => async (_c: unknown, r: ReturnType<typeof ok>) => ({ ...r, content: [...r.content, ...ok(text).content] });
  const boom = async () => {
    throw new Error("boom");
  };
  const call = { id: "1", name: "edit", args: {} };
  for (const hooks of [[add("a"), boom, add("b")], [boom, add("a"), undefined, add("b")]]) {
    const out = await composeAfterToolCall((m) => warnings.push(m), ...hooks)(call, ok("r"));
    expect(out.content.map((c) => (c.type === "text" ? c.text : ""))).toEqual(["r", "a", "b"]);
  }
  expect(warnings).toEqual(["a hook after edit failed: boom", "a hook after edit failed: boom"]);
});
