// The composer rewrites only the rows that changed. The screen must be what a whole repaint would
// leave, which is checked on a virtual terminal.

import { describe, expect, test } from "bun:test";
import { readChatLine, type ComposerScreen, type SlashMenuItem } from "../../src/cli/ui/chat-input";
import { delivered, fakeTty, virtualScreen } from "./tty";

const ITEMS: SlashMenuItem[] = ["about", "alpha", "apply", "b2", "bar", "beta", "compact", "copy", "ff", "fix", "help", "x1"].map(
  (name, i) => ({ name, label: `/${name}`, description: `command ${i} ${"and more ".repeat(i % 4)}`, insertText: `/${name}` }),
);

interface Setup {
  columns?: number;
  rows?: number;
  /** Lines of scrollback above the composer. */
  above?: number;
  /** The composer is not told the screen's height, so it cannot rewrite single rows. */
  whole?: boolean;
}

function composed({ columns = 40, rows = 30, above = 0, whole = false }: Setup = {}) {
  const tty = fakeTty(columns, rows);
  if (whole) (tty.stdout as { rows?: number }).rows = undefined;
  const screen = virtualScreen(columns, rows);
  for (let i = 0; i < above; i++) screen.write(`scrollback ${i}\n`);
  const handle: ComposerScreen = {};
  const abort = new AbortController();
  let mode = 0;
  const done = readChatLine({
    stdin: tty.stdin,
    stdout: tty.stdout,
    prompt: "> ",
    color: true,
    history: ["first entry", "two\nlines", "a long one ".repeat(8)],
    placeholder: "Ask anything",
    getMetaRight: () => "ctx 18%",
    getFooterLeft: () => `mode ${mode}`,
    getFooterRight: () => "fake-model",
    onCyclePermissionMode: () => String(++mode),
    getSlashItems: (line) => ITEMS.filter((item) => item.insertText.startsWith(line)),
    onInterrupt: () => {},
    screen: handle,
    signal: abort.signal,
  });
  /** Puts what was written on the screen and returns it. */
  const settle = async (): Promise<string> => {
    await delivered();
    const written = tty.text();
    tty.clear();
    screen.write(written);
    return written;
  };
  return {
    screen,
    handle,
    settle,
    send(chunk: string): Promise<string> {
      tty.stdin.write(chunk);
      return settle();
    },
    resize(): Promise<string> {
      tty.stdout.emit("resize");
      return settle();
    },
    async close(): Promise<void> {
      abort.abort();
      await done;
    },
  };
}

/** A small seeded generator (mulberry32): the same walk on every run. */
function seeded(seed: number): (n: number) => number {
  let a = seed >>> 0;
  return (n) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const TYPED = ["a", "b", " ", "ff ", "/", "漢字", "🙂", "é"];
const key = (...chunks: string[]) => () => chunks;
/** One step of the walk: the chunks the terminal delivers. Nothing here submits or leaves. */
const STEPS: ((rand: (n: number) => number) => string[])[] = [
  ...Array.from({ length: 6 }, () => (rand: (n: number) => number) => [TYPED[rand(TYPED.length)]!]),
  // A line wider than the screen, clipped around the cursor.
  (rand) => ["x".repeat(20 + rand(60))],
  key("\n"),
  key("\n"),
  key("\x7f"),
  key("\x7f"),
  key("\x1b[3~"),
  key("\x1b[D"),
  key("\x1b[D"),
  key("\x1b[C"),
  key("\x1b[A"),
  key("\x1b[B"),
  key("\x1b[1;5D"),
  key("\x01"),
  key("\x05"),
  key("\x15"),
  key("\t"),
  key("\x1b[Z"),
  // Ctrl+C clears a buffer that is not empty; then the menu is opened.
  key("z", "\x03"),
  key("z", "\x03", "/"),
];

describe("composer: only the changed rows are rewritten", () => {
  test.each([
    ["at the top of the screen", 0],
    ["at the bottom, where drawing scrolls", 27],
  ])("after random edits the screen is that of a whole repaint: %s", async (_name, above) => {
    const rand = seeded(20261231 + above);
    const rowwise = composed({ above });
    const whole = composed({ above, whole: true });
    await rowwise.settle();
    await whole.settle();
    let inPlace = 0;
    for (let step = 0; step < 500; step++) {
      if (rand(40) === 0) {
        // Something else writes to the screen.
        for (const c of [rowwise, whole]) {
          c.handle.print!(`notice ${step}`);
          await c.settle();
        }
      } else {
        for (const chunk of STEPS[rand(STEPS.length)]!(rand)) {
          const written = await rowwise.send(chunk);
          if (written.includes("\x1b8") && !written.includes("\x1b[J")) inPlace++;
          await whole.send(chunk);
        }
      }
      await whole.resize();
      expect([step, rowwise.screen.rows()]).toEqual([step, whole.screen.rows()]);
      expect([step, rowwise.screen.cursor()]).toEqual([step, whole.screen.cursor()]);
    }
    // The walk did take the path under test.
    expect(inPlace).toBeGreaterThan(50);
    await rowwise.close();
    await whole.close();
  }, 30_000);

  test("typing in the middle of a 10-line input writes under a quarter of a whole repaint", async () => {
    const c = composed();
    await c.settle();
    for (let i = 1; i <= 10; i++) {
      await c.send(`line ${i} of the input`);
      if (i < 10) await c.send("\n");
    }
    for (let i = 0; i < 5; i++) await c.send("\x1b[A");
    const typed = await c.send("x");
    const whole = await c.resize();
    expect(typed).toContain("x");
    expect(typed).not.toContain("\x1b[J");
    expect(whole).toContain("\x1b[J");
    expect(Buffer.byteLength(typed) * 4).toBeLessThan(Buffer.byteLength(whole));
    await c.close();
  });

  test("a resize repaints everything, also for a single line", async () => {
    const c = composed();
    await c.settle();
    await c.send("one line");
    const written = await c.resize();
    expect(written).toContain("\x1b[J");
    expect(written).toContain("mode 0");
    await c.close();
  });

  test("a frame taller than the screen is always drawn whole", async () => {
    const c = composed({ rows: 6 });
    await c.settle();
    for (const chunk of ["a", "\n", "b", "\n", "c", "\n", "d"]) await c.send(chunk);
    expect(await c.send("x")).toContain("\x1b[J");
    await c.close();
  });
});
