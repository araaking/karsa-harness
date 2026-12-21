import { describe, expect, test } from "bun:test";
import { createMarkdownStream } from "../../src/cli/ui/markdown";
import { createRenderer } from "../../src/cli/ui/render";
import { stripAnsi } from "../../src/cli/ui/tui";
import { capture } from "./helpers";

function render(source: string, delta: number): string {
  let out = "";
  const md = createMarkdownStream((c) => (out += c));
  for (let i = 0; i < source.length; i += delta) md.write(source.slice(i, i + delta));
  md.flush(true);
  return out;
}

const SIZES = [1, 3, 7, 10_000];
const shown = (source: string): string => {
  const all = new Set(SIZES.map((n) => render(source, n)));
  expect(all.size).toBe(1); // the same output however the text is split into deltas
  return stripAnsi([...all][0]!);
};

describe("markdown stream does not change the text", () => {
  test.each([
    "Tests live in test/**/*.test.ts and src/**/*.ts",
    "Edit __init__.py and use __dirname in the script.",
    "Call f(*args, **kwargs) to forward them.",
    "The var my_var_name and other_name are fine.",
    "Compute 2 * 3 * 4 and a*b*c and x**2 + y**2.",
    "use a | b in a shell",
    "a lone ` backtick and a lone ** pair",
    "match *.ts and *.js, or \\*not\\* this",
    "```foo``` is inline code with fences",
  ])("%s", (source) => {
    const expected = source.startsWith("```") ? "foo is inline code with fences" : source;
    expect(shown(`${source}\n`)).toBe(`${expected}\n`);
  });

  test("real formatting still loses its markers", () => {
    expect(shown("**Bold** and *it* and `a*b` and __two words__ and ***both***\n")).toBe("Bold and it and a*b and two words and both\n");
    expect(shown("| a | b |\n")).toBe("│ a │ b │\n");
    expect(shown("**a `x**y` b** end\n")).toBe("a x**y b end\n");
    expect(shown("**outer *inner* text**\n")).toBe("outer inner text\n");
  });

  test.each([
    ["a fence inside a list item", "1. Install:\n   ```bash\n   npm i\n   ```\n2. Run **it** now\n", "1. Install:\n   ╭─ bash\n   │ npm i\n   ╰─\n2. Run it now\n"],
    ["a fence on a bullet line", "- ```\n  x\n  ```\n**b**\n", "• ╭─\n  │ x\n  ╰─\nb\n"],
    ["a longer fence around a shorter one", "````md\n```js\n````\nafter **bold**\n", "╭─ md\n│ ```js\n╰─\nafter bold\n"],
    ["a tilde fence", "~~~\ncode *here*\n```\n~~~\nafter\n", "╭─\n│ code *here*\n│ ```\n╰─\nafter\n"],
    ["a closing fence at the very end", "```\nx\n```", "╭─\n│ x\n╰─\n"],
  ])("%s", (_name, source, expected) => {
    expect(shown(source)).toBe(expected);
  });

  test("plain text streams before the line ends; only the unresolved tail waits", () => {
    let out = "";
    const md = createMarkdownStream((c) => (out += c));
    md.write("see the docs ");
    expect(out).toBe("see the docs ");
    md.write("**now");
    expect(out).toBe("see the docs ");
    md.write("** please");
    expect(stripAnsi(out)).toBe("see the docs now please");
  });

  test("a delimiter that is never closed is printed once the held text grows long", () => {
    let out = "";
    const md = createMarkdownStream((c) => (out += c));
    md.write("a **b");
    for (let i = 0; i < 500; i++) md.write(" more text");
    expect(out.startsWith("a **b more text")).toBe(true);
  });

  test("200 KB of mixed Markdown in 20-character deltas stays fast", () => {
    const block = "## Title\n\nSome **bold** and *it* with `code`, a_b and x * y.\n\n- item\n\n```ts\nconst a = 1;\n```\n\n| a | b |\n\n";
    const source = block.repeat(Math.ceil((200 * 1024) / block.length));
    render(source, 20);
    const started = performance.now();
    render(source, 20);
    expect(performance.now() - started).toBeLessThan(150);
  });
});

describe("markdown stream drops terminal controls", () => {
  const evil = "a\x1b]52;c;ZXZpbA==\x07b\x1b]0;title\x1b\\c\x1b[1A\x1b[2Kd\x9b2Je\x9d0;t\x07f\rg\x00h\tj";

  test.each(SIZES)("sequences split into deltas of %d", (size) => {
    const out = render(evil, size);
    expect(out).toBe("abcdefgh\tj\n");
  });

  test("our own colour codes survive", () => {
    expect(render("**x**\x1b[31m\n", 1)).toBe("\x1b[1mx\x1b[0m\n");
  });

  test("an unterminated string sequence does not swallow the next lines", () => {
    expect(render("\x1b]0;never closed\nvisible\n", 4)).toBe("visible\n");
  });
});

describe("renderer state between answers", () => {
  test.each(["agent_end", "tool row"])("a code block left open does not carry over after %s", (how) => {
    const out = capture();
    const r = createRenderer({ text: out, info: capture(), color: true, pretty: true, describe: () => undefined, costOf: () => 0, maxTurns: 5, now: () => 0 });
    const delta = (text: string) => r.listener({ type: "message_update", message: { role: "assistant", content: [] }, delta: { type: "text_delta", text } });
    delta("```js\nconst a = 1;\n");
    if (how === "agent_end") r.listener({ type: "agent_end", stopReason: "cancelled" });
    else r.listener({ type: "tool_execution_start", toolCallId: "c", toolName: "read", args: {} });
    const before = out.text().length;
    delta("All **good** now.\n");
    r.dispose?.();
    expect(stripAnsi(out.text().slice(before))).toBe("All good now.\n");
  });
});
