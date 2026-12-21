import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandCommand, loadCommands, MAX_COMMAND_CHARS } from "../../src/skills";
import { createCommandRegistry } from "../../src/cli/session/session-commands";
import { registerMarkdownCommands } from "../../src/cli/session/commands";

describe("P1-9 markdown commands loader and expander", () => {
  test("loads user and project commands, validates names/size, and expands placeholders once", () => {
    const root = mkdtempSync(join(tmpdir(), "karsa-cmds-"));
    const userDir = join(root, "user");
    const projDir = join(root, "proj");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(userDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    try {
      writeFileSync(
        join(userDir, "review.md"),
        `---\ndescription: Review a file\nargument-hint: <file>\n---\nReview $1 carefully.\nAll: $ARGUMENTS\nAt: \${@}\nLiteral: !echo nope\n`,
      );
      writeFileSync(join(userDir, "Bad Name.md"), "ignored");
      writeFileSync(join(userDir, "huge.md"), "x".repeat(MAX_COMMAND_CHARS + 10));
      writeFileSync(join(projDir, "deploy.md"), "Deploy $1 to $2");

      const loaded = loadCommands({ user: userDir, project: projDir });
      expect(loaded.defs.map((d) => d.name)).toEqual(["deploy", "review"]);
      expect(loaded.warnings).toHaveLength(2);

      const review = loaded.defs.find((d) => d.name === "review")!;
      expect(review.description).toBe("Review a file");
      expect(review.argumentHint).toBe("<file>");
      // Args are substituted once and never re-expanded; `!echo nope` stays literal.
      const expanded = expandCommand(review, `"$2" second`);
      expect(expanded).toContain("Review $2 carefully.");
      expect(expanded).toContain(`All: "$2" second`);
      expect(expanded).toContain(`At: "$2" second`);
      expect(expanded).toContain("Literal: !echo nope");

      const deploy = loaded.defs.find((d) => d.name === "deploy")!;
      expect(expandCommand(deploy, "app staging")).toBe("Deploy app to staging");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("built-in commands cannot be shadowed by markdown files", () => {
    const root = mkdtempSync(join(tmpdir(), "karsa-cmds-shadow-"));
    try {
      writeFileSync(join(root, "help.md"), "shadowed help");
      const registry = createCommandRegistry();
      registry.register("help", () => ({ handled: true, output: "real help" }), { description: "Help", builtin: true });
      const warnings: string[] = [];
      registerMarkdownCommands(registry, {
        home: root,
        cwd: root,
        projectTrusted: false,
        onWarning: (m) => warnings.push(m),
      });
      // Put under root/commands to test registerMarkdownCommands directly:
      const { mkdirSync } = require("node:fs") as typeof import("node:fs");
      mkdirSync(join(root, "commands"), { recursive: true });
      writeFileSync(join(root, "commands", "help.md"), "shadowed help");
      registerMarkdownCommands(registry, {
        home: root,
        cwd: root,
        projectTrusted: false,
        onWarning: (m) => warnings.push(m),
      });
      expect(warnings.some((w) => w.includes("built-in"))).toBe(true);
      expect(registry.run("help", "")).resolves.toEqual({ handled: true, output: "real help" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
