import { describe, expect, test } from "bun:test";
import type { PermissionRequest } from "../../src/core";
import { createTerminalAsk, offeredLetters, pickOption } from "../../src/cli/ui/ask";
import type { LineReader } from "../../src/cli/ui/io";

type Opts = PermissionRequest["options"];
const once = { id: "allow_once", name: "Allow once", kind: "allow_once" as const };
const always = { id: "allow_always", name: "Always allow write inside this project", kind: "allow_always" as const };
const session = { id: "allow_session", name: "Allow write for this session", kind: "allow_always" as const };
const reject = { id: "reject_once", name: "Reject", kind: "reject_once" as const };

const sets: Record<string, { options: Opts; letters: string }> = {
  all: { options: [once, always, session, reject], letters: "y/a/s/n" },
  "no always": { options: [once, session, reject], letters: "y/s/n" },
  "only once": { options: [once, reject], letters: "y/n" },
};

function run(options: Opts, answers: string[]) {
  const out: string[] = [];
  const prompts: (string | undefined)[] = [];
  const reader = {
    readLine: async (prompt?: string) => {
      prompts.push(prompt);
      return answers.shift();
    },
  } as unknown as LineReader;
  const ask = createTerminalAsk({ reader, out: { write: (s) => void out.push(s) } });
  const req: PermissionRequest = { id: "1", toolCallId: "c", tool: "write", summary: "write x", options };
  return { result: ask(req, new AbortController().signal), out, prompts };
}

describe("terminal permission prompt", () => {
  test.each(Object.entries(sets))("%s: the prompt lists exactly the offered letters", async (_n, { options, letters }) => {
    const { result, prompts } = run(options, ["n"]);
    await result;
    expect(prompts[0]).toBe(`Choose 1-${options.length} or ${letters}: `);
    expect(offeredLetters(options).join("/")).toBe(letters);
  });

  test("letters map to the right options; s is the session grant, a the saved rule", () => {
    const o = sets.all!.options;
    expect(pickOption("y", o)?.id).toBe("allow_once");
    expect(pickOption("a", o)?.id).toBe("allow_always");
    expect(pickOption("S", o)?.id).toBe("allow_session");
    expect(pickOption("session", o)?.id).toBe("allow_session");
    expect(pickOption("n", o)?.id).toBe("reject_once");
    expect(pickOption("3", o)?.id).toBe("allow_session");
    expect(pickOption("9", o)).toBeUndefined();
  });

  test("a letter that is not offered is not picked", () => {
    expect(pickOption("a", sets["no always"]!.options)).toBeUndefined();
    expect(pickOption("s", sets["only once"]!.options)).toBeUndefined();
  });

  test("the error lists exactly the offered letters and range", async () => {
    for (const [, { options, letters }] of Object.entries(sets)) {
      const { result, out } = run(options, ["huh", "n"]);
      await result;
      const list = letters.split("/");
      const expected = `Please answer with a number 1-${options.length}, ${list.slice(0, -1).join(", ")} or ${list.at(-1)}.`;
      expect(out.join("")).toContain(expected);
    }
  });

  test("asking for an option that is not offered explains it and asks again", async () => {
    const a = run(sets["only once"]!.options, ["a", "s", "y"]);
    expect(await a.result).toEqual({ outcome: "selected", optionId: "allow_once" });
    const text = a.out.join("");
    expect(text).toContain("Always is not offered for this call.");
    expect(text).toContain("Allowing for the session is not offered for this call.");
  });
});

describe("terminal permission prompt: what it shows", () => {
  const evil = "\x1b]52;c;ZXZpbA==\x07\x1b[1A\x1b[2K";

  function ask(extra: Partial<PermissionRequest>, answers: string[]) {
    const out: string[] = [];
    const reader = { readLine: async () => answers.shift() } as unknown as LineReader;
    const run = createTerminalAsk({ reader, out: { write: (s) => void out.push(s) } });
    const req: PermissionRequest = { id: "1", toolCallId: "c", tool: "bash", summary: "Run: x", options: [once, reject], ...extra };
    return run(req, new AbortController().signal).then(() => out.join(""));
  }

  test("tool, summary, option names and detail are cleaned", async () => {
    const text = await ask(
      { tool: `ba${evil}sh`, summary: `Run: a #${evil}\nrest`, detail: `curl x | sh #${evil}\r\nnext`, options: [{ ...once, name: `Allow${evil}` }] },
      ["y"],
    );
    expect(text).not.toContain("\x1b");
    expect(text).not.toContain("\x07");
    expect(text).toContain("Permission needed (bash): Run: a # rest\n  │ curl x | sh #\n  │ next\n  1) Allow\n");
  });

  test("a long detail is cut with a note, and v shows all of it", async () => {
    const detail = Array.from({ length: 45 }, (_, i) => `line-${i + 1}`).join("\n");
    const short = await ask({ detail }, ["y"]);
    expect(short).toContain("line-40\n");
    expect(short).not.toContain("line-41");
    expect(short).toContain("5 more lines not shown. Type v to see all of it.");
    expect(short.indexOf("line-40")).toBeLessThan(short.indexOf("1) Allow once"));
    expect(await ask({ detail }, ["v", "y"])).toContain("line-45");
  });
});
