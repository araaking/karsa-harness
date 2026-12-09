import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Tool, ToolResult } from "../../src/core/types";

export async function makeTmp(): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "karsa-tools-"));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

export function textOf(r: ToolResult): string {
  return r.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

export function byName(tools: Tool[], name: string): Tool {
  const t = tools.find((x) => x.name === name);
  if (!t) throw new Error(`no tool ${name}`);
  return t;
}
