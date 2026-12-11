import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGenericMcpMemoryProvider, createMemoryProvider, splitCommandLine } from "../../src/memory";
import type { MemoryProvider } from "../../src/memory";

const FIXTURE = join(import.meta.dir, "fixtures", "fake-memory-server.ts");
const SETTINGS = { command: "bun", args: ["run", FIXTURE], context_tool: "brief" };

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function tempCwd(): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "karsa-genmem-"));
  return dir;
}

describe("generic MCP memory provider", () => {
  test("the registry knows it as \"mcp\"", () => {
    const p: MemoryProvider = createMemoryProvider("mcp", SETTINGS);
    expect(p.name).toBe("mcp");
  });

  test("start exposes the server tools (minus the context tool) with annotations mapped", async () => {
    const cwd = await tempCwd();
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    const session = await provider.start({ cwd, sessionId: "s1" });
    try {
      expect(session.tools.map((t) => t.name)).toEqual(["memory__recall", "memory__remember", "memory__wipe"]);
      expect(session.tools[0]!.readOnly).toBe(true);
      expect(session.tools[2]!.irreversible).toBe(true);
      expect(session.label).toContain("bun");
      const recall = await session.tools[0]!.execute("c1", { q: "deploy" });
      expect(JSON.stringify(recall.content)).toContain("found: deploy");
      const remembered = await session.tools[1]!.execute("c2", { text: "fridays" });
      expect(JSON.stringify(remembered.content)).toContain("saved: fridays");
      const brief = await session.contextProvider!.blocks();
      expect(brief).toEqual(["<memory-context>\nFACTS: deploy is on fridays\n</memory-context>"]);
    } finally {
      await session.stop();
    }
  });

  test("a custom tool_prefix renames the tools", async () => {
    const cwd = await tempCwd();
    const provider = createGenericMcpMemoryProvider({ ...SETTINGS, tool_prefix: "brain" });
    const session = await provider.start({ cwd, sessionId: "s1" });
    try {
      expect(session.tools[0]!.name).toBe("brain__recall");
    } finally {
      await session.stop();
    }
  });

  test("doctor connects and lists what it found", async () => {
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    const checks = await provider.doctor();
    expect(checks[0]!.status).toBe("pass");
    expect(checks[0]!.detail).toContain("4 tool(s)");
    expect(checks[1]).toMatchObject({ name: "memory context tool", status: "pass" });
  });

  test("doctor fails clearly without a command, and start rejects an unknown binary", async () => {
    const noCmd = createGenericMcpMemoryProvider({});
    const checks = await noCmd.doctor();
    expect(checks[0]).toMatchObject({ status: "fail" });
    expect(checks[0]!.detail).toContain("[memory.mcp]");

    const cwd = await tempCwd();
    const broken = createGenericMcpMemoryProvider({ command: "definitely-not-a-real-binary-karsa-xyz" });
    await expect(broken.start({ cwd, sessionId: "s1" })).rejects.toThrow();
  });

  test("setup with a given command connects and reports the tools", async () => {
    const infos: string[] = [];
    const provider = createGenericMcpMemoryProvider(SETTINGS);
    await provider.setup(
      {
        info: (m) => infos.push(m),
        confirm: async () => true,
        input: async () => "",
      },
      { yes: true, cwd: await tempCwd(), options: {} },
    );
    expect(infos.join("\n")).toContain("4 tool(s)");
  });

  test("splitCommandLine handles quoting", () => {
    expect(splitCommandLine(`my server --token "a b" 'c d'`)).toEqual(["my", "server", "--token", "a b", "c d"]);
    expect(splitCommandLine("")).toEqual([]);
  });
});
