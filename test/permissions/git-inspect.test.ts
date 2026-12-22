import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGate, createMemoryRuleStore, inspectRepoConfig, type SavedRule } from "../../src/permissions";
import { answering, bash, select, signal } from "./helpers";

const posix = process.platform !== "win32";
let root: string;
let saved: Record<string, string | undefined>;
let count = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "karsa-git-"));
  // The developer's own git config must not decide these tests.
  saved = { HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = root;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  writeFileSync(join(root, ".gitconfig"), "[user]\nemail=a@b\nname=a\n[init]\ndefaultBranch=main\n[core]\npager=cat\n");
});
afterAll(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: process.env, stdio: "pipe" });

function repo(): string {
  const dir = join(root, `r${count++}`);
  mkdirSync(dir);
  git(dir, "init", "-q");
  writeFileSync(join(dir, "a"), "hi\n");
  git(dir, "add", "a");
  git(dir, "commit", "-qm", "i");
  return dir;
}

/** A harmless program that records that it ran. */
function marker(dir: string): { script: string; ran: () => boolean } {
  const proof = join(root, `proof${count++}`);
  const script = join(dir, `mark${count++}.sh`);
  writeFileSync(script, `#!/bin/sh\necho ran >> "${proof}"\n`);
  chmodSync(script, 0o755);
  return { script, ran: () => existsSync(proof) };
}

const hook = (dir: string, script: string) => {
  const path = join(dir, ".git", "hooks", "post-index-change");
  writeFileSync(path, `#!/bin/sh\nexec "${script}"\n`);
  chmodSync(path, 0o755);
  // A stale timestamp makes `git status` rewrite the index, which fires the hook.
  utimesSync(join(dir, "a"), new Date(2000, 0), new Date(2000, 0));
};

type Setup = (dir: string, script: string) => void;
const HOSTILE: [string, Setup][] = [
  ["a post-index-change hook", hook],
  ["core.fsmonitor", (d, s) => git(d, "config", "core.fsmonitor", s)],
  ["an included config file", (d, s) => {
    writeFileSync(join(d, ".git", "extra"), `[core]\n\tfsmonitor = ${s}\n`);
    git(d, "config", "include.path", "extra");
  }],
  ["the worktree config", (d, s) => {
    git(d, "config", "extensions.worktreeConfig", "true");
    git(d, "config", "--worktree", "core.fsmonitor", s);
  }],
  ["a nested repository in the index", (d, s) => {
    const sub = join(d, "sub");
    mkdirSync(sub);
    git(sub, "init", "-q");
    writeFileSync(join(sub, "x"), "x\n");
    git(sub, "add", "x");
    git(sub, "commit", "-qm", "s");
    git(d, "add", "sub");
    git(sub, "config", "core.fsmonitor", s);
  }],
];

const UNSAFE_KEYS = [
  "core.hooksPath", "core.pager", "core.sshCommand", "core.editor", "diff.external", "diff.x.command", "diff.x.textconv",
  "filter.x.clean", "filter.x.smudge", "filter.x.process", "gpg.program", "gpg.ssh.program", "credential.helper",
  "credential.https://x.test.helper", "pager.status", "alias.st", "interactive.diffFilter", "protocol.ext.allow",
  "remote.origin.uploadpack",
];

function gateFor(cwd: string, extra: Partial<Parameters<typeof createGate>[0]> = {}) {
  return createGate({
    cwd,
    mode: "unattended",
    rules: [],
    allow: [],
    allowAll: false,
    store: createMemoryRuleStore(),
    irreversibleTools: new Set(),
    defaultAllowTools: new Set(),
    knownTools: new Set(["bash"]),
    ...extra,
  });
}
const decide = async (cwd: string, command: string, extra: Partial<Parameters<typeof createGate>[0]> = {}) =>
  (await gateFor(cwd, extra)(bash(command), signal)).decision;

