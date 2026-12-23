import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { permissionsPath } from "../../src/config";
import { fakeMemory, makeHarness, sessionFolder, makeSandbox, openStdin, scriptedStdin, waitFor, writeTestConfig, type Sandbox } from "./helpers";
import { textReply, toolCallTurn, waitUntilAborted } from "../support/fake-llm";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

const WRITE = { id: "w1", name: "write", args: { path: "out.txt", content: "hello" } };
const outFile = () => join(sb.cwd, "out.txt");

describe("karsa chat", () => {
  test("one prompt, then /exit", async () => {
    const h = makeHarness(sb, { turns: [textReply("Hi, human.")], stdin: scriptedStdin(["hello", "/exit"]) });
    const code = await runCli(["chat"], h.deps);
    expect(code).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Karsa chat. Model: fake-model.");
    expect(out).toContain("> hello\nHi, human.\n");
    expect(out).toContain("[1 model call | context 10 / 100,000");
    expect(h.llm.calls).toBe(1);
    expect(await Bun.file(join(sessionFolder(sb), "session.jsonl")).exists()).toBe(true);
    // The streamed text is on stdout, and there are no colour codes without a TTY.
    expect(out).not.toContain("\x1b[");
  });

  test("two prompts share one conversation; /quit also leaves; blank lines are ignored", async () => {
    const h = makeHarness(sb, {
      turns: [textReply("one"), textReply("two")],
      stdin: scriptedStdin(["first", "", "second", "/quit", "never read"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(2);
    const second = h.llm.requests[1]!.messages;
    expect(second.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  });

  test("/help lists the commands; an unknown slash command is not sent to the model", async () => {
    const h = makeHarness(sb, { turns: [], stdin: scriptedStdin(["/help", "/nope", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("/exit");
    expect(h.out.text()).toContain("/help");
    expect(h.out.text()).toContain("Unknown command /nope");
    expect(h.llm.calls).toBe(0);
  });

  test("slash parsing (BUG-42): only known commands are intercepted; paths and prose go to the model", async () => {
    const h = makeHarness(sb, {
      turns: [textReply("a"), textReply("b")],
      stdin: scriptedStdin(["/tmp/x is broken", "/etc/hosts has a typo", "/UNDO 2", "/checkpoints please", "/foo bar", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    // Prose that merely starts with a path reaches the model unchanged.
    expect(h.llm.requests[0]!.messages.at(-1)!.content.at(-1)).toEqual({ type: "text", text: "/tmp/x is broken" });
    expect(h.llm.requests[1]!.messages.at(-1)!.content.at(-1)).toEqual({ type: "text", text: "/etc/hosts has a typo" });
    // A known command with arguments and an unknown word are answered locally, never sent.
    expect(h.llm.calls).toBe(2);
    // `/undo` takes `--preview`, `force` or `all` (F1-17): anything else gets its usage, not a model call.
    expect(h.out.text()).toContain("Usage: /undo [--preview] [force|all]");
    expect(h.out.text()).toContain("/checkpoints takes no arguments");
    expect(h.out.text()).toContain("Unknown command /foo");
  });

  test.skipIf(process.platform === "win32")("an unknown one-word /name that is an existing path is sent as text", async () => {
    const h = makeHarness(sb, { turns: [textReply("ok")], stdin: scriptedStdin(["/tmp", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(1);
    expect(h.out.text()).not.toContain("Unknown command");
  });

  test("commands are case-insensitive", async () => {
    const h = makeHarness(sb, { turns: [], stdin: scriptedStdin(["/HELP", "/Exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).toContain("Commands:");
  });

  test("end of input leaves with exit 0", async () => {
    const h = makeHarness(sb, { turns: [textReply("x")], stdin: scriptedStdin(["hi"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.llm.calls).toBe(1);
  });

  test("a missing config is a clear error", async () => {
    await Bun.file(join(sb.home, "config.toml")).delete();
    const h = makeHarness(sb, { stdin: scriptedStdin(["/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(1);
    expect(h.err.text()).toContain("karsa setup");
  });

  test("the memory session is stopped on exit", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, { memory: mem, turns: [textReply("ok")], stdin: scriptedStdin(["hi", "/exit"]) });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(mem.calls.stops).toBe(1);
    expect(mem.calls.turnEnds).toHaveLength(1);
    expect(h.out.text()).toContain("Memory: fake: demo.");
  });

  test("tool lines and results are shown", async () => {
    await Bun.write(join(sb.cwd, "a.txt"), "x");
    const h = makeHarness(sb, {
      turns: [toolCallTurn([{ id: "r1", name: "read", args: { path: "a.txt" } }]), textReply("read it")],
      stdin: scriptedStdin(["look", "/exit"]),
    });
    await runCli(["chat"], h.deps);
    expect(h.out.text()).toMatch(/^> read: .*a\.txt$/m);
    expect(h.out.text()).toMatch(/^ {2}ok \(/m);
  });
});

describe("karsa chat: permission questions", () => {
  test("y: allow once, and nothing is saved", async () => {
    const h = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("written")],
      stdin: scriptedStdin(["write a file", "y", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    expect(out).toContain("Permission needed (write):");
    expect(out).toContain("1) Allow once");
    expect(out).toMatch(/2\) Always allow write inside this project/);
    expect(out).toContain("3) Allow write for this session");
    expect(out).toContain("4) Reject");
    expect(out).toContain("Choose 1-4 or y/a/s/n: ");
    expect(await Bun.file(outFile()).text()).toBe("hello");
    expect(await Bun.file(permissionsPath(sb.home, sb.cwd)).exists()).toBe(false);
  });

  test("a: always allow writes the permissions file, and a later unattended run needs no --allow", async () => {
    const h = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("written")],
      stdin: scriptedStdin(["write a file", "a", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(await Bun.file(outFile()).text()).toBe("hello");
    const saved = JSON.parse(await Bun.file(permissionsPath(sb.home, sb.cwd)).text()) as { version: number; rules: unknown[] };
    expect(saved.version).toBe(1);
    expect(saved.rules).toEqual([{ kind: "tool_in_cwd", tool: "write", cwd: sb.cwd }]);

    // The saved rule is used by the next session in the same folder.
    await Bun.file(outFile()).delete();
    const next = makeHarness(sb, { turns: [toolCallTurn([WRITE]), textReply("again")] });
    expect(await runCli(["run", "-p", "write again"], next.deps)).toBe(0);
    expect(await Bun.file(outFile()).text()).toBe("hello");
    expect(next.err.text()).not.toContain("denied");
  });

  test("n: reject; the call does not run and the model is told", async () => {
    const h = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("understood")],
      stdin: scriptedStdin(["write a file", "n", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(await Bun.file(outFile()).exists()).toBe(false);
    expect(h.out.text()).toMatch(/^ {2}denied: the user rejected this call/m);
    expect(JSON.stringify(h.llm.requests[1]!.messages)).toContain("Permission denied");
    expect(await Bun.file(permissionsPath(sb.home, sb.cwd)).exists()).toBe(false);
  });

  test("numbers pick an option: 2 is always, 4 is reject", async () => {
    const always = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("ok")],
      stdin: scriptedStdin(["go", "2", "/exit"]),
    });
    await runCli(["chat"], always.deps);
    expect(await Bun.file(outFile()).exists()).toBe(true);
    expect(await Bun.file(permissionsPath(sb.home, sb.cwd)).exists()).toBe(true);

    await Bun.file(outFile()).delete();
    await Bun.file(permissionsPath(sb.home, sb.cwd)).delete();
    const reject = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("ok")],
      stdin: scriptedStdin(["go", "4", "/exit"]),
    });
    await runCli(["chat"], reject.deps);
    expect(await Bun.file(outFile()).exists()).toBe(false);
  });

  test("an invalid answer is asked again; 'a' is refused when always is not offered", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, {
      memory: mem,
      turns: [toolCallTurn([{ id: "f1", name: "fake_forget", args: {} }]), textReply("ok")],
      stdin: scriptedStdin(["forget it", "maybe", "a", "y", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    const out = h.out.text();
    // Irreversible: only once / reject are listed, and the prompt and the error name exactly those letters.
    expect(out).toContain("Choose 1-2 or y/n: ");
    expect(out).toContain("Please answer with a number 1-2, y or n.");
    expect(out).not.toContain("a or n");
    expect(out).toContain("Always is not offered for this call.");
    expect(out).not.toContain("for this session");
    expect(out).toContain("1) Allow once");
    expect(out).toContain("2) Reject");
    expect(out).not.toContain("Always allow");
    expect(mem.calls.forgetArgs).toHaveLength(1);
  });

  test("s: allow write for this session, asked once, nothing saved; a new session asks again", async () => {
    const second = { id: "w2", name: "write", args: { path: "out2.txt", content: "two" } };
    const h = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("one"), toolCallTurn([second]), textReply("two")],
      stdin: scriptedStdin(["first", "s", "second", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text().match(/Permission needed/g)).toHaveLength(1);
    expect(await Bun.file(outFile()).text()).toBe("hello");
    expect(await Bun.file(join(sb.cwd, "out2.txt")).text()).toBe("two");
    expect(await Bun.file(permissionsPath(sb.home, sb.cwd)).exists()).toBe(false);

    const next = makeHarness(sb, {
      turns: [toolCallTurn([second]), textReply("again")],
      stdin: scriptedStdin(["third", "n", "/exit"]),
    });
    await runCli(["chat"], next.deps);
    expect(next.out.text()).toContain("Permission needed (write)");
  });

  test("a memory tool that is not irreversible is allowed without asking", async () => {
    await writeTestConfig(sb, { memory: "fake" });
    const mem = fakeMemory();
    const h = makeHarness(sb, {
      memory: mem,
      turns: [toolCallTurn([{ id: "n1", name: "fake_note", args: { text: "t" } }]), textReply("ok")],
      stdin: scriptedStdin(["note it", "/exit"]),
    });
    expect(await runCli(["chat"], h.deps)).toBe(0);
    expect(h.out.text()).not.toContain("Permission needed");
    expect(mem.calls.noteArgs).toHaveLength(1);
  });

  test("--allow lets a call through without a question", async () => {
    const h = makeHarness(sb, {
      turns: [toolCallTurn([WRITE]), textReply("ok")],
      stdin: scriptedStdin(["go", "/exit"]),
    });
    expect(await runCli(["chat", "--allow", "write"], h.deps)).toBe(0);
    expect(h.out.text()).not.toContain("Permission needed");
    expect(await Bun.file(outFile()).exists()).toBe(true);
  });
});

describe("karsa chat: Ctrl+C", () => {
  test("while a turn runs it aborts the turn, and the chat goes on", async () => {
    const stdin = openStdin();
    const h = makeHarness(sb, {
      turns: [waitUntilAborted([{ type: "text_delta", text: "thinking..." }]), textReply("back again")],
      stdin,
    });
    const done = runCli(["chat"], h.deps);
    stdin.write("slow question\n");
    await waitFor(() => h.out.text().includes("thinking..."), "the answer to start");
    h.interrupt();
    await waitFor(() => h.out.text().includes("Cancelled"), "the turn to be cancelled");
    stdin.write("next question\n");
    await waitFor(() => h.out.text().includes("back again"), "the next answer");
    stdin.end("/exit\n");
    expect(await done).toBe(0);
  });

  test("while waiting for a permission answer it cancels the question and swallows no later line", async () => {
    const stdin = openStdin();
    const h = makeHarness(sb, { turns: [toolCallTurn([WRITE]), textReply("answer-two")], stdin });
    const done = runCli(["chat"], h.deps);
    stdin.write("write it\n");
    await waitFor(() => h.out.text().includes("Permission needed"), "the permission question");
    h.interrupt();
    await waitFor(() => h.out.text().includes("Cancelled"), "the turn to be cancelled");
    expect(await Bun.file(outFile()).exists()).toBe(false);
    // This line must be read as a prompt, not as the answer to the cancelled question.
    stdin.write("second prompt\n");
    await waitFor(() => h.out.text().includes("answer-two"), "the second prompt to be answered");
    stdin.end("/exit\n");
    expect(await done).toBe(0);
    expect(h.llm.requests.at(-1)!.messages.at(-1)).toMatchObject({ role: "user" });
    expect(JSON.stringify(h.llm.requests.at(-1)!.messages.at(-1))).toContain("second prompt");
  });

  test("at the prompt it leaves with exit code 130", async () => {
    const stdin = openStdin();
    const h = makeHarness(sb, { turns: [], stdin });
    const done = runCli(["chat"], h.deps);
    await waitFor(() => h.out.text().includes("> "), "the prompt");
    h.interrupt();
    expect(await done).toBe(130);
  });
});
