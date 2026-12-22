import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProjectInstructionsProvider, findProjectInstructions, MAX_INSTRUCTIONS_CHARS, projectInstructionFiles } from "../../src/prompt";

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

  test("a file over 40,000 characters without headings keeps its head and says where the rest is", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "x".repeat(MAX_INSTRUCTIONS_CHARS + 500));
    const [b] = await createProjectInstructionsProvider({ cwd, trusted: true }).blocks();
    expect(MAX_INSTRUCTIONS_CHARS).toBe(40_000);
    expect(b).toContain("x".repeat(MAX_INSTRUCTIONS_CHARS / 2));
    expect(b!.length).toBeLessThan(MAX_INSTRUCTIONS_CHARS);
    expect(b).toContain('rest of "(start of file)" (AGENTS.md:');
    expect(b).toContain("`read` tool");
  });

  test("exactly 40,000 characters is not truncated", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "AGENTS.md"), "y".repeat(MAX_INSTRUCTIONS_CHARS));
    const [b] = await createProjectInstructionsProvider({ cwd, trusted: true }).blocks();
    expect(b).not.toContain("did not fit");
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

const provide = async (cwd: string, options: { files?: string[]; maxChars?: number } = {}) =>
  (await createProjectInstructionsProvider({ cwd, trusted: true, ...options }).blocks())[0];

describe("file names and imports", () => {
  test("the first existing name of the list wins in a folder", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "CLAUDE.md"), "claude rules");
    expect(await provide(cwd)).toContain("claude rules");
    writeFileSync(join(cwd, "AGENTS.md"), "agent rules");
    expect(await provide(cwd)).not.toContain("claude rules");
    expect(await provide(cwd, { files: ["CLAUDE.md"] })).toContain("claude rules");
  });

  test("an @file.md line imports one level, once, only from inside the project and never a secret", async () => {
    const cwd = tmp();
    const outside = tmp();
    mkdirSync(join(cwd, ".git"));
    mkdirSync(join(cwd, "docs"));
    writeFileSync(join(outside, "out.md"), "OUTSIDE");
    writeFileSync(join(cwd, "docs", "a.md"), "A rules\n@b.md");
    writeFileSync(join(cwd, "docs", "b.md"), "NESTED");
    writeFileSync(join(cwd, "credentials.md"), "SECRET");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(outside, "out.md"), join(cwd, "link.md"));
    writeFileSync(
      join(cwd, "CLAUDE.md"),
      `@docs/a.md\n@docs/a.md\n@link.md\n@../${join(outside, "out.md")}\n@credentials.md\nsee @docs/b.md inline\n`,
    );
    const block = await provide(cwd);
    expect(block!.split("A rules")).toHaveLength(2);
    expect(block).toContain("@b.md");
    for (const hidden of ["NESTED", "OUTSIDE", "SECRET"]) expect(block).not.toContain(hidden);
  });

  test("a large imported file is counted in the budget", async () => {
    const cwd = tmp();
    writeFileSync(join(cwd, "BIG.md"), `# Intro\nhello\n## Table\n${"row\n".repeat(500)}`);
    writeFileSync(join(cwd, "CLAUDE.md"), "@BIG.md");
    const block = await provide(cwd, { maxChars: 1000 });
    expect(block!.length).toBeLessThan(1200);
    expect(block).toContain("- Table (BIG.md:3)");
  });
});

describe("over the budget", () => {
  test("a 75,000-character file keeps its last rule sections and names every section left out", async () => {
    const cwd = tmp();
    const table = (name: string, chars: number) => `## ${name}\n${"| a long reference row |\n".repeat(Math.ceil(chars / 25))}`;
    const file = [
      "# PROJECT\nintro line",
      table("STRUCTURE", 22_000),
      table("WHERE TO LOOK", 25_000),
      table("LIBRARIES", 9_000),
      "```\n## not a heading\n```",
      table("ARCHITECTURE DEEP DIVE", 18_000),
      `## GIT OPERATIONS\nNEVER push to main.\n${"- a git rule\n".repeat(200)}`,
      "## BOUNDARIES\nDo nothing beyond the task.",
    ].join("\n");
    expect(file.length).toBeGreaterThan(75_000);
    writeFileSync(join(cwd, "AGENTS.md"), file);
    const block = (await provide(cwd))!;
    expect(block.length).toBeLessThan(MAX_INSTRUCTIONS_CHARS + 200);
    expect(block).toContain("intro line");
    expect(block).toContain("NEVER push to main.");
    expect(block).toContain("Do nothing beyond the task.");
    expect(block).not.toContain("- not a heading");
    const lineOf = (heading: string) => file.split("\n").indexOf(`## ${heading}`) + 1;
    for (const name of ["STRUCTURE", "WHERE TO LOOK"]) {
      expect(block).toContain(`- ${name} (AGENTS.md:${lineOf(name)})`);
    }
    for (const name of ["LIBRARIES", "ARCHITECTURE DEEP DIVE"]) {
      expect(block.includes(`## ${name}`) || block.includes(`- ${name} (AGENTS.md:${lineOf(name)})`)).toBe(true);
    }
    expect(block.indexOf("## GIT OPERATIONS")).toBeLessThan(block.indexOf("## BOUNDARIES"));
  });
});

describe("the files behind the instructions", () => {
  test("names the loaded file, what it imports (made or not) and where links lead", () => {
    const root = tmp();
    mkdirSync(join(root, ".git"));
    mkdirSync(join(root, "docs"));
    writeFileSync(join(root, "docs", "real.md"), "@rules.md\n@later.md\n```\n@fenced.md\n```\n");
    writeFileSync(join(root, "docs", "rules.md"), "x");
    symlinkSync(join(root, "docs", "real.md"), join(root, "AGENTS.md"));
    const files = projectInstructionFiles(root);
    // Imports resolve from the folder the instruction file is found in, not from a link's target.
    expect(files).toContain(join(root, "AGENTS.md"));
    expect(files).toContain(join(root, "docs", "real.md"));
    expect(files).toContain(join(root, "rules.md"));
    expect(files).toContain(join(root, "later.md"));
    expect(files).not.toContain(join(root, "fenced.md"));
  });

  test("none without an instruction file", () => {
    const root = tmp();
    mkdirSync(join(root, ".git"));
    expect(projectInstructionFiles(root)).toEqual([]);
  });

  test("a git-managed home does not lend its instructions to a sub-folder", async () => {
    const home = tmp();
    mkdirSync(join(home, ".git"));
    writeFileSync(join(home, "AGENTS.md"), "home rules");
    const sub = join(home, "Downloads");
    mkdirSync(sub);
    const blocks = (cwd: string) => createProjectInstructionsProvider({ cwd, trusted: true, homedir: home }).blocks();
    expect(await blocks(sub)).toEqual([]);
    expect((await blocks(home))[0]).toContain("home rules");
    expect(findProjectInstructions(sub, undefined, home)).toBeUndefined();
  });
});