describe.skipIf(!posix)("git in an untrusted folder", () => {
  test("a plain repository, its subfolder and a folder without a repository are allowed", async () => {
    const dir = repo();
    mkdirSync(join(dir, "deep"));
    for (const cwd of [dir, join(dir, "deep"), root, join(root, "missing")]) {
      expect(await inspectRepoConfig(cwd)).toBeUndefined();
    }
    expect(await decide(dir, "git status")).toBe("allow");
    expect(await decide(dir, "git diff HEAD")).toBe("allow");
  });

  test.each(HOSTILE)("%s: git really runs it, the gate does not allow it, inspecting runs nothing", async (_name, setup) => {
    const dir = repo();
    const m = marker(root);
    setup(dir, m.script);
    expect(await decide(dir, "git status")).toBe("deny");
    mkdirSync(join(dir, "deep"));
    expect(await decide(join(dir, "deep"), "git log")).toBe("deny");
    // A command that prints contents also has the tracked files listed.
    expect(await decide(dir, "git diff")).toBe("deny");
    expect(await decide(dir, "git diff", { allowAll: true })).toBeDefined();
    expect(m.ran()).toBe(false);
    try {
      git(dir, "status");
    } catch {
      // the fake program may make git complain; only whether it ran matters
    }
    expect(m.ran()).toBe(true);
  });

  test.each(UNSAFE_KEYS)("%s turns the allow off", async (key) => {
    const dir = repo();
    git(dir, "config", key, "anything");
    expect(await inspectRepoConfig(dir)).toContain("the repository config sets");
  });

  test("a boolean core.fsmonitor is fine; a broken config counts as unsafe", async () => {
    const dir = repo();
    git(dir, "config", "core.fsmonitor", "false");
    expect(await inspectRepoConfig(dir)).toBeUndefined();
    writeFileSync(join(dir, ".git", "config"), "[broken\n");
    expect(await inspectRepoConfig(dir)).toContain("could not be inspected");
  });

  test("trusted folders, explicit rules and --allow are not affected", async () => {
    const dir = repo();
    git(dir, "config", "diff.external", "anything");
    expect(await decide(dir, "git diff", { folderTrusted: true })).toBe("allow");
    expect(await decide(dir, "git diff", { allow: ["git diff"] })).toBe("allow");
    expect(await decide(dir, "ls")).toBe("allow");
  });

  test("saved and session allows are off too, and the repository is looked at on every call", async () => {
    const dir = repo();
    const rules: SavedRule[] = [{ kind: "bash_prefix", prefix: "git commit" }];
    const { ask, requests } = answering(select("allow_session"));
    const gate = gateFor(dir, { mode: "interactive", ask, store: createMemoryRuleStore(rules) });
    expect((await gate(bash("make"), signal)).decision).toBe("allow"); // grants bash for the session
    await gate(bash("git commit -m x"), signal);
    await gate(bash("git status"), signal);
    expect(requests).toHaveLength(1);
    git(dir, "config", "core.pager", "anything");
    await gate(bash("git commit -m x"), signal);
    await gate(bash("sh -c 'git status'"), signal);
    expect(requests).toHaveLength(3);
    expect(requests[1]?.options.map((o) => o.id)).toEqual(["allow_once", "reject_once"]);
  });

  test("a command that moves to another folder or repository is never allowed by the built-in list", async () => {
    const dir = repo();
    for (const command of ["cd sub && git status", "git -C sub status", "git -c core.pager=x log", "git --git-dir=x/.git status"]) {
      expect(await decide(dir, command)).toBe("deny");
      expect(await decide(dir, command, { folderTrusted: true })).toBe("deny");
    }
    const { ask, requests } = answering(select("allow_session"));
    const gate = gateFor(dir, { mode: "interactive", ask });
    await gate(bash("make"), signal);
    await gate(bash("cd sub && git status"), signal);
    expect(requests).toHaveLength(2);
  });

  test("plan mode treats git in an unsafe repository as not read-only", async () => {
    const dir = repo();
    git(dir, "config", "diff.external", "anything");
    const result = await gateFor(dir, { isPlanMode: () => true })(bash("git diff"), signal);
    expect(result).toMatchObject({ decision: "deny", source: "rule" });
  });
});
