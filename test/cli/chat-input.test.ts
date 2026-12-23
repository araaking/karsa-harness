import { describe, expect, test } from "bun:test";
import { readChatLine, type ChatInputOptions, type ComposerScreen, type SlashMenuItem } from "../../src/cli/ui/chat-input";
import { createKeyReader, type Key } from "../../src/cli/ui/keys";
import { delivered, fakeTty } from "./tty";
import { waitFor } from "./helpers";

const PASTE = (text: string) => `\x1b[200~${text}\x1b[201~`;

function composer(extra: Partial<ChatInputOptions> = {}, columns = 80) {
  const tty = fakeTty(columns);
  const history: string[] = extra.history ?? [];
  const open = () =>
    readChatLine({
      stdin: tty.stdin,
      stdout: tty.stdout,
      prompt: "> ",
      color: false,
      getSlashItems: () => [],
      onInterrupt: () => {},
      ...extra,
      history,
    });
  return { tty, history, open };
}

/** Writes each chunk as its own delivery and returns what the composer submitted. */
async function type(chunks: string[], extra: Partial<ChatInputOptions> = {}): Promise<string | undefined> {
  const { tty, open } = composer(extra);
  const pending = open();
  for (const chunk of chunks) {
    tty.stdin.write(chunk);
    await delivered();
  }
  return pending;
}

function collect() {
  const keys: Key[] = [];
  const reader = createKeyReader((k) => keys.push(...k));
  return { keys, reader };
}

describe("key reader", () => {
  test("a bracketed paste split at every position is one paste with plain newlines", () => {
    const input = PASTE("a\r\nb\rc\x1b[31md");
    for (let cut = 1; cut < input.length; cut++) {
      const { keys, reader } = collect();
      reader.push(input.slice(0, cut));
      reader.push(input.slice(cut));
      reader.dispose();
      expect(keys).toEqual([{ type: "paste", text: "a\nb\ncd" }]);
    }
  });

  test("a split arrow is one arrow, and a lone escape counts after a moment", async () => {
    const { keys, reader } = collect();
    reader.push("\x1b");
    reader.push("[B");
    expect(keys).toEqual([{ type: "down" }]);
    keys.length = 0;
    reader.push("\x1b[");
    reader.push("1;5D");
    expect(keys).toEqual([{ type: "word_left" }]);
    keys.length = 0;
    reader.push("\x1b");
    await waitFor(() => keys.length > 0, "the escape key");
    expect(keys).toEqual([{ type: "esc" }]);
  });

  test("without bracketed paste, an enter followed by text is a paste", () => {
    const { keys, reader } = collect();
    reader.push("first\rsecond\r");
    reader.push("typed\r");
    expect(keys).toEqual([{ type: "paste", text: "first\nsecond\n" }, { type: "text", text: "typed" }, { type: "enter" }]);
  });

  test("a paste whose end marker never comes is still delivered", async () => {
    const { keys, reader } = collect();
    reader.push("\x1b[200~half a pas");
    await waitFor(() => keys.length > 0, "the paste", 3000);
    expect(keys).toEqual([{ type: "paste", text: "half a pas" }]);
  });
});

describe("composer paste", () => {
  test("bracketed paste is switched on and off, and every pasted line is sent", async () => {
    const { tty, open } = composer();
    const pending = open();
    expect(tty.text()).toContain("\x1b[?2004h");
    const paste = PASTE("Fix this:\rTypeError\r    at foo\r");
    tty.stdin.write(paste.slice(0, 9));
    await delivered();
    tty.stdin.write(paste.slice(9));
    await delivered();
    tty.stdin.write("\r");
    expect(await pending).toBe("Fix this:\nTypeError\n    at foo\n");
    expect(tty.text()).toContain("\x1b[?2004l");
  });

  test("an unbracketed multi-line chunk is not submitted line by line", async () => {
    expect(await type(["one\rtwo\rthree\r", "\r"])).toBe("one\ntwo\nthree\n");
  });

  test("a long paste shows a placeholder, is sent in full, and is deleted as one unit", async () => {
    const long = Array.from({ length: 61 }, (_, i) => `line ${i}`).join("\n");
    const { tty, open, history } = composer();
    const pending = open();
    tty.stdin.write("see ");
    await delivered();
    tty.stdin.write(PASTE(long));
    await delivered();
    expect(tty.text()).toContain("[pasted text #1, 61 lines]");
    expect(tty.text()).not.toContain("line 30");
    tty.stdin.write("\r");
    expect(await pending).toBe(`see ${long}`);
    expect(history).toEqual([`see ${long}`]);

    expect(await type(["a", PASTE(long), "\x7f", "b\r"])).toBe("ab");
  });

  test("abort and end of input resolve undefined and restore the terminal", async () => {
    const abort = new AbortController();
    const first = composer({ signal: abort.signal });
    const pending = first.open();
    abort.abort();
    expect(await pending).toBeUndefined();
    expect(first.tty.stdin.isRaw).toBe(false);
    expect(first.tty.text()).toContain("\x1b[?2004l");

    const second = composer();
    const other = second.open();
    second.tty.stdin.write("half");
    await delivered();
    second.tty.stdin.end();
    expect(await other).toBeUndefined();
  });

  test("print() keeps a notice out of the frame and redraws", async () => {
    const screen: ComposerScreen = {};
    const { tty, open } = composer({ screen });
    const pending = open();
    tty.stdin.write("half");
    await delivered();
    tty.clear();
    screen.print!("review finished");
    await delivered();
    expect(tty.text()).toStartWith("\x1b8\r\x1b[Jreview finished\n");
    expect(tty.text()).toContain("> half");
    tty.stdin.write("\r");
    expect(await pending).toBe("half");
    expect(screen.print).toBeUndefined();
  });
});

