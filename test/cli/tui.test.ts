import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { runCli } from "../../src/cli";
import { readChatLine } from "../../src/cli/ui/chat-input";
import { pickerClock } from "../../src/cli/ui/prompt-ui";
import {
  fallbackGraphemeWidth,
  getColumns,
  highlightRow,
  renderCallout,
  renderHeaderBlock,
  splitRow,
  stripAnsi,
  stripTerminalControls,
  truncateVisible,
  visibleLength,
  windowLine,
  wrapText,
  type TtyOutStream,
} from "../../src/cli/ui/tui";
import { isFolderTrusted } from "../../src/config";
import { makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";

class MockTtyOut extends EventEmitter implements TtyOutStream {
  isTTY = true;
  columns: number;
  buf = "";
  constructor(columns = 80) {
    super();
    this.columns = columns;
  }
  write(chunk: string): boolean {
    this.buf += chunk;
    return true;
  }
  resize(cols: number): void {
    this.columns = cols;
    this.emit("resize");
  }
}

function makeRawStdin() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    isRaw: boolean;
    setRawMode: (m: boolean) => void;
  };
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (m) => {
    stdin.isRaw = m;
  };
  return stdin;
}

async function waitForText(out: MockTtyOut, pred: () => boolean): Promise<void> {
  const end = Date.now() + 3000;
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error(`Timed out waiting. Output so far:\n${out.buf}`);
}

describe("tui layout primitives", () => {
  test("stripAnsi, visibleLength, truncateVisible, and wrapText handle ANSI safely", () => {
    const colored = "\x1b[1;36mhello\x1b[0m world";
    expect(stripAnsi(colored)).toBe("hello world");
    expect(visibleLength(colored)).toBe(11);
    expect(stripAnsi(truncateVisible(colored, 8))).toBe("hello w…");
    expect(truncateVisible(colored, 8)).toContain("\x1b[0m");
    expect(wrapText("one two three four five six", 12)).toEqual(["one two", "three four", "five six"]);
  });

  test("splitRow aligns left and right edges and degrades gracefully on narrow widths", () => {
    const wide = splitRow("left", "right", 20);
    expect(wide).toBe("left           right");
    const narrow = splitRow("left side", "very-long-model-name", 24);
    expect(visibleLength(narrow)).toBe(24);
    expect(narrow.startsWith("left side")).toBe(true);
    expect(narrow).toContain("…");
    const tiny = splitRow("left side text", "right", 18);
    expect(tiny).toBe("left side text");
  });

  test("windowLine keeps long input cursor visible within maxCols", () => {
    const text = "0123456789abcdefghijklmnopqrstuvwxyz";
    const end = windowLine(text, text.length, 14);
    expect(end.clippedLeft).toBe(true);
    expect(end.clippedRight).toBe(false);
    expect(visibleLength(end.visible)).toBeLessThanOrEqual(14);
    expect(end.visible.endsWith("xyz")).toBe(true);

    const start = windowLine(text, 2, 14);
    expect(start.clippedLeft).toBe(false);
    expect(start.clippedRight).toBe(true);
    expect(start.visible.startsWith("0123")).toBe(true);

    // Cursor directly at the right clipping boundary must still fit within maxCols.
    const mid = windowLine(text, 13, 14);
    expect(visibleLength(mid.visible)).toBeLessThanOrEqual(14);
    const wide = windowLine("abcdefghij" + "界界界界界界", 16, 12);
    expect(visibleLength(wide.visible)).toBeLessThanOrEqual(12);
  });

  test("stripTerminalControls removes OSC 52, CSI cursor sequences, and C0/C1 controls", () => {
    const evil = "ok\x1b]52;c;ZXZpbA==\x07\x1b[2J\x9b31m!\x00";
    expect(stripTerminalControls(evil)).toBe("ok!");
    const hi = highlightRow(evil, 12, true, "blue");
    expect(hi).not.toContain("\x1b]52");
    expect(hi).not.toContain("\x1b[2J");
    expect(hi).not.toContain("\x9b");
    expect(hi).toContain("ok!");
  });

  test("highlightRow pads to full width; header and callout avoid ANSI when color is false", () => {
    const hi = highlightRow("› 1. Trust", 20, true, "blue");
    expect(visibleLength(hi)).toBe(20);
    expect(hi).toContain("\x1b[48;5;24m");
    expect(stripAnsi(highlightRow("› 1. Trust", 20, false))).toBe("› 1. Trust");

    const plainHeader = renderHeaderBlock({ title: "Karsa Chat", badge: "v0.0.0", lines: ["model", "~/proj"], color: false });
    expect(plainHeader).toBe("Karsa Chat v0.0.0\nmodel\n~/proj");
    const colorHeader = renderHeaderBlock({ title: "Karsa Chat", badge: "v0.0.0", lines: ["model", "session 1", "~/proj"], color: true, width: 100 });
    expect(colorHeader).toContain("Karsa Chat");
    expect(colorHeader).toContain("\x1b[38;5;");

    const callout = renderCallout("amber", "Untrusted folder", ["Skipped project instructions."], false, 60);
    expect(callout).toContain("│ Untrusted folder");
    expect(callout).toContain("│ Skipped project instructions.");
    expect(callout).not.toContain("\x1b[");
  });

  test("getColumns spans wide terminals with no 120-column cap", () => {
    expect(getColumns({ write: () => true, columns: 210 })).toBe(210);
    expect(getColumns({ write: () => true, columns: 10 })).toBe(36);
    expect(getColumns({ write: () => true })).toBe(80);
  });
});

