// A resumed session is built from the whole parsed log, and must not keep it: it is as large as the log.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import { openSession } from "../../src/cli/session/session";
import type { SessionOptions } from "../../src/cli/session/session-types";
import { loadSessionForChat } from "../../src/cli/store/session-store";
import { textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

test("nothing that lives as long as the session holds on to what it was resumed from", async () => {
  const h = makeHarness(sb, { turns: [textReply("first"), textReply("second")] });
  const loaded = await loadCliConfig(h.deps);
  const base = { mode: "unattended" as const, allow: [], allowAll: false, deps: h.deps, loaded };
  const first = await openSession({ ...base, onWarning: () => {} });
  await first.agent.prompt("one");
  await first.stop();
  const stored = await loadSessionForChat(loaded.home, sb.cwd, first.sessionId);

  // What a session's closures hold cannot be listed. But they call methods on it, so `this` shows it.
  const held = new Set<object>();
  const note = (of: unknown): void => void (typeof of === "object" && of !== null && held.add(of));
  const session = await openSession({
    ...base,
    resume: stored,
    onWarning: function (this: unknown) {
      note(this);
    },
    // The session's options.
    connectExtraMcp: async function (this: unknown) {
      note(this);
      return undefined;
    } as unknown as NonNullable<SessionOptions["connectExtraMcp"]>,
    // What the tools are built from.
    toolOverrides: function (this: unknown) {
      note(this);
      return [];
    },
  });
  // What the agent is built from: a listener that throws is reported through its hooks.
  session.agent.subscribe(() => {
    throw new Error("listener");
  });
  await session.agent.prompt("two");

  expect(held.size).toBeGreaterThanOrEqual(3);
  expect([...held].filter((of) => "resume" in of || "resumeMessages" in of)).toEqual([]);
  expect((session.native as unknown as { opts: object }).opts).not.toHaveProperty("resume");
  // And it was resumed all the same.
  expect(session.resumedMessages).toBe(2);
  expect(h.llm.requests.at(-1)!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  await session.stop();
});
