// F2-18 (deferred, K15: off by default): writer children in a git worktree, and `/btw`.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { isolationGate, type ChildGate } from "../../src/cli/session/child-gate";
import { createChildWorktree } from "../../src/cli/store/child-worktree";
import { parseConfig } from "../../src/config";
import { stringifyConfig } from "../../src/config/write";
import { wrapCommand } from "../../src/shared/sandbox";
import { readSpend } from "../../src/cli/store/spend";
import { makeFakeBwrap } from "../support/fake-bwrap";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";
import { posixOnly, shellPath } from "../support/platform";
import { configToml, makeHarness, makeSandbox, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";
import { call, errorOf, isChild, openHost, resultOf, script, turnsSoFar } from "./subagent-support";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: sb.cwd, stdio: "pipe" }).toString();

function repo(): void {
  git("init", "-q");
  // Git for Windows turns it on for the whole machine: a new worktree would get CRLF line ends.
  git("config", "core.autocrlf", "false");
  writeFileSync(join(sb.cwd, "a.txt"), "original\n");
  git("add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
}

const ON = "[subagent]\nworktree = true\n";
const BTW = "[subagent]\nbtw = true\n";
const isolated = (prompt = "work") => call("s1", "subagent", { prompt, isolation: "worktree" });
const childMakes = (...calls: ReturnType<typeof call>[]) =>
  makeHarness(sb, { turns: script([isolated()], (req) => calls[turnsSoFar(req)] ?? textReply("child done")) });
const run = (h: ReturnType<typeof makeHarness>) => runCli(["run", "-p", "go", "--allow-all"], h.deps);
const worktreesLeft = () => {
  const root = join(sb.home, "worktrees");
  return existsSync(root) ? readdirSync(root).flatMap((s) => readdirSync(join(root, s))) : [];
};
const subagentParams = (h: ReturnType<typeof makeHarness>) =>
  Object.keys((h.llm.requests[0]!.tools.find((t) => t.name === "subagent")!.parameters as { properties: object }).properties);

describe("isolation is off by default", () => {
  test("it is not in the schema, and asking for it changes nothing", async () => {
    repo();
    const h = childMakes(call("c1", "write", { path: "child.txt", content: "x" }));
    expect(await run(h)).toBe(0);
    expect(subagentParams(h)).not.toContain("isolation");
    expect(resultOf(h, "s1")).toContain("[subagent] worktree = true");
    expect(h.llm.requests.some(isChild)).toBe(false);
    expect(existsSync(join(sb.cwd, "child.txt"))).toBe(false);
  });

  test("the config key round-trips", () => {
    const config = parseConfig(configToml({ extra: ON }), { defaultMemoryProvider: "none" });
    expect(config.subagent!.worktree).toBe(true);
    expect(stringifyConfig(config)).toContain("worktree = true");
  });
});

describe("isolation = worktree", () => {
  beforeEach(async () => {
    await writeTestConfig(sb, { extra: ON });
    repo();
  });

  test("files and bash work in the worktree; the diff carries new files; the main tree is untouched", async () => {
    const h = childMakes(
      call("c1", "read", { path: "a.txt" }),
      call("c2", "edit", { path: "a.txt", oldText: "original", newText: "edited by child" }),
      call("c3", "write", { path: "new.txt", content: "NEW FILE CONTENT\n" }),
      call("c4", "bash", { command: "echo FROM-BASH > by-bash.txt && pwd" }),
      call("c5", "grep", { pattern: "NEW FILE" }),
    );
    expect(await run(h)).toBe(0);
    expect(subagentParams(h)).toContain("isolation");
    for (const id of ["c1", "c2", "c3", "c4", "c5"]) expect(errorOf(h, id)).toBe(false);
    expect(resultOf(h, "c4")).toContain(shellPath(join(sb.home, "worktrees")));
    expect(resultOf(h, "c5")).toContain("new.txt");
    const result = resultOf(h, "s1");
    expect(result).toContain("+edited by child");
    expect(result).toContain("+NEW FILE CONTENT");
    expect(result).toContain("+FROM-BASH");
    expect(readFileSync(join(sb.cwd, "a.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(sb.cwd, "new.txt"))).toBe(false);
    expect(existsSync(join(sb.cwd, "by-bash.txt"))).toBe(false);
    expect(worktreesLeft()).toEqual([]);
    expect(git("worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  test("the gate keeps writes inside the worktree, even with --allow-all", async () => {
    const main = join(sb.cwd, "a.txt");
    const h = childMakes(
      call("c1", "write", { path: join(sb.cwd, "escaped.txt"), content: "x" }),
      call("c2", "bash", { command: `echo x > '${main}'` }),
      call("c3", "bash", { command: "git config core.fsmonitor evil" }),
      call("c4", "bash", { command: "git -c a=b config core.hooksPath evil" }),
    );
    expect(await run(h)).toBe(0);
    for (const id of ["c1", "c2", "c3", "c4"]) expect(resultOf(h, id)).toContain("worktree isolation");
    expect(existsSync(join(sb.cwd, "escaped.txt"))).toBe(false);
    expect(readFileSync(main, "utf8")).toBe("original\n");
  });

  describe("a command that names the main checkout", () => {
    const allowed: ChildGate = async () => ({ decision: "allow", source: "default" });
    const decide = async (platform: NodeJS.Platform, homedir: string, command: string) => {
      const p = platform === "win32" ? "C:\\Users\\Me\\" : `${homedir}/`;
      const gate = isolationGate(allowed, { worktree: `${p}.karsa/worktrees/s/c`, repoRoot: `${p}Work/App`, homedir, platform });
      const call = { id: "1", name: "bash", args: {}, describe: { action: "bash", resource: command, summary: "" } };
      return (await gate(call, new AbortController().signal)).decision;
    };

    test.each([
      "echo x > 'C:\\Users\\Me\\Work\\App\\a.txt'",
      'echo x > "C:\\\\Users\\\\Me\\\\Work\\\\App\\\\a.txt"',
      "echo x > c:/users/me/work/app/a.txt",
      "echo x > /c/Users/Me/Work/App/a.txt",
      "cd ~/Work/App && make",
      "cd $HOME/work/app && make",
      "cd \"$USERPROFILE\\Work\\App\" && make",
      "git.exe -C . --git-dir=x status",
      "echo x > .GIT\\config",
    ])("Windows: %s is refused", async (command) => {
      expect(await decide("win32", "C:\\Users\\Me", command)).toBe("deny");
    });

    test("Windows: the worktree may be named in all these ways too", async () => {
      for (const own of ["C:\\Users\\Me\\.karsa\\worktrees\\s\\c", "/c/users/me/.karsa/worktrees/s/c", "~/.karsa/worktrees/s/c"]) {
        expect([own, await decide("win32", "C:\\Users\\Me", `echo x > '${own}/a.txt'`)]).toEqual([own, "allow"]);
      }
    });

    test("macOS ignores case; Linux does not", async () => {
      expect(await decide("darwin", "/Users/me", "cat ~/work/app/a.txt")).toBe("deny");
      expect(await decide("linux", "/home/me", "cat ~/work/app/a.txt")).toBe("allow");
      expect(await decide("linux", "/home/me", "cat ~/Work/App/a.txt")).toBe("deny");
    });

    posixOnly("a link needs a right that a Windows user may not have")("by the link the session was opened through", async () => {
      symlinkSync(sb.cwd, join(sb.root, "link"));
      mkdirSync(join(sb.cwd, "pkg"));
      const gate = (cwd: string) => isolationGate(allowed, { worktree: join(sb.home, "wt"), repoRoot: realpathSync(sb.cwd), cwd });
      const call = { id: "1", name: "bash", args: {}, describe: { action: "bash", resource: `ls ${sb.root}/link/pkg`, summary: "" } };
      const signal = new AbortController().signal;
      expect((await gate(join(sb.root, "link", "pkg"))(call, signal)).decision).toBe("deny");
      expect((await gate(sb.cwd)(call, signal)).decision).toBe("allow");
    });
  });

  test("commits made by the child are still in the diff", async () => {
    const h = childMakes(
      call("c1", "write", { path: "committed.txt", content: "COMMITTED\n" }),
      call("c2", "bash", { command: "git add -A && git -c user.name=c -c user.email=c@c commit -qm child" }),
    );
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "s1")).toContain("+COMMITTED");
  });

  test("a diff that cannot be captured keeps the worktree", async () => {
    await writeTestConfig(sb, {
      extra: `${ON}[[hooks]]\nevent = "post_tool"\nmatch = "write"\ncommand = ["sh", "-c", "rm .git"]\n`,
    });
    const h = childMakes(call("c1", "write", { path: "precious.txt", content: "work\n" }));
    expect(await run(h)).toBe(0);
    expect(resultOf(h, "s1")).toContain("the worktree was kept at");
    const [kept] = worktreesLeft();
    expect(readFileSync(join(sb.home, "worktrees", "sess0001", kept!, "precious.txt"), "utf8")).toBe("work\n");
  });

  test("a folder that is not a git repository is refused", async () => {
    await expect(createChildWorktree({ home: sb.home, sessionId: "s", childId: "c", repoCwd: sb.root })).rejects.toThrow(
      "not a git repository",
    );
  });

  test("a sub-folder of the repository maps to the same sub-folder of the worktree", async () => {
    mkdirSync(join(sb.cwd, "pkg"));
    writeFileSync(join(sb.cwd, "pkg", "p.txt"), "p\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "pkg");
    const w = await createChildWorktree({ home: sb.home, sessionId: "s", childId: "c", repoCwd: join(sb.cwd, "pkg") });
    expect(readFileSync(join(w.cwd, "p.txt"), "utf8")).toBe("p\n");
    await w.cleanup();
  });

  test.skipIf(process.platform !== "linux")("from a sub-folder, the sandbox opens the whole worktree and the child still starts in the sub-folder", async () => {
    mkdirSync(join(sb.cwd, "pkg"));
    writeFileSync(join(sb.cwd, "pkg", "p.txt"), "p\n");
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "pkg");
    await writeTestConfig(sb, { extra: `${ON}[sandbox]\nmode = "auto"\n` });
    const fake = await makeFakeBwrap(sb.root);
    const h = makeHarness(sb, {
      env: { PATH: `${fake.bin}:${process.env.PATH}` },
      turns: script([isolated()], (req) => [call("c1", "bash", { command: "pwd" })][turnsSoFar(req)] ?? textReply("child done")),
    });
    h.deps.cwd = join(sb.cwd, "pkg");
    expect(await run(h)).toBe(0);

    const argv = (await fake.calls()).trim().split(" ");
    const bound = argv.flatMap((a, i) => (a === "--bind" && argv[i + 1]!.includes("/worktrees/") ? [argv[i + 1]!] : []));
    // Writable before the masks, opened again after them: both the root of the worktree.
    expect(bound).toHaveLength(2);
    expect(bound[0]).toBe(bound[1]!);
    expect(bound[0]).toMatch(/\/worktrees\/sess0001\/[^/]+$/);
    expect(resultOf(h, "c1")).toContain(`${bound[0]}/pkg\n`);
  });

  test("the OS sandbox reopens the worktree inside the masked Karsa home", () => {
    const argv = wrapCommand("bwrap", ["sh"], { writable: ["/h/wt"], masked: ["/h"], network: false, reopen: ["/h/wt"] });
    const masked = argv.findIndex((a, i) => a === "--tmpfs" && argv[i + 1] === "/h");
    expect(argv.lastIndexOf("--bind")).toBeGreaterThan(masked);
  });
});

describe("/btw is off by default", () => {
  test("it is not a command, and typing it asks the model nothing", async () => {
    const h = makeHarness(sb, { turns: [textReply("never")] });
    const { host } = await openHost(h);
    expect(host.commands.has("btw")).toBe(false);
    expect(await host.dispatchLine("/btw what is up?")).toMatchObject({ kind: "unknown" });
    expect(h.llm.calls).toBe(0);
    await host.close();
  });

  test("[subagent] btw = true registers it, and the key round-trips", async () => {
    await writeTestConfig(sb, { extra: BTW });
    const { host } = await openHost(makeHarness(sb));
    expect(host.commands.has("btw")).toBe(true);
    await host.close();
    const config = parseConfig(configToml({ extra: BTW }), { defaultMemoryProvider: "none" });
    expect(config.subagent!.btw).toBe(true);
    expect(stringifyConfig(config)).toContain("btw = true");
  });
});

describe("/btw", () => {
  beforeEach(async () => {
    await writeTestConfig(sb, { extra: BTW });
  });

  test("answers without touching the history, and the next request is unchanged", async () => {
    const h = makeHarness(sb, { turns: [textReply("first"), textReply("aside answer"), textReply("second")] });
    const { host } = await openHost(h);
    await host.prompt("one");
    expect(await host.dispatchLine("/btw what is up?")).toEqual({ kind: "output", output: "aside answer" });
    await host.prompt("two");
    expect(JSON.stringify(h.llm.requests[2]!.messages)).not.toContain("what is up?");
    expect(JSON.stringify(h.llm.requests[2]!.messages)).not.toContain("aside answer");
    await host.close();
  });

  test("after tool use the request still defines the tools (providers require it)", async () => {
    const h = makeHarness(sb, { turns: [toolCallTurn([{ id: "l1", name: "ls", args: {} }]), textReply("ok"), textReply("aside")] });
    const { host } = await openHost(h);
    await host.prompt("list");
    await host.dispatchLine("/btw and?");
    expect(h.llm.requests[2]!.tools.length).toBeGreaterThan(0);
    await host.close();
  });

  test("an abort signal and agent.abort() both stop it", async () => {
    const h = makeHarness(sb, { turns: [waitUntilAborted(), waitUntilAborted()] });
    const { host } = await openHost(h);
    const ctl = new AbortController();
    const first = host.dispatchLine("/btw slow", { signal: ctl.signal });
    await waitFor(() => h.llm.calls === 1, "the first side question");
    ctl.abort();
    expect(await first).toEqual({ kind: "output", output: "Side question cancelled." });
    const second = host.dispatchLine("/btw slow again");
    await waitFor(() => h.llm.calls === 2, "the second side question");
    host.session.agent.abort();
    expect(await second).toEqual({ kind: "output", output: "Side question cancelled." });
    await host.close();
  });

  test("it is written to the spend ledger and refused at the spend cap", async () => {
    await writeTestConfig(sb, {
      extra: `${BTW}[pricing."fake-model"]\ninput = 1000000\noutput = 1000000\ncache_read = 0\ncache_write = 0\n[limits]\nmax_cost_usd_per_day = 10\n`,
    });
    const h = makeHarness(sb, { turns: [textReply("aside"), textReply("never")] });
    const { host } = await openHost(h);
    await host.dispatchLine("/btw one");
    expect((await readSpend(sb.home, 0)).map((e) => e.cost)).toEqual([15]);
    const refused = await host.dispatchLine("/btw two");
    expect(refused).toMatchObject({ kind: "output", output: expect.stringContaining("Daily spend cap reached") });
    expect(h.llm.calls).toBe(1);
    await host.close();
  });

  test.skipIf(process.platform === "win32")("Ctrl+C in the chat stops the side question, not the chat", async () => {
    const tty = fakeTty(100);
    const h = makeHarness(sb, { turns: [waitUntilAborted()], stdin: tty.stdin });
    h.deps.stdout = tty.stdout;
    const handlers = new Set<(signal?: NodeJS.Signals) => void>();
    h.deps.interrupts = (handler) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    };
    const done = runCli(["chat"], h.deps);
    await waitFor(() => tty.text().includes("Ask anything"), "the composer");
    tty.stdin.write("/btw slow\r");
    await waitFor(() => h.llm.calls === 1, "the side question");
    handlers.forEach((handler) => handler("SIGINT"));
    await waitFor(() => tty.text().includes("Side question cancelled."), "the cancel");
    tty.stdin.write("/exit\r");
    expect(await done).toBe(0);
  }, 20_000);
});
