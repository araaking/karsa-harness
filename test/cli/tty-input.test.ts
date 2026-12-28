// The hub that owns the terminal input of an interactive chat.

import { describe, expect, test } from "bun:test";
import { MAX_HELD_BYTES, nameReader, openTtyInput } from "../../src/cli/ui/tty-input";
import type { InStream } from "../../src/cli/deps";
import { delivered, windowsTty } from "./tty";

function open() {
  const tty = windowsTty();
  const interrupts: number[] = [];
  const log: string[] = [];
  const input = openTtyInput(tty.stdin, { interrupt: () => void interrupts.push(1), log: (line) => void log.push(line) })!;
  /** A reader the way the composer and the pickers attach one; the result releases it. */
  const read = (name: string) => {
    const got: string[] = [];
    const stream = input.stream as InStream & { setRawMode(mode: boolean): unknown };
    const onData = (chunk: Buffer | string) => void got.push(chunk.toString());
    nameReader(stream, name);
    stream.setRawMode(true);
    stream.resume();
    stream.on("data", onData);
    const release = () => {
      stream.removeListener("data", onData);
      stream.setRawMode(false);
      stream.pause();
    };
    return { got, release };
  };
  const type = async (keys: string) => {
    tty.stdin.write(keys);
    await delivered();
  };
  return { tty, input, interrupts, log, read, type };
}

describe("tty input hub", () => {
  test("readers come and go without the terminal being paused or its raw mode changed", async () => {
    const t = open();
    for (const name of ["composer", "steering", "picker", "composer"]) {
      const reader = t.read(name);
      await t.type(name);
      expect(reader.got.join("")).toBe(name);
      reader.release();
    }
    expect(t.tty.calls.raw).toEqual([true]);
    expect(t.tty.calls.pause).toBe(0);
    expect(t.tty.stdin.listenerCount("data")).toBe(1);
    t.input.close();
    t.input.close();
    expect(t.tty.calls.raw).toEqual([true, false]);
    expect(t.tty.calls.pause).toBe(1);
    expect(t.tty.stdin.listenerCount("data")).toBe(0);
  });

  test("keys typed while nothing reads wait for the next reader", async () => {
    const t = open();
    t.read("composer").release();
    await t.type("ahead");
    const next = t.read("steering");
    await delivered();
    expect(next.got.join("")).toBe("ahead");
    expect(t.log).toContain("bytes=5 owner=none (held)");
    t.input.close();
  });

  test("Ctrl+C with no reader interrupts and drops what was held; with a reader it is the reader's", async () => {
    const t = open();
    await t.type("half a line");
    await t.type("\x03");
    expect(t.interrupts).toHaveLength(1);
    const reader = t.read("composer");
    await delivered();
    expect(reader.got).toEqual([]);
    await t.type("\x03");
    expect(reader.got).toEqual(["\x03"]);
    expect(t.interrupts).toHaveLength(1);
    t.input.close();
  });

  test("the end of the terminal input reaches the reader", async () => {
    const t = open();
    let ended = false;
    t.input.stream.on("end", () => (ended = true));
    t.read("composer");
    t.tty.stdin.end();
    await delivered();
    await delivered();
    expect(ended).toBe(true);
    t.input.close();
  });

  test("after a suspend (SIGCONT) raw mode is set on the terminal again", () => {
    if (process.platform === "win32") return;
    const t = open();
    process.emit("SIGCONT");
    expect(t.tty.calls.raw).toEqual([true, false, true]);
    t.input.close();
    process.emit("SIGCONT");
    expect(t.tty.calls.raw).toEqual([true, false, true, false]);
  });

  test("a terminal that refuses raw mode is left alone", () => {
    const tty = windowsTty();
    tty.stdin.setRawMode = () => {
      throw new Error("gone");
    };
    expect(openTtyInput(tty.stdin, { interrupt() {} })).toBeUndefined();
    expect(tty.stdin.listenerCount("data")).toBe(0);
    expect(tty.calls.resume).toBe(0);
  });

  test("caps held input while no reader is active", async () => {
    const t = open();
    t.read("composer").release();
    await t.type("a".repeat(MAX_HELD_BYTES));
    await t.type("b");
    expect(t.log.some((line) => line.includes("held buffer full"))).toBe(true);
    const next = t.read("steering");
    await delivered();
    expect(next.got.join("")).toBe("a".repeat(MAX_HELD_BYTES));
    t.input.close();
  });

  test("recognizes a readable listener as an active reader", async () => {
    const t = open();
    const got: string[] = [];
    t.input.stream.on("readable", () => {
      let chunk: Buffer | string | null;
      while ((chunk = t.input.stream.read()) !== null) got.push(chunk.toString());
    });
    await t.type("xyz");
    expect(got.join("")).toBe("xyz");
    expect(t.log.some((line) => line.includes("owner=none (held)"))).toBe(false);
    t.input.close();
  });
});
