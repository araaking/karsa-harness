// The `write` tool that goes through an ACP client: the user's open buffer is not overwritten unseen (BUG-01).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientFs } from "../../src/acp";
import { createFileStateStore } from "../../src/core";
import { clientReadTool, clientWriteTool } from "../../src/cli/frontends/acp/acp-client-tools";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "karsa-acp-write-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(buffers: Record<string, string>, readError = "Resource not found") {
  const writes: string[] = [];
  const fs: ClientFs = {
    canRead: true,
    canWrite: true,
    async readTextFile(path) {
      const text = buffers[path];
      if (text === undefined) throw new Error(readError);
      return text;
    },
    async writeTextFile(path, content) {
      buffers[path] = content;
      writes.push(content);
    },
  };
  const state = createFileStateStore();
  const signal = new AbortController().signal;
  const run = async (tool: ReturnType<typeof clientReadTool>, args: object) => {
    const r = await tool.execute("1", args, signal);
    return { failed: r.isError === true, text: r.content.map((c) => ("text" in c ? c.text : "")).join("") };
  };
  const read = clientReadTool(fs, dir, state);
  const write = clientWriteTool(fs, dir, state);
  return { writes, read: (args: object) => run(read, args), write: (content: string) => run(write, { path: "a.md", content }) };
}

describe("write through an ACP client", () => {
  const file = () => join(dir, "a.md");

  test("a buffer the user changed after the read is not overwritten", async () => {
    const buffers = { [file()]: "one\n" };
    const t = setup(buffers);
    await t.read({ path: "a.md" });
    buffers[file()] = "one\nmine\n";
    expect(await t.write("two\n")).toMatchObject({ failed: true, text: expect.stringContaining("changed on disk since you last read it") });
    expect(t.writes).toEqual([]);
    await t.read({ path: "a.md" });
    expect((await t.write("two\n")).failed).toBe(false);
    // Its own write counts as seen.
    expect((await t.write("three\n")).failed).toBe(false);
    expect(t.writes).toEqual(["two\n", "three\n"]);
  });

  test("a file that was never read, or only in part, is not overwritten", async () => {
    const t = setup({ [file()]: "one\ntwo\nthree\n" });
    expect(await t.write("x")).toMatchObject({ failed: true, text: expect.stringContaining("have not read it") });
    await t.read({ path: "a.md", limit: 1 });
    expect(await t.write("x")).toMatchObject({ failed: true, text: expect.stringContaining("only read in part") });
    expect(t.writes).toEqual([]);
  });

  test("a new file is written, however the client says that there is none", async () => {
    for (const error of ["Resource not found", "ENOENT: no such file", "Internal error"]) {
      const t = setup({}, error);
      expect([error, (await t.write("new\n")).failed, t.writes]).toEqual([error, false, ["new\n"]]);
    }
  });

  test("an error reading a file that is on disk stops the write", async () => {
    writeFileSync(file(), "precious\n");
    const t = setup({}, "Internal error");
    expect(await t.write("x")).toMatchObject({ failed: true, text: expect.stringContaining("Cannot check") });
    expect(t.writes).toEqual([]);
  });
});
