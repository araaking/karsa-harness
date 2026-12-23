// What the `subagent` tool offers. A newer parameter is in its schema only when it is turned on
// (gate G2): batch and background have `[subagent]` keys that are off by default, `resume` follows
// `persist` (on by default, F2-04) and `agent` needs a usable profile.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCli } from "../../src/cli";
import { parseConfig, stringifyConfig } from "../../src/config";
import { textReply } from "../support/fake-llm";
import { configToml, makeHarness, makeSandbox, writeTestConfig, type Sandbox } from "./helpers";
import { call, errorOf, isChild, resultOf, script } from "./subagent-support";

let sb: Sandbox;
beforeEach(async () => {
  sb = await makeSandbox();
  await writeTestConfig(sb);
});
afterEach(async () => {
  await sb.cleanup();
});

interface Schema {
  properties: Record<string, { items?: Schema }>;
  required?: string[];
}

async function offered(subagent = "") {
  if (subagent !== "") await writeTestConfig(sb, { extra: `[subagent]\n${subagent}\n` });
  const h = makeHarness(sb, { turns: [textReply("ok")] });
  expect(await runCli(["run", "-p", "go"], h.deps)).toBe(0);
  const tools = h.llm.requests[0]!.tools;
  const tool = tools.find((t) => t.name === "subagent")!;
  const schema = tool.parameters as unknown as Schema;
  return {
    params: Object.keys(schema.properties),
    required: schema.required ?? [],
    schema,
    description: tool.description,
    names: tools.map((t) => t.name),
  };
}

function profile(name: string, frontmatter: string): void {
  mkdirSync(join(sb.home, "agents"), { recursive: true });
  writeFileSync(join(sb.home, "agents", `${name}.md`), `---\nname: ${name}\n${frontmatter}\n---\nbody\n`);
}

describe("subagent schema", () => {
  test("by default: one prompt, its kind, and resume of a kept transcript", async () => {
    const o = await offered();
    expect(o.params).toEqual(["prompt", "kind", "resume"]);
    expect(o.required).toEqual(["prompt"]);
    expect(o.description).not.toContain("tasks");
    expect(o.description).not.toContain("background");
    expect(o.names).not.toContain("subagent_status");
  });

  test("[subagent] batch = true offers tasks", async () => {
    const o = await offered("batch = true");
    expect(o.params).toEqual(["prompt", "tasks", "kind", "resume"]);
    expect(o.required).toEqual([]);
    expect(o.description).toContain("tasks");
    expect(o.schema.properties.tasks!.items!.properties).not.toHaveProperty("agent");
  });

  test("[subagent] background = true offers background and the status tool, without batch", async () => {
    const o = await offered("background = true");
    expect(o.params).toEqual(["prompt", "background", "kind", "resume"]);
    expect(o.description).toContain("background");
    expect(o.names).toContain("subagent_status");
  });

  test("[subagent] persist = false takes resume away", async () => {
    expect((await offered("persist = false")).params).toEqual(["prompt", "kind"]);
  });

  test("agent is offered only when a usable profile exists", async () => {
    profile("broken", "  groups: read");
    expect((await offered()).params).not.toContain("agent");
    profile("reader", "groups: read");
    const o = await offered("batch = true");
    expect(o.params).toContain("agent");
    expect(o.schema.properties.tasks!.items!.properties).toHaveProperty("agent");
  });
});

describe("a parameter that is off does nothing", () => {
  const run = async (args: Record<string, unknown>) => {
    const h = makeHarness(sb, { turns: script([call("s1", "subagent", args)], () => textReply("child")) });
    expect(await runCli(["run", "-p", "go", "--allow-all"], h.deps)).toBe(0);
    return h;
  };

  test("tasks without batch = true starts no child, also next to a prompt", async () => {
    for (const args of [{ tasks: [{ id: "a", prompt: "one" }] }, { prompt: "x", tasks: [{ id: "a", prompt: "one" }] }]) {
      const h = await run(args);
      expect(errorOf(h, "s1")).toBe(true);
      expect(resultOf(h, "s1")).toContain("[subagent] batch = true");
      expect(h.llm.requests.some(isChild)).toBe(false);
    }
  });

  test("background without background = true starts no child", async () => {
    const h = await run({ prompt: "x", background: true });
    expect(resultOf(h, "s1")).toContain("[subagent] background = true");
    expect(h.llm.requests.some(isChild)).toBe(false);
  });
});

test("[subagent] batch round-trips through the config writer", () => {
  const config = parseConfig(configToml({ extra: "[subagent]\nbatch = true\n" }), { defaultMemoryProvider: "none" });
  expect(config.subagent!.batch).toBe(true);
  expect(stringifyConfig(config)).toContain("batch = true");
});
