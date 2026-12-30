import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createSessionHost, type HostTransport, type SessionHost } from "../../src/cli/session/session-host";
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
    expect(host.session.native!.pendingSteering).toBe(1);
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

const write = (path: string, content: string) => toolCallTurn([{ id: `w-${path}-${content}`, name: "write", args: { path, content } }]);
const output = async (host: SessionHost, line: string): Promise<string> => {
  const r = await host.dispatchLine(line);
  expect(r.kind).toBe("output");
  return r.kind === "output" ? r.output : "";
};

describe("/undo, /checkpoints and /rewind through the host (F2-02 / F2-03)", () => {
  async function hostFor(turns: Parameters<typeof makeHarness>[1] & object, surface: "chat" | "web" | "telegram" | "acp") {
    const h = makeHarness(sb, turns);
    const host = await createSessionHost({
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      session: { mode: "interactive", allow: ["write"], allowAll: false, surface },
      transport: transport(),
      // Only chat asks for checkpoints itself; the others take them when the config lists their surface.
      features: { ...features, checkpoints: surface === "chat" },
    });
    return { h, host };
  }

  test("/checkpoints and /rewind number the same points; /rewind 2 goes back two turns; redo returns", async () => {
    const { h, host } = await hostFor(
      { turns: [write("a.txt", "one\n"), textReply("A1"), write("b.txt", "two\n"), textReply("B1")] },
      "chat",
    );
    await host.prompt("first");
    await host.prompt("second");
    const listed = (await output(host, "/checkpoints")).split("\n");
    const points = (await output(host, "/rewind")).split("\n").slice(1);
    expect(listed.map((l) => l.replace(/ \[.*\]$/, ""))).toEqual(points.map((l) => l.replace(/ \[.*\]$/, "")));
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatch(/^1\. [0-9a-f]{8}  prompt 2/);
    expect(listed[1]).toMatch(/^2\. [0-9a-f]{8}  prompt 1/);

    const preview = await output(host, "/rewind 2 --preview");
    expect(preview).toContain("Remove (2): a.txt, b.txt");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(true);
    const done = await output(host, "/rewind 2");
    expect(done).toContain("Conversation rewound");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(false);
    expect(existsSync(join(sb.cwd, "b.txt"))).toBe(false);
    expect(host.session.agent.messages).toEqual([]);
    expect(await output(host, "/rewind redo")).toContain("conversation restored");
    expect(host.session.agent.messages.length).toBeGreaterThan(0);
    await host.close();
    expect(h.err.text()).not.toContain("internal error");
  }, 30_000); // dozens of git processes, which take 5 s on a Windows runner

  test.each(["web", "telegram", "acp"] as const)("a %s session that takes checkpoints has /undo", async (surface) => {
    await writeTestConfig(sb, { extra: `[checkpoints]\nsurfaces = ["${surface}"]\n` });
    const { host } = await hostFor({ turns: [write("a.txt", "one\n"), textReply("done")] }, surface);
    expect(host.commands.names()).toEqual(expect.arrayContaining(["undo", "checkpoints", "diff", "rewind"]));
    await host.prompt("first");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(true);
    expect(await output(host, "/undo")).toContain("Undid to checkpoint");
    expect(existsSync(join(sb.cwd, "a.txt"))).toBe(false);
    await host.close();
  });

  test("a surface the config does not list takes no checkpoints and has no /undo", async () => {
    const { host } = await hostFor({ turns: [] }, "web");
    for (const name of ["undo", "checkpoints", "diff", "rewind"]) expect(host.commands.has(name)).toBe(false);
    await host.close();
    expect(existsSync(join(sb.home, "checkpoints"))).toBe(false);
  });
});

