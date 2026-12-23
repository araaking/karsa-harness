import { describe, expect, test } from "bun:test";
import { checkSkillText, parseFrontmatter } from "../../src/skills";

const fm = (lines: string[]) => parseFrontmatter(["---", ...lines, "---", "Body.", ""].join("\n"));

describe("parseFrontmatter: single-line values (unchanged)", () => {
  test("plain, quoted and list values", () => {
    const r = fm(["name: a", 'description: "Quoted: yes"', "platforms:", "  - linux", "  - macos"]);
    expect(r?.meta).toEqual({ name: "a", description: "Quoted: yes", platforms: "linux, macos" });
    expect(r?.body).toBe("Body.\n");
  });
});

describe("parseFrontmatter: block scalars (BUG-36)", () => {
  test("folded `>` joins lines with spaces and keeps the next key", () => {
    const r = fm(["name: pdf-tools", "description: >", "  Work with PDF files:", "  merge, split and", "  extract text.", "license: MIT"]);
    expect(r?.meta.description).toBe("Work with PDF files: merge, split and extract text.");
    expect(r?.meta.name).toBe("pdf-tools");
    expect(r?.meta.license).toBe("MIT");
  });

  test("folded `>-` strips and `>` clip both give no trailing newline in the stored value", () => {
    expect(fm(["description: >-", "  one", "  two"])?.meta.description).toBe("one two");
    expect(fm(["description: >", "  one", "  two", ""])?.meta.description).toBe("one two");
  });

  test("folded: a blank line is a line break, more-indented lines keep theirs", () => {
    expect(fm(["description: >", "  para one", "  continues", "", "  para two"])?.meta.description).toBe("para one continues\npara two");
    expect(fm(["description: >", "  intro", "    code line", "  outro"])?.meta.description).toBe("intro\n  code line\noutro");
  });

  test("literal `|` and `|-` keep the line breaks", () => {
    expect(fm(["description: |", "  line one", "  line two"])?.meta.description).toBe("line one\nline two");
    expect(fm(["description: |-", "  line one", "", "  line three"])?.meta.description).toBe("line one\n\nline three");
  });

  test("keep chomping `|+` keeps the trailing newlines", () => {
    expect(fm(["description: |+", "  a", "", "other: x"])?.meta.description).toBe("a\n\n");
  });

  test("an indentation indicator and a trailing comment are accepted", () => {
    expect(fm(["description: >2 # note", "  deeper", "  text"])?.meta.description).toBe("deeper text");
    expect(fm(["description: |1", "   a", "   b"])?.meta.description).toBe("  a\n  b");
  });

  test("the block ends at the first unindented line, also the closing ---", () => {
    const r = fm(["description: |", "  only this", "name: after"]);
    expect(r?.meta).toEqual({ description: "only this", name: "after" });
    expect(r?.body).toBe("Body.\n");
  });

  test("CRLF files work", () => {
    const r = parseFrontmatter("---\r\nname: a\r\ndescription: >\r\n  one\r\n  two\r\n---\r\nBody\r\n");
    expect(r?.meta).toEqual({ name: "a", description: "one two" });
  });

  test("a block scalar is not entered from a quoted or inline value", () => {
    expect(fm(['description: ">"'])?.meta.description).toBe(">");
    expect(fm(["description: > not a scalar"])?.meta.description).toBe("> not a scalar");
  });

  test("an empty block scalar gives an empty value", () => {
    expect(fm(["description: >", "name: a"])?.meta).toEqual({ description: "", name: "a" });
  });
});

describe("checkSkillText with block scalars", () => {
  test("a folded description becomes the skill description", () => {
    const text = "---\nname: pdf-tools\ndescription: >\n  Work with PDFs.\n  Use when asked to merge them.\n---\nSteps.\n";
    expect(checkSkillText(text, "pdf-tools")).toEqual({ ok: true, name: "pdf-tools", description: "Work with PDFs. Use when asked to merge them." });
  });

  test("a block scalar with no text is a missing description, not the indicator `>`", () => {
    const r = checkSkillText("---\nname: x\ndescription: >\n---\nSteps.\n", "x");
    expect(r).toEqual({ ok: false, error: 'the frontmatter needs a "description".' });
  });
});

describe("skills index with a folded description (BUG-36)", () => {
  test("the listed description is the text, not `>`", async () => {
    const { makeSkillSandbox, putSkill } = await import("./helpers");
    const sb = await makeSkillSandbox();
    try {
      await putSkill(sb.user, "pdf-tools", {
        text: "---\nname: pdf-tools\ndescription: >\n  Work with PDF files.\n  Use for merging.\n---\nSteps.\n",
      });
      const skills = await sb.skills.list();
      expect(skills.map((s) => s.description)).toEqual(["Work with PDF files. Use for merging."]);
      const index = await sb.skills.tools.find((t) => t.name === "skills_list")!.execute("i", {});
      expect(JSON.stringify(index)).toContain("pdf-tools: Work with PDF files. Use for merging.");
    } finally {
      await sb.cleanup();
    }
  });
});

describe("parseFrontmatter: strict is an option", () => {
  const text = ["---", "name: a", "  indented: x", "two words: y", "name: b", "---", "Body.", ""].join("\n");

  test("by default unread lines are ignored, as skills, commands and rules expect", () => {
    const r = parseFrontmatter(text);
    expect(r?.meta).toEqual({ name: "b" });
    expect(r?.body).toBe("Body.\n");
    expect(r?.error).toBeUndefined();
    expect(parseFrontmatter("---\nname: a\n")).toBeUndefined();
  });

  test("strict names the first line it cannot read", () => {
    expect(parseFrontmatter(text, { strict: true })?.error).toContain("line 3");
    expect(parseFrontmatter("---\nname: a\n", { strict: true })?.error).toContain("never closed");
    expect(parseFrontmatter("plain text\n", { strict: true })).toBeUndefined();
    expect(parseFrontmatter("---\nname: a\n# note\n\n---\n", { strict: true })?.error).toBeUndefined();
  });
});
