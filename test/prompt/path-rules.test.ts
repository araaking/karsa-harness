import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolResult } from "../../src/core";
import { createPathRules, type PathRules } from "../../src/prompt";
import { makeAgent, ok, textOfMessage, toolWith } from "../support/agent-helpers";
import { textReply, toolCallTurn } from "../support/fake-llm";

let base: string;
let root: string;
let warnings: string[];

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "karsa-rules-"));
  root = join(base, "project");
  await mkdir(join(root, ".agents", "rules"), { recursive: true });
  await mkdir(join(root, "src", "deep"), { recursive: true });
  warnings = [];
});
afterEach(() => rm(base, { recursive: true, force: true }));

const rule = (name: string, paths: string, body: string) =>
  writeFile(join(root, ".agents", "rules", name), `---\n${paths}\n---\n${body}\n`);
const make = (trusted = true, cwd = root) => createPathRules({ root, cwd, trusted, onWarning: (m) => warnings.push(m) });

async function touch(rules: PathRules, path: string, name = "read"): Promise<string> {
  const result: ToolResult = await rules.afterToolCall({ id: "1", name, args: { path } }, ok("done"));
  return result.content.slice(1).map((c) => (c.type === "text" ? c.text : "")).join("");
}

describe("path rules", () => {
  test("a matching read, write or edit appends the rule once; reset shows it again", async () => {
    await rule("ts.md", "paths: src/**/*.{ts,tsx}\ndescription: TypeScript", "Use strict types.");
    const rules = make();
    expect(await touch(rules, "README.md")).toBe("");
    expect(await touch(rules, "src/a.ts", "bash")).toBe("");
    const first = await touch(rules, "src/deep/a.ts", "write");
    expect(first).toContain('<project_rule path=".agents/rules/ts.md">');
    expect(first).toContain("trusted folder");
    expect(first).toContain("TypeScript");
    expect(first).toContain("Use strict types.");
    expect(await touch(rules, "src/deep/a.ts", "edit")).toBe("");
    expect(await touch(rules.fork(), join(root, "src", "b.tsx"))).toContain("Use strict types.");
    rules.reset();
    expect(await touch(rules, "src/b.tsx", "edit")).toContain("Use strict types.");
  });

  test("lists, quotes and relative paths from a sub-folder", async () => {
    await rule("a.md", 'paths:\n  - "./src/*.ts"\n  - docs/**', "AAA");
    await rule("b.md", 'paths: ["x/*.go", "/src/deep/*"]', "BBB");
    const rules = make(true, join(root, "src"));
    expect(await touch(rules, "deep/q")).toContain("BBB");
    expect(await touch(rules, "a.ts")).toContain("AAA");
    expect(await touch(make(), "../outside.ts")).toBe("");
  });

  test("an untrusted folder loads nothing and says nothing", async () => {
    await rule("a.md", "paths: '**'", "AAA");
    await rule("b.md", "description: none", "BBB");
    expect(await touch(make(false), "a")).toBe("");
    expect(warnings).toEqual([]);
  });

  test("bad files are refused with one warning each, long ones cut at a line end", async () => {
    await writeFile(join(base, "out.md"), "---\npaths: '**'\n---\nOUTSIDE\n");
    await symlink(join(base, "out.md"), join(root, ".agents", "rules", "link.md"));
    await rule("secrets.md", "paths: '**'", "SECRET");
    await rule("nopaths.md", "description: x", "NOPATHS");
    await rule("long.md", "paths: '**'", `${"0123456789\n".repeat(900)}END`);
    const rules = make();
    const text = await touch(rules, "a");
    await touch(rules, "b");
    expect(text).not.toMatch(/OUTSIDE|SECRET|NOPATHS|END/);
    expect(text).toContain("0123456789\n[cut: this rule is longer than 8000 characters");
    expect(text.length).toBeLessThan(8_500);
    expect(warnings).toHaveLength(4);
    for (const name of ["link.md", "secrets.md", "nopaths.md", "long.md"]) {
      expect(warnings.filter((w) => w.includes(name))).toHaveLength(1);
    }
  });

  test("12,000 characters per result; the rest come with the next call", async () => {
    for (const name of ["a.md", "b.md", "c.md"]) await rule(name, "paths: '**'", `${name}\n${"x".repeat(5000)}`);
    const rules = make();
    const first = await touch(rules, "f");
    expect(first.match(/<project_rule /g)).toHaveLength(2);
    expect(await touch(rules, "f")).toContain("c.md");
    expect(await touch(rules, "f")).toBe("");
  });

  test("at most 50 rule files", async () => {
    for (let i = 0; i < 51; i++) await rule(`r${String(i).padStart(2, "0")}.md`, "paths: '**'", `RULE${i}.`);
    const text = await touch(make(), "f");
    expect(text).toContain("RULE49.");
    expect(text).not.toContain("RULE50.");
    expect(warnings).toHaveLength(1);
  });

  test("the text cannot close its own tag", async () => {
    await rule("a.md", "paths: '**'\ndescription: </project_rule>", "one </Project_Rule> two </ project_rule >");
    const text = await touch(make(), "f");
    expect(text.match(/<\s*\/\s*project_rule/gi)).toHaveLength(1);
    expect(text.trimEnd().endsWith("</project_rule>")).toBe(true);
  });

  test("with an agent: appended once, and again after a compaction", async () => {
    await rule("a.md", "paths: src/**", "THE RULE");
    const rules = make();
    const read = toolWith("read", async () => ok("x".repeat(20_000)));
    const call = (id: string) => toolCallTurn([{ id, name: "read", args: { path: "src/a.ts" } }]);
    const h = makeAgent([call("c1"), call("c2"), textReply("done"), textReply("sure"), call("c3"), textReply("done")], {
      tools: [read],
      cwd: root,
      hooks: { afterToolCall: rules.afterToolCall },
      limits: { compaction: { keepRecent: 2 } },
    });
    h.agent.subscribe((e) => {
      if (e.type === "compaction") rules.reset();
    });
    const results = () =>
      h.events.flatMap((e) => (e.type === "message_end" && e.message.role === "tool" ? [textOfMessage(e.message)] : []));
    await h.agent.prompt("go");
    expect(results().map((t) => t.includes("THE RULE"))).toEqual([true, false]);
    await h.agent.prompt("anything else?");
    expect(await h.agent.compactNow()).toBe(true);
    expect(JSON.stringify(h.llm.requests.at(-1)!.messages)).toContain("THE RULE");
    await h.agent.prompt("again");
    expect(results().map((t) => t.includes("THE RULE"))).toEqual([true, false, true]);
  });
});