describe("/model, /mode and /effort change the next request (F1-13)", () => {
  const llmExtra = `max_tokens = 1234
effort = "high"

[[llm.fallback]]
provider = "openai-compat"
model = "small-model"
base_url = "http://localhost:1/v1"
max_tokens = 77
`;
  const shape = (r: { model: string; maxTokens?: number; effort?: string }) => [r.model, r.maxTokens, r.effort];

  async function host(turns: number) {
    await writeTestConfig(sb, { llmExtra });
    const h = makeHarness(sb, { turns: Array.from({ length: turns }, (_, n) => textReply(`R${n}`)) });
    const host = await createSessionHost({
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      session: { mode: "interactive", allow: [], allowAll: false },
      transport: transport(),
      features,
    });
    return { h, host };
  }

  test("another model gets its own limits, never the primary model's", async () => {
    const { h, host: s } = await host(3);
    await s.prompt("one");
    expect(await output(s, "/model small-model")).toContain("small-model");
    await s.prompt("two");
    expect(await output(s, "/model fake-model")).toContain("fake-model");
    await s.prompt("three");
    expect(h.llm.requests.map(shape)).toEqual([
      ["fake-model", 1234, "high"],
      ["small-model", 77, "off"],
      ["fake-model", 1234, "high"],
    ]);
    await s.close();
  });

  test("a model neither the config nor the catalog knows is refused, unless forced", async () => {
    const { h, host: s } = await host(2);
    const refused = await output(s, "/model smal-model");
    expect(refused).toContain("Unknown model");
    expect(refused).toContain("--force");
    await s.prompt("one");
    expect(await output(s, "/model smal-model --force")).toContain("Switched to smal-model on localhost:1.");
    await s.prompt("two");
    expect(h.llm.requests.map(shape)).toEqual([
      ["fake-model", 1234, "high"],
      ["smal-model", undefined, "off"],
    ]);
    await s.close();
  });

  test("/effort and /mode apply to the next request", async () => {
    const { h, host: s } = await host(2);
    expect(await output(s, "/effort low")).toContain("low");
    expect(await output(s, "/mode minimal")).toContain("minimal");
    await s.prompt("one");
    expect(await output(s, "/effort sideways")).toContain("Unknown effort");
    expect(await output(s, "/mode sideways")).toContain("Unknown mode");
    await output(s, "/mode standard");
    await s.prompt("two");
    expect(h.llm.requests[0]!.effort).toBe("low");
    expect(h.llm.requests[0]!.tools.map((t) => t.name)).not.toContain("write");
    expect(h.llm.requests[1]!.tools.map((t) => t.name)).toContain("write");
    await s.close();
  });

  test("--model at start uses that model's limits", async () => {
    await writeTestConfig(sb, { llmExtra });
    const h = makeHarness(sb, { turns: [textReply("R")] });
    const s = await createSessionHost({
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      session: { mode: "interactive", allow: [], allowAll: false, model: "small-model" },
      transport: transport(),
      features,
    });
    await s.prompt("one");
    expect(h.llm.requests.map(shape)).toEqual([["small-model", 77, "off"]]);
    await s.close();
  });
});

describe("what /undo tells the model and the user (F1-17)", () => {
  test("the next prompt carries a note of the reverted files; a moved git HEAD is warned about", async () => {
    const commit = (message: string) =>
      spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", sb.cwd, "commit", "-q", "--allow-empty", "-m", message]);
    spawnSync("git", ["init", "-q", sb.cwd]);
    commit("one");
    const h = makeHarness(sb, { turns: [write("a.txt", "one\n"), textReply("done"), textReply("ok")] });
    const host = await createSessionHost({
      deps: h.deps,
      loaded: await loadCliConfig(h.deps),
      session: { mode: "interactive", allow: ["write"], allowAll: false },
      transport: transport(),
      features: { ...features, checkpoints: true },
    });
    await host.prompt("first");
    commit("two");
    const said = await output(host, "/undo");
    expect(said).toContain("Warning: git HEAD moved");
    await host.prompt("second");
    const sent = JSON.stringify(h.llm.requests.at(-1)!.messages);
    expect(sent).toContain("workspace files were reverted");
    expect(sent).toContain("removed: a.txt");
    await host.close();
  });
});
