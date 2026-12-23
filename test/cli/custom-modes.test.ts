// `[modes.<name>]` custom modes (F2-07): every front end can select one, and its `groups`,
// `edit_globs`, `model`, `prompt` and `max_turns` apply while it is selected.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { parseConfig } from "../../src/config";
import { textReply } from "../support/fake-llm";
import { configToml, makeHarness, makeSandbox, scriptedStdin, writeTestConfig, type Sandbox } from "./helpers";
import { call, errorOf, openHost, resultOf, script, turnsSoFar } from "./subagent-support";

const REVIEW = `[models]
strong = "strong-model"

[modes.review]
groups = ["read"]
model = "strong"
prompt = "You are reviewing: report, do not change."
max_turns = 2
`;

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb, { extra: REVIEW });
});
afterEach(async () => {
  await sb.cleanup();
});

const write = (id: string, path = "a.txt") => call(id, "write", { path, content: "x" });
const ls = (id: string) => call(id, "ls", {});
const written = (path = "a.txt") => existsSync(join(sb.cwd, path));
const PROMPT = "You are reviewing";

describe("karsa run --mode <custom>", () => {
  test("its groups, model, prompt and max_turns apply", async () => {
    const h = makeHarness(sb, { turns: [write("c1"), ls("c2"), ls("c3")] });
    expect(await runCli(["run", "-p", "go", "--allow-all", "--mode", "review"], h.deps)).toBe(3);
    expect(h.llm.requests).toHaveLength(2);
    expect(h.llm.requests[0]!.model).toBe("strong-model");
    expect(h.llm.requests[0]!.system).toContain(PROMPT);
    expect(resultOf(h, "c1")).toContain('group "edit" is disabled');
    expect(written()).toBe(false);
    expect(h.err.text()).toContain("step limit of 2 model calls");
    expect(h.err.text()).not.toContain("[modes.review] is never applied");
  });

  test("[mode] default may name it", async () => {
    await writeTestConfig(sb, { extra: `${REVIEW}\n[mode]\ndefault = "review"\n` });
    const h = makeHarness(sb, { turns: [write("c1"), textReply("ok")] });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
    expect(h.llm.requests[0]!.model).toBe("strong-model");
    expect(errorOf(h, "c1")).toBe(true);
  });

  test("--model and --max-turns of the run win over the mode's", async () => {
    const h = makeHarness(sb, { turns: [ls("c1"), ls("c2"), textReply("ok")] });
    const args = ["run", "-p", "go", "--mode", "review", "--model", "flag-model", "--max-turns", "5"];
    expect(await runCli(args, h.deps)).toBe(0);
    expect(h.llm.requests.map((r) => r.model)).toEqual(["flag-model", "flag-model", "flag-model"]);
    expect(h.llm.requests[0]!.system).toContain(PROMPT);
  });

  test("without the mode nothing of it applies", async () => {
    const h = makeHarness(sb, { turns: [write("c1"), ls("c2"), textReply("ok")] });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
    expect(h.llm.requests[0]!.model).toBe("fake-model");
    expect(h.llm.requests[0]!.system).not.toContain(PROMPT);
    expect(written()).toBe(true);
  });

  test("an unknown name is a usage error that lists the custom ones; chat takes the flag too", async () => {
    const bad = makeHarness(sb);
    expect(await runCli(["run", "-p", "go", "--mode", "turbo"], bad.deps)).toBe(2);
    expect(bad.err.text()).toContain("--mode must be one of: minimal, standard, parallel, review");
    const chat = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin(["hi", "/exit"]) });
    expect(await runCli(["chat", "--mode", "review"], chat.deps)).toBe(0);
    expect(chat.llm.requests[0]!.model).toBe("strong-model");
  });

  test("[mode] default naming no mode is a config error", () => {
    const parse = (extra: string) => parseConfig(configToml({ extra }), { defaultMemoryProvider: "none" });
    expect(() => parse('[mode]\ndefault = "review"\n')).toThrow("mode.default");
    expect(() => parse(`${REVIEW}\n[mode]\ndefault = "nope"\n`)).toThrow("minimal, standard, parallel, review");
    expect(parse(`${REVIEW}\n[mode]\ndefault = "review"\n`).mode!.default).toBe("review");
  });

  test("karsa perm test --mode <custom> answers as the session would", async () => {
    const h = makeHarness(sb);
    expect(await runCli(["perm", "test", "touch a.txt", "--mode", "review"], h.deps)).not.toBe(0);
    expect(h.out.text()).toContain("Decision: deny");
    expect(h.out.text()).toContain('group "command" is disabled');
  });
});

