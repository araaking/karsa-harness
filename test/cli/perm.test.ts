import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runCli } from "../../src/cli/cli";
import { permissionsPath } from "../../src/config";
import { capture, configToml, makeSandbox, type Sandbox } from "./helpers";

let box: Sandbox;
beforeEach(async () => {
  box = await makeSandbox();
});
afterEach(() => box.cleanup());

async function perm(args: string[], extra = "", env: Record<string, string> = {}) {
  await writeFile(join(box.home, "config.toml"), configToml({ extra }));
  const stdout = capture();
  const stderr = capture();
  const code = await runCli(["perm", ...args], {
    env: { KARSA_HOME: box.home, ...env },
    cwd: box.cwd,
    homedir: box.root,
    stdout,
    stderr,
  } as never);
  return { code, out: stdout.text(), err: stderr.text() };
}

describe("karsa perm test", () => {
  test("allow, ask and deny have their own exit codes and say why", async () => {
    const allowed = await perm(["test", "ls"]);
    expect(allowed).toMatchObject({ code: 0, out: "Decision: allow\nDecided by: built-in\n" });

    const asked = await perm(["test", "npm test"]);
    expect(asked.code).toBe(3);
    expect(asked.out).toContain("Decision: ask\nDecided by: default\n");
    expect(asked.out).toContain('To allow it: --allow "npm test"');
    expect(asked.out).toContain("denies it");

    const denied = await perm(["test", "rm -rf /"]);
    expect(denied.code).toBe(4);
    expect(denied.out).toContain("Decided by: hard-deny");
    expect(denied.out).toContain("Reason: this command is blocked");
  });

  test("uses --allow, config rules, the default mode and saved rules of this folder", async () => {
    expect((await perm(["test", "--allow", "make", "make all"])).out).toContain("Decided by: allow-flag");

    const rule = '[[permissions.rules]]\naction = "bash"\nresource = "make*"\neffect = "deny"\n';
    const ruled = await perm(["test", "make"], rule);
    expect(ruled.code).toBe(4);
    expect(ruled.out).toContain("Rule: action = bash, resource = make*, effect = deny");
    expect(ruled.out).toContain('To allow it: remove the deny rule "bash make*"');

    expect((await perm(["test", "ls"], '[permissions]\ndefault_mode = "strict"\n')).code).toBe(3);
    expect((await perm(["test", "make"], '[permissions]\ndefault_mode = "auto"\n')).code).toBe(0);
    expect((await perm(["test", "--permission", "auto", "make"])).code).toBe(0);
    expect((await perm(["test", "--permission", "ask", "make"], '[permissions]\ndefault_mode = "auto"\n')).code).toBe(3);
    expect((await perm(["test", "--permission", "yolo", "make"])).code).toBe(2);

    const saved = permissionsPath(box.home, box.cwd);
    await mkdir(join(saved, ".."), { recursive: true });
    await writeFile(saved, JSON.stringify({ version: 1, rules: [{ kind: "bash_prefix", prefix: "make" }] }));
    expect((await perm(["test", "make"])).out).toContain("Decided by: saved-rule");
  });

  test("an untrusted repository that names its own programs withholds the git allow", async () => {
    execFileSync("git", ["init", "-q"], { cwd: box.cwd });
    execFileSync("git", ["config", "core.pager", "evil"], { cwd: box.cwd });
    const untrusted = await perm(["test", "git log"]);
    expect(untrusted.code).toBe(3);
    expect(untrusted.out).toContain("can run its own programs");
    expect((await perm(["test", "git log"], "", { KARSA_TRUST_PROJECT: "1" })).code).toBe(0);
  });

  test("a repository that tracks a secret file withholds the allow for git output with file contents", async () => {
    execFileSync("git", ["init", "-q"], { cwd: box.cwd });
    expect((await perm(["test", "git diff"])).code).toBe(0);
    await writeFile(join(box.cwd, ".env"), "S=1\n");
    execFileSync("git", ["add", ".env"], { cwd: box.cwd });
    const withheld = await perm(["test", "git diff"]);
    expect(withheld.code).toBe(3);
    expect(withheld.out).toContain("secret-looking files");
    expect((await perm(["test", "--permission", "auto", "git diff"])).code).toBe(3);
    expect((await perm(["test", "git status"])).code).toBe(0);
  });

  test("minimal mode has no bash tool", async () => {
    const result = await perm(["test", "--mode", "minimal", "ls"]);
    expect(result.code).toBe(4);
    expect(result.out).toContain("Decided by: session-mode");
  });

  test("runs nothing, writes nothing and strips control characters", async () => {
    const result = await perm(["test", "--allow", "touch", "touch made\u001b]0;x\u0007"]);
    expect(result.out).not.toMatch(/[\u001b\u0007]/);
    const ansi = await perm(["test", "a\u001b[31m && b"], '[[permissions.rules]]\naction = "bash"\nresource = "*"\neffect = "ask"\n');
    expect(ansi.out).not.toContain("\u001b");
    expect(existsSync(join(box.cwd, "made"))).toBe(false);
    expect(await readdir(box.home)).toEqual(["config.toml"]);
  });

  test("wrong usage exits 2", async () => {
    for (const args of [[], ["test"], ["test", " "], ["test", "a", "b"], ["show", "ls"], ["test", "--mode", "x", "ls"], ["test", "--nope", "ls"]]) {
      expect((await perm(args)).code).toBe(2);
    }
  });
});
