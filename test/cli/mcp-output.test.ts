// The cap on MCP results: cut in the middle, with the full text kept in the outputs folder.

import { expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpTextCap } from "../../src/cli/session/mcp-output";

test("a long result is cut and saved whole; a short one is untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "karsa-mcp-out-"));
  try {
    const cap = createMcpTextCap(() => join(dir, "outputs"));
    expect(await cap("short")).toBe("short");
    const long = Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join("\n");
    const cut = await cap(long);
    expect(cut.split("\n").length).toBeLessThanOrEqual(2_000);
    expect(cut).toContain("line 4999");
    const [file] = await readdir(join(dir, "outputs"));
    expect(cut).toContain(file!);
    expect(await readFile(join(dir, "outputs", file!), "utf8")).toBe(long);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
