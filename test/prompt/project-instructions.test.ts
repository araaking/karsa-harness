import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectInstructionsProvider, MAX_INSTRUCTIONS_CHARS } from "../../src/prompt";

const dirs: string[] = [];
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "karsa-pi-")));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("project instructions provider", () => {
  test("AGENTS.md in cwd", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "be nice");
    const blocks = await createProjectInstructionsProvider({ cwd, trusted: true }).blocks();
    expect(blocks).toEqual([`<project_instructions path="${join(cwd, "AGENTS.md")}">\nbe nice\n</project_instructions>`]);
  });

  test("no file means no block", async () => {
    const cwd = tmp();
    mkdirSync(join(cwd, ".git"));
    expect(await createProjectInstructionsProvider({ cwd, trusted: true }).blocks()).toEqual([]);
  });

  test("walks up to the git root and picks the nearest file", async () => {
    const root = tmp();
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, "AGENTS.md"), "root rules");
    const mid = join(root, "pkg");
    const deep = join(mid, "src");
    mkdirSync(deep, { recursive: true });
    let [b] = await createProjectInstructionsProvider({ cwd: deep, trusted: true }).blocks();
    expect(b).toContain("root rules");
    writeFileSync(join(mid, "AGENTS.md"), "pkg rules");
    [b] = await createProjectInstructionsProvider({ cwd: deep, trusted: true }).blocks();
    expect(b).toContain("pkg rules");
    expect(b).not.toContain("root rules");
  });

  test("does not look above the git root", async () => {
    const outer = tmp();
    writeFileSync(join(outer, "AGENTS.md"), "outer");
    const repo = join(outer, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    expect(await createProjectInstructionsProvider({ cwd: repo, trusted: true }).blocks()).toEqual([]);
  });

  test("without a git root only cwd is checked", async () => {
    const parent = tmp();
    writeFileSync(join(parent, "AGENTS.md"), "parent");
    const child = join(parent, "child");
    mkdirSync(child);
    // Skip when the machine has a git repo above the temp dir.
    const { findGitRoot } = await import("../../src/prompt");
    if (findGitRoot(child) !== undefined) return;
    expect(await createProjectInstructionsProvider({ cwd: child, trusted: true }).blocks()).toEqual([]);
  });

  test("truncates at 40,000 characters with a note", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "x".repeat(MAX_INSTRUCTIONS_CHARS + 500));
    const [b] = await createProjectInstructionsProvider({ cwd, trusted: true }).blocks();
    expect(MAX_INSTRUCTIONS_CHARS).toBe(40_000);
    expect(b).toContain("x".repeat(MAX_INSTRUCTIONS_CHARS));
    expect(b).not.toContain("x".repeat(MAX_INSTRUCTIONS_CHARS + 1));
    expect(b).toContain("[truncated");
  });

  test("exactly 40,000 characters is not truncated", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "y".repeat(MAX_INSTRUCTIONS_CHARS));
    const [b] = await createProjectInstructionsProvider({ cwd, trusted: true }).blocks();
    expect(b).not.toContain("[truncated");
  });

  test("omitting trusted fails closed and symlink AGENTS.md outside root is rejected", async () => {
    const { symlinkSync } = await import("node:fs");
    const cwd = tmp();
    const outside = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "untrusted body");
    expect(await createProjectInstructionsProvider({ cwd }).blocks()).toEqual([]);

    const repo = tmp();
    mkdirSync(join(repo, ".git"));
    writeFileSync(join(outside, "AGENTS.md"), "secret outside");
    try {
      symlinkSync(join(outside, "AGENTS.md"), join(repo, "AGENTS.md"));
    } catch {
      return; // Windows without SeCreateSymbolicLinkPrivilege skips symlink subtest
    }
    expect(await createProjectInstructionsProvider({ cwd: repo, trusted: true }).blocks()).toEqual([]);
  });
});