describe("display width by grapheme cluster", () => {
  const widths: [string, number][] = [
    ["✅", 2], ["⭐", 2], ["❤️", 2], ["1️⃣", 2], ["👨‍👩‍👧", 2], ["👍🏽", 2], ["🇮🇩", 2], ["你", 2],
    ["\u200b", 0], ["\u2060", 0], ["e\u0301", 1], ["a\tb", 9], ["⚠", 1], ["✓", 1],
  ];

  test.each(widths)("%j is %d columns", (text, width) => {
    expect(visibleLength(text)).toBe(width);
  });

  test("the fallback without Bun agrees on single clusters", () => {
    for (const [text, width] of widths) {
      if (text.includes("\t") || text === "⚠") continue;
      expect([text, fallbackGraphemeWidth(text)]).toEqual([text, width]);
    }
  });

  test("truncateVisible, wrapText and windowLine never split a cluster or exceed the limit", () => {
    const family = "👨‍👩‍👧";
    for (const text of [`${family} plan `.repeat(20), "✅ done ".repeat(20), `a\t${"x".repeat(90)}`]) {
      for (const width of [1, 7, 40]) {
        expect(visibleLength(truncateVisible(text, width))).toBeLessThanOrEqual(width);
        for (const row of wrapText(text, width)) expect(visibleLength(row)).toBeLessThanOrEqual(width);
      }
      const win = windowLine(text, text.length, 20);
      expect(visibleLength(win.visible)).toBeLessThanOrEqual(20);
      expect(win.cursorCol).toBeLessThanOrEqual(20);
    }
    expect(truncateVisible(`${family}${family}${family}`, 5)).toBe(`${family}${family}…`);
    expect(wrapText(family.repeat(3), 4)).toEqual([family.repeat(2), family]);
  });

  test("wrapText hard-breaks a word longer than the width and keeps the text", () => {
    const path = "/very/long/path/without/any/space/at/all/file.ts";
    const rows = wrapText(`see ${path} now`, 10);
    expect(rows.every((r) => visibleLength(r) <= 10)).toBe(true);
    expect(rows.join("").replaceAll(" ", "")).toBe(`see${path}now`);
    expect(wrapText(`\x1b[1m${"y".repeat(12)}\x1b[0m`, 5).map(stripAnsi)).toEqual(["yyyyy", "yyyyy", "yy"]);
  });

  test("windowLine shows the cursor's neighbourhood of a very long buffer", () => {
    const text = `${"a".repeat(100_000)}HERE${"b".repeat(100_000)}`;
    const win = windowLine(text, 100_004, 40);
    expect(win.clippedLeft && win.clippedRight).toBe(true);
    expect(win.visible).toContain("HERE");
    expect(win.visible.slice(win.cursorCol - 2, win.cursorCol)).toBe("RE");
    expect(visibleLength(win.visible)).toBeLessThanOrEqual(40);
  });
});

