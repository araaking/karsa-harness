import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEnvironmentProvider, findGitRoot, findTrustRoot } from "../../src/prompt";

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "karsa-env-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const fixedNow = () => new Date(2026, 11, 9, 12, 0, 0);

describe("environment provider", () => {
  test("one block with cwd, os, shell and date", async () => {
    const cwd = tmp();
    const blocks = await createEnvironmentProvider({ cwd, shell: "C:\\bash.exe", now: fixedNow, platform: "win32" }).blocks();
    expect(blocks).toHaveLength(1);
    const b = blocks[0]!;
    expect(b.startsWith("<environment>\n")).toBe(true);
    expect(b.endsWith("\n</environment>")).toBe(true);
    expect(b).toContain(`cwd: ${cwd}`);
    expect(b).toContain("os: Windows");
    expect(b).toContain("shell: C:\\bash.exe");
    expect(b).toContain("date: 2026-12-09");
  });

  test("no git root line outside a work tree", async () => {
    const cwd = tmp();
    // The temp dir normally has no git ancestor; skip the assertion if the machine is unusual.
    if (findGitRoot(cwd) !== undefined) return;
    const [b] = await createEnvironmentProvider({ cwd, now: fixedNow }).blocks();
    expect(b).not.toContain("git_root");
    expect(b).toContain("shell: unknown");
  });

  test("finds the git root from a nested folder", async () => {
    const root = tmp();
    mkdirSync(join(root, ".git"));
    const nested = join(root, "a", "b");
    mkdirSync(nested, { recursive: true });
    expect(findGitRoot(nested)).toBe(root);
    const [b] = await createEnvironmentProvider({ cwd: nested, now: fixedNow }).blocks();
    expect(b).toContain(`git_root: ${root}`);
  });

  test("a .git file (worktree) counts", () => {
    const root = tmp();
    writeFileSync(join(root, ".git"), "gitdir: elsewhere");
    expect(findGitRoot(root)).toBe(root);
  });
});

describe("trust root (IMP-29)", () => {
  test("a git-managed home is the root of nothing but itself", () => {
    const home = tmp();
    mkdirSync(join(home, ".git"));
    const download = join(home, "Downloads", "x");
    mkdirSync(download, { recursive: true });
    expect(findTrustRoot(download, home)).toBe(download);
    expect(findTrustRoot(home, home)).toBe(home);
  });

  test("a project inside it keeps its own git root", () => {
    const home = tmp();
    mkdirSync(join(home, ".git"));
    const project = join(home, "code", "p");
    mkdirSync(join(project, ".git"), { recursive: true });
    mkdirSync(join(project, "src"));
    expect(findTrustRoot(join(project, "src"), home)).toBe(project);
  });

  test("a git root elsewhere and a folder without git are as before", () => {
    const home = tmp();
    const root = tmp();
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "a"));
    expect(findTrustRoot(join(root, "a"), home)).toBe(root);
    const plain = tmp();
    if (findGitRoot(plain) === undefined) expect(findTrustRoot(plain, home)).toBe(plain);
  });

  test("a linked spelling of home is still home", () => {
    const home = tmp();
    mkdirSync(join(home, ".git"));
    mkdirSync(join(home, "x"));
    const alias = join(tmp(), "alias");
    symlinkSync(home, alias, "junction");
    expect(findTrustRoot(join(home, "x"), alias)).toBe(join(home, "x"));
  });
});
