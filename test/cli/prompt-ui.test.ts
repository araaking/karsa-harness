import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createPrompter } from "../../src/cli/io";
import { PromptCancelledError, parseKeyChunk, renderBanner, renderStep } from "../../src/cli/prompt-ui";
import type { InStream, OutStream } from "../../src/cli/deps";

function makeTtyPair() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    rawCalls: boolean[];
    setRawMode(mode: boolean): void;
  };
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.rawCalls = [];
  stdin.setRawMode = (mode: boolean) => {
    stdin.isRaw = mode;
    stdin.rawCalls.push(mode);
  };

  let out = "";
  const stdout = new PassThrough() as PassThrough & { isTTY: boolean };
  stdout.isTTY = true;
  stdout.on("data", (chunk: Buffer) => {
    out += chunk.toString("utf8");
  });
  return { stdin: stdin as unknown as InStream & typeof stdin, stdout: stdout as unknown as OutStream, text: () => out };
}

function makePipePair(lines: string[]) {
  const stdin = new PassThrough();
  for (const line of lines) stdin.write(`${line}\n`);
  stdin.end();
  let out = "";
  const stdout: OutStream = {
    isTTY: false,
    write(chunk: string) {
      out += chunk;
    },
  };
  return { stdin, stdout, text: () => out };
}

describe("prompt-ui helpers", () => {
  test("parseKeyChunk parses batched arrows, app-cursor arrows, enter, backspace, ctrl-c and skips unknown CSI", () => {
    expect(parseKeyChunk("\x1b[B\x1bOB\x1b[A\x1bOA\x1b[200~a\x7f\r\x03")).toEqual([
      { type: "down" },
      { type: "down" },
      { type: "up" },
      { type: "up" },
      { type: "char", ch: "a" },
      { type: "backspace" },
      { type: "enter" },
      { type: "ctrl_c" },
    ]);
  });

  test("renderBanner and renderStep work with and without color", () => {
    const plain = renderBanner("Karsa Setup", "Safe keys", false);
    expect(plain).toContain("Karsa Setup");
    expect(plain).toContain("Safe keys");
    expect(plain).not.toContain("\x1b[");
    expect(renderStep(1, 3, "Memory", false)).toContain("Step 1/3 · Memory");
  });
});

describe("createPrompter interactive TTY mode", () => {
  test("choose uses arrow keys, collapses to a single checkmark line, and restores raw mode + cursor", async () => {
    const tty = makeTtyPair();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const pending = prompter.choose("Memory provider?", ["ingatan", "mcp", "none"], "ingatan", {
      ingatan: "Local shared memory",
      mcp: "Generic MCP server",
      none: "No memory",
    });
    tty.stdin.write("\x1b[B\x1b[B\r");
    expect(await pending).toBe("none");
    prompter.close();

    expect(tty.stdin.rawCalls).toEqual([true, false]);
    expect(tty.text()).toContain("✓ Memory provider: none");
    expect(tty.text()).toContain("Local shared memory");
    expect(tty.text()).toContain("\x1b[?25h");
  });

  test("short pick accepts a single digit jump immediately", async () => {
    const tty = makeTtyPair();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const pending = prompter.pick("Provider?", ["anthropic", "openai", "vercel"], "anthropic");
    tty.stdin.write("3");
    expect(await pending).toBe("vercel");
    prompter.close();
    expect(tty.text()).toContain("✓ Provider: vercel");
  });

  test("long pick (>8 items) supports live type-to-filter search", async () => {
    const tty = makeTtyPair();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const models = [
      "anthropic/claude-1",
      "anthropic/claude-2",
      "openai/gpt-1",
      "openai/gpt-2",
      "openai/gpt-3",
      "deepseek/v4",
      "moonshotai/kimi-k3",
      "zai/glm-5.3",
      "amazon/ergo-1.0",
    ];
    const pending = prompter.pick("Model?", models, models[0]!);
    tty.stdin.write("glm");
    await new Promise((r) => setTimeout(r, 10));
    expect(tty.text()).toContain("Filter: glm");
    tty.stdin.write("5.3");
    await new Promise((r) => setTimeout(r, 10));
    expect(tty.text()).toContain("Filter: glm5.3");
    tty.stdin.write("\r");
    // "glm5.3" doesn't match "glm-5.3", so backspace back to "glm" first — check digits didn't jump!
    expect(tty.text()).toContain("(no matching options)");
    tty.stdin.write("\x7f\x7f\x7f\r");
    expect(await pending).toBe("zai/glm-5.3");
    prompter.close();
    expect(tty.text()).toContain("✓ Model: zai/glm-5.3");
  });

  test("Ctrl+C restores cursor and raw mode and rejects with PromptCancelledError", async () => {
    const tty = makeTtyPair();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const pending = prompter.choose("Memory?", ["a", "b"], "a");
    tty.stdin.write("\x03");
    await expect(pending).rejects.toBeInstanceOf(PromptCancelledError);
    prompter.close();
    expect(tty.stdin.rawCalls).toEqual([true, false]);
    expect(tty.text()).toContain("\x1b[?25h");
  });

  test("input -> pick -> input transitions cleanly without losing input", async () => {
    const tty = makeTtyPair();
    const prompter = createPrompter(tty.stdin, tty.stdout, { color: false });
    const p1 = prompter.input("First?");
    tty.stdin.write("hello\n");
    expect(await p1).toBe("hello");

    const p2 = prompter.pick("Pick?", ["one", "two"], "one");
    tty.stdin.write("\x1b[B\r");
    expect(await p2).toBe("two");

    const p3 = prompter.input("Second?");
    tty.stdin.write("world\n");
    expect(await p3).toBe("world");
    prompter.close();
  });
});

describe("createPrompter non-TTY fallback", () => {
  test("choose prints a numbered list with descriptions and accepts numbers or names", async () => {
    const byNum = makePipePair(["3"]);
    const p1 = createPrompter(byNum.stdin, byNum.stdout, { color: false });
    expect(await p1.choose("Memory provider?", ["a", "b", "c"], "a", { a: "desc A", b: "desc B", c: "desc C" })).toBe("c");
    p1.close();
    expect(byNum.text()).toContain("1. a — desc A (default)");
    expect(byNum.text()).toContain("3. c — desc C");

    const byName = makePipePair(["b"]);
    const p2 = createPrompter(byName.stdin, byName.stdout, { color: false });
    expect(await p2.choose("Memory provider?", ["a", "b", "c"], "a")).toBe("b");
    p2.close();
  });
});
