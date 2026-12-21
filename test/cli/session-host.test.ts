import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createSessionHost, type HostTransport } from "../../src/cli/session/session-host";
import { loadCliConfig } from "../../src/cli/session/config-loader";
import type { AgentEvent, PermissionOutcome, PermissionRequest } from "../../src/core";
import type { Reviewer } from "../../src/review";
import { toolCallTurn, textReply } from "../support/fake-llm";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

function transport(over: Partial<HostTransport> = {}): HostTransport & { notices: string[]; events: AgentEvent[] } {
  const notices: string[] = [];
  const events: AgentEvent[] = [];
  return {
    notices,
    events,
    notice: (m) => void notices.push(m),
    emit: (e) => void events.push(e),
    ...over,
  };
}

const features = { checkpoints: false, review: false, steering: true };

describe("createSessionHost", () => {
  test("close() is idempotent and runs abort -> review.finish -> dispose -> stop in order", async () => {
    await writeTestConfig(sb, { review: "[review]\nenabled = true\non_exit = true\nexit_timeout_s = 5\n" });
    const h = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(h.deps);
    const order: string[] = [];
    const fakeReviewer: Reviewer = {
      available: true,
      running: false,
      totals: { runs: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 },
      finish: async () => {
        order.push("review.finish");
        return "none";
      },
      dispose: () => void order.push("review.dispose"),
    };
    const host = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features: { ...features, review: true },
      seams: { startReviewer: async () => fakeReviewer },
    });
    const origAbort = host.session.agent.abort.bind(host.session.agent);
    host.session.agent.abort = () => {
      order.push("abort");
      origAbort();
    };
    const origStop = host.session.stop;
    host.session.stop = async () => {
      order.push("session.stop");
      await origStop();
    };
    await Promise.all([host.close(), host.close()]);
    await host.close();
    expect(order).toEqual(["abort", "review.finish", "review.dispose", "session.stop"]);
  });

  test("skipReview skips the exit review but still disposes and stops", async () => {
    const h = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(h.deps);
    const order: string[] = [];
    const reviewer = {
      available: true,
      finish: async () => void order.push("finish"),
      dispose: () => void order.push("dispose"),
    } as unknown as Reviewer;
    const host = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features: { ...features, review: true },
      seams: { startReviewer: async () => reviewer },
    });
    await host.close({ skipReview: true });
    expect(order).toEqual(["dispose"]);
  });

  test("the permission question reaches the transport's ask", async () => {
    const h = makeHarness(sb, {
      turns: [
        toolCallTurn([{ id: "w1", name: "write", args: { path: "a.txt", content: "hi" } }]),
        textReply("done"),
      ],
    });
    const loaded = await loadCliConfig(h.deps);
    const asked: PermissionRequest[] = [];
    const t = transport({
      ask: async (req): Promise<PermissionOutcome> => {
        asked.push(req);
        return { outcome: "cancelled" };
      },
    });
    const host = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: t,
      features,
    });
    await host.prompt("write it");
    expect(asked.length).toBe(1);
    expect(t.events.some((e) => e.type === "agent_end")).toBe(true);
    await host.close();
  });

  test("steer() queues on the agent; it is refused when steering is off", async () => {
    const h = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(h.deps);
    const host = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features,
    });
    host.steer("also check the tests");
    expect(host.session.agent.pendingSteering).toBe(1);
    await host.close();

    const off = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features: { ...features, steering: false },
    });
    expect(() => off.steer("x")).toThrow("steering is not enabled");
    await off.close();
  });

  test("runCommand dispatches to the registry; unknown commands are not handled", async () => {
    const h = makeHarness(sb, { turns: [] });
    const loaded = await loadCliConfig(h.deps);
    const host = await createSessionHost({
      deps: h.deps,
      loaded,
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features,
    });
    host.commands.register("/Echo", (args) => ({ handled: true, output: `echo ${args}` }));
    expect(await host.runCommand("echo", "hi")).toEqual({ handled: true, output: "echo hi" });
    expect(await host.runCommand("nope", "")).toEqual({ handled: false });
    await host.close();
  });
});
