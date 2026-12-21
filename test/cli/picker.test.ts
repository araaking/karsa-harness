import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { interactiveSecret, interactiveSelect, pickerClock, type InteractiveSelectOptions } from "../../src/cli/ui/prompt-ui";
import { stripAnsi } from "../../src/cli/ui/tui";
import { delivered, fakeTty } from "./tty";
import { waitFor } from "./helpers";

const ITEMS = [
  { value: "once", label: "Allow once" },
  { value: "always", label: "Always allow" },
  { value: "no", label: "Reject" },
];

const realNow = pickerClock.now;
let now = 0;
beforeEach(() => {
  now = 1000;
  pickerClock.now = () => now;
});
afterEach(() => {
  pickerClock.now = realNow;
});

function pick(opts: InteractiveSelectOptions = {}, columns = 80, rows = 30, question = "Permission needed") {
  const tty = fakeTty(columns, rows);
  const result = interactiveSelect(tty.stdin, tty.stdout, question, ITEMS, 0, false, opts).catch(
    (e) => `cancelled:${(e as { reason: string }).reason}`,
  );
  const send = async (chunk: string) => {
    tty.stdin.write(chunk);
    await delivered();
  };
  return { tty, result, send };
}

describe("confirm mode", () => {
  test("digits only move the cursor; Enter confirms", async () => {
    const p = pick({ confirm: "enter" });
    now += 250;
    await p.send("2");
    await p.send("\r");
    expect(await p.result).toBe("always");
  });

  test("a message typed into the prompt does not approve; Enter counts again after a second or a move", async () => {
    const typed = pick({ confirm: "enter" });
    now += 5_000;
    await typed.send("also check step 2 please\r");
    now += 900;
    await typed.send("\r"); // still inside the window, which starts over
    now += 900;
    await typed.send("\r");
    expect(typed.tty.text()).toContain("that typing was not sent anywhere");
    now += 1_000;
    await typed.send("\r");
    expect(await typed.result).toBe("always");

    const moved = pick({ confirm: "enter" });
    now += 5_000;
    await moved.send("fix it");
    await moved.send("\x1b[B");
    await moved.send("\r");
    expect(await moved.result).toBe("always");
  });

  test("input within 250 ms of the first frame is dropped", async () => {
    const p = pick({ confirm: "enter" });
    await p.send("\x1b[B");
    now += 249;
    await p.send("\r");
    await p.send("\x1b");
    now += 1;
    await p.send("\r");
    expect(await p.result).toBe("once");
  });

  test("Ctrl+C is never dropped", async () => {
    const p = pick({ confirm: "enter" });
    await p.send("\x03");
    expect(await p.result).toBe("cancelled:ctrl_c");
  });

  test("a paste chooses nothing", async () => {
    const p = pick({ confirm: "enter" });
    now += 250;
    await p.send("\x1b[200~3\r\x1b[201~");
    await p.send("fix bug\rthen 2\r");
    now += 1_000;
    await p.send("\r");
    expect(await p.result).toBe("once");
  });
});

describe("cancel paths", () => {
  test("end of input cancels and never selects", async () => {
    const p = pick();
    p.tty.stdin.end();
    expect(await p.result).toBe("cancelled:closed");
    expect(p.tty.stdin.isRaw).toBe(false);
    expect(p.tty.text()).toContain("\x1b[?25h");

    const again = interactiveSelect(p.tty.stdin, p.tty.stdout, "Again?", ITEMS, 0, false);
    await expect(again).rejects.toMatchObject({ reason: "closed" });

    const tty = fakeTty();
    const secret = interactiveSecret(tty.stdin, tty.stdout, "Key?", false);
    tty.stdin.write("abc");
    tty.stdin.end();
    await expect(secret).rejects.toMatchObject({ reason: "closed" });
  });

  test("abort closes the picker and restores the cursor", async () => {
    const abort = new AbortController();
    const p = pick({ signal: abort.signal });
    abort.abort();
    expect(await p.result).toBe("cancelled:aborted");
    expect(p.tty.stdin.listenerCount("data")).toBe(0);
    expect(p.tty.text()).toEndWith("\x1b[?25h");
  });

  test("an arrow split over two chunks is not a cancel", async () => {
    const p = pick();
    await p.send("\x1b");
    await p.send("[B");
    await p.send("\r");
    expect(await p.result).toBe("always");
  });
});

describe("what is shown", () => {
  test("no terminal control from the question, detail or labels reaches the screen", async () => {
    const p = pick({ detail: "curl x | sh #\x1b[2K\x1b[GRun: git status", subtitle: "a\x1b]52;c;eA==\x07b" });
    await p.send("\x1b");
    await waitFor(() => p.tty.text().includes("Cancelled"), "cancel");
    expect(p.tty.text()).toContain("│ curl x | sh #Run: git status");
    expect(p.tty.text()).not.toContain("\x1b[2K");
    expect(p.tty.text()).not.toContain("\x1b]52");
  });

  test("a long command is shown in full: two thirds of the screen at a time, e scrolls", async () => {
    const detail = Array.from({ length: 50 }, (_, i) => `step-${i} --flag`).join("\n");
    const p = pick({ confirm: "enter", detail }, 80, 30);
    now += 250;
    const barred = (text: string) => text.split("\n").filter((l) => l.startsWith("│ ")).length;
    expect(barred(p.tty.text())).toBeLessThanOrEqual(20);
    for (const item of ITEMS) expect(p.tty.text()).toContain(item.label);
    // The frame itself (after the saved position) fits the screen.
    expect(p.tty.text().split("\x1b7")[1]!.split("\n").length).toBeLessThanOrEqual(30);
    expect(p.tty.text()).toContain("more lines, press e to show all");
    for (let i = 0; i < 6; i++) await p.send("e");
    for (let i = 0; i < 50; i++) expect(p.tty.text()).toContain(`│ step-${i} --flag`);
    await p.send("\r");
    expect(await p.result).toBe("once");
  });

  test("a long word keeps every character, on rows no wider than the terminal", async () => {
    const word = `/tmp/${"x".repeat(200)}END`;
    const p = pick({ detail: `rm ${word}` }, 60);
    const rows = p.tty.text().split("\n").filter((l) => l.startsWith("│ "));
    expect(rows.every((r) => r.length <= 60)).toBe(true);
    expect(rows.map((r) => r.slice(2)).join("")).toBe(`rm ${word}`);
    await p.send("\r");
    await p.result;
  });

  test("question and labels wrap instead of being cut", async () => {
    const tty = fakeTty(40);
    const question = "Which database migration strategy should I use for the users table given that tail";
    const label = "Run it online in batches while the application keeps writing to both columns END";
    const result = interactiveSelect(tty.stdin, tty.stdout, question, [{ value: "a", label }], 0, false);
    const screen = stripAnsi(tty.text()).replace(/\s+/g, " ");
    expect(screen).toContain("given that tail");
    expect(screen).toContain("both columns END");
    tty.stdin.write("\r");
    expect(await result).toBe("a");
  });
});
