// Size limits, image checks, unique names and the clean-up of servers started through a launcher.

import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { connectMcpServers, MAX_DESCRIPTION_CHARS, type ConnectOptions, type McpServerInput, type McpTools } from "../../src/mcp";
import { unframe } from "../support/mcp-frame";

const FAKE = join(import.meta.dir, "fake-server.ts");
const STUBBORN = join(import.meta.dir, "stubborn-server.ts");

const running: McpTools[] = [];
afterEach(async () => {
  await Promise.all(running.splice(0).map((r) => r.stop()));
});

const fake = (name: string, ...flags: string[]): McpServerInput => ({ name, command: process.execPath, args: [FAKE, ...flags], env: {} });

async function connect(servers: McpServerInput[], over: Partial<ConnectOptions> = {}) {
  const warnings: string[] = [];
  const mcp = await connectMcpServers(servers, {
    cwd: import.meta.dir,
    env: process.env,
    onWarning: (m) => warnings.push(m),
    ...over,
  });
  running.push(mcp);
  const tool = (name: string) => mcp.tools.find((t) => t.name === name)!;
  return { mcp, warnings, tool };
}

const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

describe("limits", () => {
  test("a result goes through the injected cap; images stay", async () => {
    const seen: number[] = [];
    const capText = (t: string) => {
      seen.push(t.length);
      return t.length > 100 ? "[cut]" : t;
    };
    const { tool } = await connect([fake("f", "--oversized")], { capText });
    // The frame goes around the cut text, after the cap: the closing marker is never cut away.
    expect(unframe(textOf(await tool("mcp__f__big").execute("1", {})), "mcp:f:big")).toBe("[cut]");
    expect(seen[0]).toBeGreaterThan(30_000);
    const mixed = await tool("mcp__f__mixed").execute("2", {});
    expect(mixed.content.filter((c) => c.type === "image")).toHaveLength(1);
  });

  test("an image that is not a supported format becomes a text note", async () => {
    const { tool } = await connect([fake("f", "--oversized")]);
    const r = await tool("mcp__f__bad_image").execute("1", {});
    expect(r.content.map((c) => c.type)).toEqual(["text"]);
    expect(textOf(r)).toContain("SVG is not supported");
  });

  test("an image over the size limit becomes a text note", async () => {
    const { tool } = await connect([fake("f")], { maxImageBytes: 4 });
    const r = await tool("mcp__f__mixed").execute("1", {});
    expect(r.content.some((c) => c.type === "image")).toBe(false);
    expect(textOf(r)).toContain("the limit is");
  });

  test("a long description is cut and a tool with a huge schema is skipped with a warning", async () => {
    const { tool, warnings } = await connect([fake("f", "--oversized")]);
    expect(tool("mcp__f__big").description.length).toBe(MAX_DESCRIPTION_CHARS);
    expect(tool("mcp__f__wide")).toBeUndefined();
    expect(warnings).toEqual([expect.stringContaining('"wide" of "f" was skipped')]);
  });

  test("names already taken in the session are not used again", async () => {
    const { mcp } = await connect([fake("f")], { takenNames: ["mcp__f__echo"] });
    const names = mcp.tools.map((t) => t.name);
    expect(names).not.toContain("mcp__f__echo");
    expect(names).toContain("mcp__f__echo_2");
  });
});

describe("shutdown", () => {
  test.skipIf(process.platform === "win32")("a server started through a launcher is gone after stop()", async () => {
    const launched: McpServerInput = { name: "l", command: "sh", args: ["-c", `"${process.execPath}" "${STUBBORN}"; true`], env: {} };
    const { mcp, tool } = await connect([launched], { shutdownGraceMs: 200 });
    const pid = JSON.parse(unframe(textOf(await tool("mcp__l__who").execute("1", {})))).pid as number;
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    await mcp.stop();
    const until = Date.now() + 3_000;
    while (alive() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(alive()).toBe(false);
  }, 20_000);
});