describe("composer editing", () => {
  test("Alt+Enter and Ctrl+J insert a newline; Up and Down move between rows", async () => {
    expect(await type(["ab", "\x1b\r", "cd", "\n", "ef", "\r"])).toBe("ab\ncd\nef");
    expect(await type(["abc\x1b\rxyz", "\x1b[A", "1", "\x1b[B", "2\r"])).toBe("abc1\nxyz2");
  });

  test("Up on a single line is history", async () => {
    expect(await type(["\x1b[A", "\r"], { history: ["earlier"] })).toBe("earlier");
  });

  test("cursor movement and delete work on grapheme clusters", async () => {
    expect(await type(["hi 😀", "\x7f", "\r"])).toBe("hi ");
    expect(await type(["a👨‍👩‍👧b", "\x1b[D", "\x1b[D", "x", "\r"])).toBe("ax👨‍👩‍👧b");
    expect(await type(["é!", "\x1b[D", "\x7f", "\r"])).toBe("!");
  });

  test("word keys move and delete instead of typing a letter", async () => {
    expect(await type(["one two", "\x1bb", "X", "\r"])).toBe("one Xtwo");
    expect(await type(["one two", "\x1b\x7f", "\r"])).toBe("one ");
    expect(await type(["one two", "\x1b[1;5D", "\x1b[1;5D", "\x1b[1;5C", "!", "\r"])).toBe("one! two");
    expect(await type(["one two", "\x17", "\x1bf", "\r"])).toBe("one ");
  });

  test("Enter prefers the exact command over the highlighted prefix match", async () => {
    const items: SlashMenuItem[] = ["perm auto-edit", "perm auto"].map((name) => ({
      name,
      label: `/${name}`,
      insertText: `/${name}`,
    }));
    const getSlashItems = (line: string) => items.filter((i) => i.insertText.startsWith(line));
    expect(await type(["/perm auto", "\r"], { getSlashItems })).toBe("/perm auto");
    expect(await type(["/perm au", "\r"], { getSlashItems })).toBe("/perm auto-edit");
  });

  test("a failing clipboard helper shows a message", async () => {
    const { tty, open } = composer({
      onPasteImage: async () => {
        throw new Error("no clipboard here");
      },
    });
    const pending = open();
    tty.stdin.write("\x16");
    await waitFor(() => tty.text().includes("Could not read the clipboard: no clipboard here"), "the message");
    tty.stdin.write("ok\r");
    expect(await pending).toBe("ok");
  });

  test("Ctrl+V right after a word keeps the image marker a word of its own (BUG-64)", async () => {
    const { tty, open } = composer({ onPasteImage: async () => ({ path: "/tmp/a.png" }) });
    const pending = open();
    tty.stdin.write("wrong here");
    await delivered();
    tty.stdin.write("\x16");
    await waitFor(() => tty.text().includes("Attached clipboard image"), "the image");
    tty.stdin.write("\r");
    expect(await pending).toBe("wrong here image:/tmp/a.png ");
  });

  test("a 256 KB single-line paste is quick, and so is the next keystroke", async () => {
    const big = "word ".repeat(52_429);
    for (const chunk of [PASTE(big), big]) {
      const { tty, open } = composer({ getSlashItems: () => [] });
      const pending = open();
      let start = performance.now();
      tty.stdin.write(chunk);
      await delivered();
      expect(performance.now() - start).toBeLessThan(200);
      start = performance.now();
      for (let i = 0; i < 20; i++) {
        tty.stdin.write("x");
        await delivered();
      }
      expect((performance.now() - start) / 20).toBeLessThan(5);
      tty.stdin.write("\r");
      expect(await pending).toBe(`${big}${"x".repeat(20)}`);
    }
  });
});