describe("/mode <custom>", () => {
  async function session(turns: Parameters<typeof makeHarness>[1] & object) {
    const h = makeHarness(sb, turns);
    const { host } = await openHost(h, {}, { allowAll: true });
    const line = async (text: string) => {
      const out = await host.dispatchLine(text);
      return out.kind === "output" ? out.output : "";
    };
    return { h, host, line };
  }

  test("switches model, prompt, restriction and turn limit, and back again", async () => {
    const { h, host, line } = await session({
      turns: [
        write("c1"), ls("c2"), // in review: two calls are the limit
        write("c3", "b.txt"), ls("c4"), ls("c5"), textReply("done"), // standard again
      ],
    });
    expect(await line("/mode")).toContain("minimal, standard, parallel, review");
    expect(await line("/mode review")).toContain("review");
    expect(host.session.mode).toBe("review");
    expect((await host.prompt("go")).stopReason).toBe("max_turn_requests");
    await line("/mode standard");
    expect((await host.prompt("again")).stopReason).toBe("end_turn");
    const [first, , third] = h.llm.requests;
    expect(first!.model).toBe("strong-model");
    expect(first!.system).toContain(PROMPT);
    expect(third!.model).toBe("fake-model");
    expect(third!.system).not.toContain(PROMPT);
    expect(errorOf(h, "c1")).toBe(true);
    expect(written()).toBe(false);
    expect(written("b.txt")).toBe(true);
    await host.close();
  });

  test("a /model choice comes back after a mode that had its own model", async () => {
    const { h, host, line } = await session({ turns: [textReply("1"), textReply("2"), textReply("3")] });
    await line("/model chosen-model --force");
    await line("/mode review");
    await host.prompt("one");
    await line("/mode parallel");
    await host.prompt("two");
    await line("/mode review");
    await line("/model other-model --force"); // picked inside the mode: it applies, and stays afterwards
    await line("/mode standard");
    await host.prompt("three");
    expect(h.llm.requests.map((r) => r.model)).toEqual(["strong-model", "chosen-model", "other-model"]);
    await host.close();
  });

  test("names are matched exactly first, then without regard to case; anything else is unknown", async () => {
    await writeTestConfig(sb, { extra: '[modes.Audit]\ngroups = ["read"]\n' });
    const { host, line } = await session({ turns: [] });
    await line("/mode audit");
    expect(host.session.mode).toBe("Audit");
    await line("/mode STANDARD");
    expect(host.session.mode).toBe("standard");
    for (const name of ["constructor", "__proto__", "nope"]) expect(await line(`/mode ${name}`)).toContain("Unknown mode");
    expect(host.session.mode).toBe("standard");
    await host.close();
  });
});

describe("a custom mode and an agent profile intersect", () => {
  test("a child is held by both", async () => {
    await writeTestConfig(sb, { extra: '[modes.docs]\ngroups = ["read", "edit"]\nedit_globs = ["docs/**"]\n' });
    mkdirSync(join(sb.home, "agents"), { recursive: true });
    writeFileSync(join(sb.home, "agents", "w.md"), "---\nname: w\ngroups: read, edit, command\n---\nwrite\n");
    const calls = [
      call("c1", "bash", { command: "ls" }),
      write("c2", "src/a.ts"),
      write("c3", "docs/a.md"),
    ];
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "do it", agent: "w" })], (req) => calls[turnsSoFar(req)] ?? textReply("child done")),
    });
    expect(await runCli(["run", "-p", "go", "--allow-all", "--mode", "docs"], h.deps)).toBe(0);
    expect(resultOf(h, "c1")).toContain('group "command" is disabled');
    expect(resultOf(h, "c2")).toContain("edit_globs");
    expect(errorOf(h, "c3")).toBe(false);
    expect(written("src/a.ts")).toBe(false);
    expect(written("docs/a.md")).toBe(true);
  });
});