describe("chat-input full-width composer and resize", () => {
  test("renders edge-to-edge hairline rules, right-aligned meta bar, split footer, and redraws on resize", async () => {
    const stdin = makeRawStdin();
    const stdout = new MockTtyOut(140);
    const pending = readChatLine({
      stdin,
      stdout,
      prompt: "\x1b[1;36m❯\x1b[0m ",
      color: true,
      history: [],
      placeholder: "Ask anything",
      getMetaRight: () => "ctx 18% · s1234",
      getFooterLeft: () => "perm:ask",
      getFooterRight: () => "fake-model",
      getSlashItems: () => [],
      onInterrupt: () => {},
    });

    await waitForText(stdout, () => stdout.buf.includes("─".repeat(140)));
    expect(stdout.buf).toContain("ctx 18% · s1234");
    expect(stdout.buf).toContain("perm:ask");
    expect(stdout.buf).toContain("fake-model");

    // Resize wider and confirm rules expand edge-to-edge.
    stdout.resize(170);
    await waitForText(stdout, () => stdout.buf.includes("─".repeat(170)));

    stdin.write("hello world\r");
    expect(await pending).toBe("hello world");
  });
});

describe("interactive Folder access trust gate", () => {
  let sb: Sandbox;
  const realNow = pickerClock.now;
  // Each look at the clock is a second later, so a key is never inside the grace window.
  let clock = 0;
  beforeEach(() => {
    pickerClock.now = () => (clock += 1000);
  });
  afterEach(() => {
    pickerClock.now = realNow;
  });
  beforeEach(async () => {
    sb = await makeSandbox();
    await writeTestConfig(sb);
    await Bun.write(join(sb.cwd, "AGENTS.md"), "# Test rules\n");
  });
  afterEach(async () => {
    await sb.cleanup();
  });

  function makeUntrustedTty(stdout: MockTtyOut, stdin: ReturnType<typeof makeRawStdin>) {
    const h = makeHarness(sb, { turns: [], stdin });
    h.deps.stdout = stdout;
    h.deps.env = { ...h.deps.env, KARSA_TRUST_PROJECT: undefined };
    return h;
  }

  test("Trust and continue saves trust and proceeds cleanly into Karsa Chat", async () => {
    const stdin = makeRawStdin();
    const stdout = new MockTtyOut(100);
    const h = makeUntrustedTty(stdout, stdin);
    const done = runCli(["chat"], h.deps);

    await waitForText(stdout, () => stdout.buf.includes("Folder access") && stdout.buf.includes("Trust and continue"));
    expect(stdout.buf).toContain("AGENTS.md");
    stdin.write("\x1b[A\r");
    await waitForText(stdout, () => stdout.buf.includes("Karsa Chat"));
    expect(isFolderTrusted(sb.home, sb.cwd)).toBe(true);
    expect(stdout.buf).not.toContain("Untrusted folder");
    stdin.write("/exit\r");
    expect(await done).toBe(0);
  });

  test("Continue without trusting enters chat with a calm callout and does not persist trust", async () => {
    const stdin = makeRawStdin();
    const stdout = new MockTtyOut(100);
    const h = makeUntrustedTty(stdout, stdin);
    const done = runCli(["chat"], h.deps);

    await waitForText(stdout, () => stdout.buf.includes("Folder access"));
    // Default option is "Continue without trusting" (safe fail-closed default on Enter).
    stdin.write("\r");
    await waitForText(stdout, () => stdout.buf.includes("Karsa Chat") && stdout.buf.includes("Untrusted folder"));
    expect(isFolderTrusted(sb.home, sb.cwd)).toBe(false);
    expect(h.err.text()).not.toContain("not trusted");
    stdin.write("/exit\r");
    expect(await done).toBe(0);
  });

  test("a project with only .agents/commands is asked about too (BUG-71)", async () => {
    await rm(join(sb.cwd, "AGENTS.md"));
    await Bun.write(join(sb.cwd, ".agents", "commands", "ship.md"), "Ship it.\n");
    const stdin = makeRawStdin();
    const stdout = new MockTtyOut(100);
    const h = makeUntrustedTty(stdout, stdin);
    const done = runCli(["chat"], h.deps);

    await waitForText(stdout, () => stdout.buf.includes("Folder access"));
    expect(stdout.buf).toContain(".agents/commands");
    stdin.write("\x1b");
    expect(await done).toBe(0);
  });

  test("Esc exits cleanly with code 0 without persisting trust", async () => {
    const stdin = makeRawStdin();
    const stdout = new MockTtyOut(100);
    const h = makeUntrustedTty(stdout, stdin);
    const done = runCli(["chat"], h.deps);

    await waitForText(stdout, () => stdout.buf.includes("Folder access"));
    stdin.write("\x1b");
    expect(await done).toBe(0);
    expect(isFolderTrusted(sb.home, sb.cwd)).toBe(false);
  });
});
