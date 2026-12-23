// The chat's permission requests and `ask_user` questions, on a line terminal and on a raw one (F1-20).

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AskUserRequest, PermissionRequest } from "../../src/core";
import { createChatAsk } from "../../src/cli/frontends/chat/chat-ask";
import { createChatUi } from "../../src/cli/frontends/chat/chat-ui";
import { pickerClock } from "../../src/cli/ui/prompt-ui";
import { makeHarness, makeSandbox, openStdin, waitFor, type Sandbox } from "./helpers";
import { fakeTty } from "./tty";

let sb: Sandbox;
const realNow = pickerClock.now;
beforeEach(async () => {
  sb = await makeSandbox();
  // A menu ignores keys typed just after it is drawn: every look at the clock is a second later.
  let clock = 0;
  pickerClock.now = () => (clock += 1000);
});
afterEach(async () => {
  pickerClock.now = realNow;
  await sb.cleanup();
});

const signal = new AbortController().signal;
const permission: PermissionRequest = {
  id: "1",
  toolCallId: "c",
  tool: "write",
  summary: "write x",
  options: [
    { id: "allow_once", name: "Allow once", kind: "allow_once" },
    { id: "reject_once", name: "Reject", kind: "reject_once" },
  ],
};
const question = (over: Partial<AskUserRequest> = {}): AskUserRequest => ({
  question: "Which one?",
  options: [
    { id: "red", label: "Red" },
    { id: "blue", label: "Blue" },
  ],
  ...over,
} as AskUserRequest);

/** A line terminal (a pipe): answers are typed as lines. */
function lines() {
  const stdin = openStdin();
  const h = makeHarness(sb, { stdin });
  const ui = createChatUi(h.deps, []);
  const answer = (text: string) => setTimeout(() => stdin.write(`${text}\n`), 5);
  return { h, ui, answer, ...createChatAsk(ui) };
}

/** A raw terminal: questions are menus. */
function raw() {
  const tty = fakeTty(100);
  const h = makeHarness(sb, { stdin: tty.stdin });
  h.deps.stdout = tty.stdout;
  const ui = createChatUi(h.deps, []);
  let interrupted = 0;
  ui.onInterrupt = () => void interrupted++;
  const type = async (marker: string, keys: string) => {
    await waitFor(() => tty.text().includes(marker), marker);
    tty.clear();
    tty.stdin.write(keys);
  };
  return { tty, ui, type, interrupted: () => interrupted, ...createChatAsk(ui) };
}

describe("chat ask_user on a line terminal", () => {
  test("by number, by id, as free text, and empty to cancel", async () => {
    const t = lines();
    const ask = async (typed: string, req = question()) => {
      t.answer(typed);
      return t.askUser(req, signal);
    };
    expect(await ask("2")).toEqual({ kind: "option", id: "blue" });
    expect(await ask("RED")).toEqual({ kind: "option", id: "red" });
    expect(await ask("something else")).toEqual({ kind: "text", text: "something else" });
    expect(await ask("")).toEqual({ kind: "cancelled" });
    expect(await ask("nope", question({ allowFreeText: false }))).toEqual({ kind: "cancelled" });
    expect(await ask("yes", question({ options: [] }))).toEqual({ kind: "text", text: "yes" });
    expect(t.h.out.text()).toContain("Which one?");
    expect(t.h.out.text()).toContain("1) Red");
  });

  test("permissions are answered with a letter", async () => {
    const t = lines();
    t.answer("y");
    expect(await t.ask(permission, signal)).toEqual({ outcome: "selected", optionId: "allow_once" });
  });
});

describe("chat ask on a raw terminal", () => {
  test("enter picks the first permission option; esc cancels and interrupts", async () => {
    const t = raw();
    const first = t.ask(permission, signal);
    await t.type("Permission needed", "\r");
    expect(await first).toEqual({ outcome: "selected", optionId: "allow_once" });
    const second = t.ask(permission, signal);
    await t.type("Permission needed", "\x1b");
    expect(await second).toEqual({ outcome: "cancelled" });
    expect(t.interrupted()).toBe(1);
  });

  test("reject with a note sends the note back", async () => {
    const t = raw();
    const result = t.ask(permission, signal);
    await t.type("Reject with a note", "\x1b[B\x1b[B\r");
    await t.type("Reject note", "use the other file\r");
    expect(await result).toEqual({ outcome: "selected", optionId: "reject_once", feedback: "use the other file" });
  });

  test("ask_user: a menu choice, a typed answer, or esc", async () => {
    const t = raw();
    const picked = t.askUser(question(), signal);
    await t.type("Which one?", "\x1b[B\r");
    expect(await picked).toEqual({ kind: "option", id: "blue" });
    const typed = t.askUser(question(), signal);
    await t.type("Which one?", "\x1b[B\x1b[B\r");
    await t.type("Answer", "green\r");
    expect(await typed).toEqual({ kind: "text", text: "green" });
    const cancelled = t.askUser(question(), signal);
    await t.type("Which one?", "\x1b");
    expect(await cancelled).toEqual({ kind: "cancelled" });
  });
});
