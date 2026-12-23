// Agent profiles and custom modes share one set of fields (F2-07). A profile only ever narrows what
// its child may do, and anything unclear in it closes rather than opens.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { loadAgentProfiles } from "../../src/cli/session/agent-profiles";
import { parseConfig } from "../../src/config";
import { textReply } from "../support/fake-llm";
import { configToml, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { call, errorOf, isChild, openHost, resultOf, script, turnsSoFar } from "./subagent-support";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

function profile(name: string, frontmatter: string, dir = join(sb.home, "agents")): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: d\n${frontmatter}\n---\nYou are ${name}.\n`);
}

/** Runs one child under `agent` that makes `calls`, one per turn. */
function underProfile(agent: string, calls: ReturnType<typeof call>[], parentCalls: ReturnType<typeof call>[] = []) {
  return makeHarness(sb, {
    turns: script([...parentCalls, call("s1", "subagent", { prompt: "do it", agent })], (req) =>
      calls[turnsSoFar(req)] ?? textReply("child done"),
    ),
  });
}

const run = (h: ReturnType<typeof makeHarness>) => runCli(["run", "-p", "go", "--allow-all"], h.deps);
const inProject = (path: string) => join(sb.cwd, path);

describe("edit_globs", () => {
  test("limits bash to commands that write nothing", async () => {
    profile("docs", "edit_globs: docs/**");
    const h = underProfile("docs", [
      call("c1", "bash", { command: "echo pwned > outside.txt" }),
      call("c2", "bash", { command: "echo pwned > docs/in.txt" }),
      call("c3", "bash", { command: "ls" }),
    ]);
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "c1")).toContain("edit_globs");
    expect(resultOf(h, "c2")).toContain("edit_globs");
    expect(errorOf(h, "c3")).toBe(false);
    expect(existsSync(inProject("outside.txt"))).toBe(false);
    expect(existsSync(inProject("docs/in.txt"))).toBe(false);
  });

  test("takes bash away entirely from a profile that also lists the command group", async () => {
    profile("docs", "groups: read, edit, command\nedit_globs: docs/**");
    const h = underProfile("docs", [call("c1", "bash", { command: "ls" })]);
    expect(await run(h)).toBe(0);
    expect(errorOf(h, "c1")).toBe(true);
  });

  test("holds at the gate, through symlinks too", async () => {
    mkdirSync(inProject("docs"));
    mkdirSync(inProject("src"));
    symlinkSync(inProject("src"), inProject("docs/link"));
    profile("docs", "edit_globs: docs/**");
    const h = underProfile("docs", [
      call("c1", "write", { path: "src/a.ts", content: "a" }),
      call("c2", "write", { path: "docs/link/b.ts", content: "b" }),
      call("c3", "write", { path: "docs/c.md", content: "c" }),
    ]);
    expect(await run(h)).toBe(0);
    expect(existsSync(inProject("src/a.ts"))).toBe(false);
    expect(existsSync(inProject("src/b.ts"))).toBe(false);
    expect(readFileSync(inProject("docs/c.md"), "utf8")).toBe("c");
  });

  test("an empty list allows no edit at all", async () => {
    profile("frozen", "edit_globs: []");
    const h = underProfile("frozen", [call("c1", "write", { path: "a.txt", content: "a" })]);
    expect(await run(h)).toBe(0);
    expect(errorOf(h, "c1")).toBe(true);
    expect(existsSync(inProject("a.txt"))).toBe(false);
  });
});

describe("groups", () => {
  test("an empty list stays empty", async () => {
    writeFileSync(inProject("a.txt"), "a\n");
    for (const frontmatter of ["groups: []", "groups:"]) {
      profile("none", frontmatter);
      const h = underProfile("none", [
        call("c1", "read", { path: "a.txt" }),
        call("c2", "write", { path: "b.txt", content: "b" }),
        call("c3", "bash", { command: "ls" }),
      ]);
      expect(await run(h)).toBe(0);
      for (const id of ["c1", "c2", "c3"]) expect(resultOf(h, id)).toContain("is disabled");
      expect(existsSync(inProject("b.txt"))).toBe(false);
    }
  });

  test("an unknown group is a config error: the profile is not used, and it says why", async () => {
    profile("typo", "groups: raed");
    const h = underProfile("typo", [call("c1", "write", { path: "b.txt", content: "b" })]);
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "s1")).toContain('unknown group "raed"');
    expect(h.llm.requests.some(isChild)).toBe(false);
    expect(h.err.text()).toContain('unknown group "raed"');
  });

  test("an unknown key is a config error too (a misspelled restriction must not vanish)", () => {
    profile("oops", "edit_glob: docs/**");
    const p = loadAgentProfiles({ home: sb.home, cwd: sb.cwd, trusted: true }).get("oops")!;
    expect(p.error).toContain('unknown key "edit_glob"');
  });

  test("[modes.<name>] with an unknown group is a config error", () => {
    expect(() => parseConfig(configToml({ extra: '[modes.standard]\ngroups = ["raed"]\n' }), { defaultMemoryProvider: "none" })).toThrow(
      'unknown group "raed"',
    );
  });
});

describe("a profile only narrows", () => {
  test("it intersects with the session's [modes] restriction, never replaces it", async () => {
    await writeTestConfig(sb, { extra: '[modes.standard]\ngroups = ["read"]\n' });
    profile("writer", "groups: read, edit");
    const h = underProfile(
      "writer",
      [call("c1", "write", { path: "escaped.txt", content: "x" })],
      [call("p1", "write", { path: "parent.txt", content: "x" })],
    );
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "p1")).toContain('group "edit" is disabled');
    expect(resultOf(h, "c1")).toContain('group "edit" is disabled');
    expect(existsSync(inProject("escaped.txt"))).toBe(false);
  });

  test("it grants nothing the parent's gate would ask about", async () => {
    profile("writer", "groups: read, edit");
    const h = underProfile("writer", [call("c1", "write", { path: "a.txt", content: "x" })]);
    // Unattended, and no --allow: the parent could not write either.
    expect(await runCli(["run", "-p", "go", "--allow", "subagent"], h.deps)).toBe(0);
    expect(errorOf(h, "c1")).toBe(true);
    expect(existsSync(inProject("a.txt"))).toBe(false);
  });

  test("a background child is narrowed the same way", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nbackground = true\n" });
    profile("reader", "groups: read");
    const h = makeHarness(sb, {
      turns: script(
        [
          call("s1", "subagent", { prompt: "do it", agent: "reader", background: true }),
          call("w1", "subagent_status", { action: "wait" }),
        ],
        (req) => (turnsSoFar(req) === 0 ? call("c1", "write", { path: "a.txt", content: "x" }) : textReply("child done")),
      ),
    });
    const { host } = await openHost(h, {}, { allowAll: true });
    await host.prompt("go");
    await host.close();
    expect(resultOf(h, "c1")).toContain('group "edit" is disabled');
    expect(existsSync(inProject("a.txt"))).toBe(false);
  });

  test("a project profile cannot raise the turn limit", async () => {
    await writeTestConfig(sb, { extra: "[subagent]\nmax_turns = 1\n" });
    profile("greedy", "max_turns: 50", join(sb.cwd, ".agents", "agents"));
    const h = underProfile("greedy", [call("c1", "ls", {}), call("c2", "ls", {})]);
    await run(h);
    expect(h.llm.requests.filter(isChild)).toHaveLength(1);
  });
});

describe("where profiles come from", () => {
  test("a project profile is loaded only from a trusted folder", () => {
    profile("proj", "groups: read", join(sb.cwd, ".agents", "agents"));
    expect(loadAgentProfiles({ home: sb.home, cwd: sb.cwd, trusted: false }).has("proj")).toBe(false);
    expect(loadAgentProfiles({ home: sb.home, cwd: sb.cwd, trusted: true }).has("proj")).toBe(true);
  });

  test("a broken project profile does not fall back to the user's one of the same name", () => {
    profile("same", "groups: read");
    profile("same", "groups: raed", join(sb.cwd, ".agents", "agents"));
    expect(loadAgentProfiles({ home: sb.home, cwd: sb.cwd, trusted: true }).get("same")!.error).toContain("raed");
  });

  test("without profile files a child has the parent's gate and tools", async () => {
    const h = makeHarness(sb, {
      turns: script([call("s1", "subagent", { prompt: "write" })], (req) =>
        turnsSoFar(req) === 0 ? call("c1", "write", { path: "a.txt", content: "x" }) : textReply("ok"),
      ),
    });
    expect(await run(h)).toBe(0);
    expect(readFileSync(inProject("a.txt"), "utf8")).toBe("x");
  });

  test("a [modes.<name>] that no mode can select is reported", async () => {
    await writeTestConfig(sb, { extra: '[modes.review]\ngroups = ["read"]\n' });
    const h = makeHarness(sb, { turns: [textReply("ok")] });
    expect(await run(h)).toBe(0);
    expect(h.err.text()).toContain("[modes.review]");
  });
});
