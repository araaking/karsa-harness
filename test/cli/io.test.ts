import { describe, expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createLineReader, createPrompter } from "../../src/cli/ui/io";
import { capture, scriptedStdin } from "./helpers";

describe("line reader", () => {
  test("print returns to the line start and clears it before writing", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const out = Object.assign(new PassThrough(), { isTTY: true });
    let text = "";
    out.on("data", (c) => (text += String(c)));
    const reader = createLineReader(stdin, out as never);
    const pending = reader.readLine("> ");
    reader.print("notice", capture());
    expect(text).toContain("\r\x1b[Knotice\n");
    reader.close();
    await pending;
  });

  test("a numbered list shows provider choices without their control sequences", async () => {
    const out = capture();
    const prompter = createPrompter(scriptedStdin(["1"]), out);
    const picked = await prompter.pick("Model?", ["m\x1b]0;owned\x07-1", "m-2"], "m-2");
    prompter.close();
    expect(out.text()).toContain("1. m-1");
    expect(out.text()).not.toContain("\x1b");
    expect(picked).toBe("m\x1b]0;owned\x07-1");
  });
});
