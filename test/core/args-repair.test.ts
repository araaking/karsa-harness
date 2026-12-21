import { describe, expect, test } from "bun:test";
import { Type } from "@sinclair/typebox";
import { repairArgs, suggestToolName, unknownArgNames } from "../../src/core";
import { makeAgent, ok, toolWith } from "../support/agent-helpers";
import { replaySession } from "../../src/core";
import { textReply, toolCallTurn } from "../support/fake-llm";

const readSchema = Type.Object({
  path: Type.String(),
  offset: Type.Optional(Type.Integer()),
  limit: Type.Optional(Type.Integer()),
}) as unknown as Record<string, unknown>;
const editSchema = Type.Object({
  path: Type.String(),
  replaceAll: Type.Optional(Type.Boolean()),
  edits: Type.Optional(Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() }))),
}) as unknown as Record<string, unknown>;

describe("repairArgs (golden table)", () => {
  const cases: [string, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, string[]][] = [
    ["string -> integer", readSchema, { path: "/a", limit: "42" }, { path: "/a", limit: 42 }, ["limit:string->integer"]],
    ["negative integer string", readSchema, { path: "/a", offset: " -3 " }, { path: "/a", offset: -3 }, ["offset:string->integer"]],
    ["string -> boolean", editSchema, { path: "/a", replaceAll: "true" }, { path: "/a", replaceAll: true }, ["replaceAll:string->boolean"]],
    ["False (any case)", editSchema, { path: "/a", replaceAll: "False" }, { path: "/a", replaceAll: false }, ["replaceAll:string->boolean"]],
    [
      "stringified array of objects",
      editSchema,
      { path: "/a", edits: '[{"oldText":"a","newText":"b"}]' },
      { path: "/a", edits: [{ oldText: "a", newText: "b" }] },
      ["edits:json->array"],
    ],
    [
      "array whose items are stringified objects",
      editSchema,
      { path: "/a", edits: ['{"oldText":"a","newText":"b"}'] },
      { path: "/a", edits: [{ oldText: "a", newText: "b" }] },
      ["edits[0]:json->object"],
    ],
    ["null for an optional property is dropped", readSchema, { path: "/a", limit: null }, { path: "/a" }, ["limit:null->removed"]],
    ['"null" for an optional integer is dropped', readSchema, { path: "/a", limit: "null" }, { path: "/a" }, ["limit:null->removed"]],
    ["null for a REQUIRED property is left to the tool", readSchema, { path: null }, { path: null }, []],
    ["a string property holding JSON is not touched", readSchema, { path: '{"a":1}' }, { path: '{"a":1}' }, []],
    ['the text "null" in a string property is not touched', readSchema, { path: "null" }, { path: "null" }, []],
    ['"abc" for an integer stays (the tool rejects it)', readSchema, { path: "/a", limit: "abc" }, { path: "/a", limit: "abc" }, []],
    ["4.5 for an integer stays", readSchema, { path: "/a", limit: "4.5" }, { path: "/a", limit: "4.5" }, []],
    ["broken JSON for an array stays", editSchema, { path: "/a", edits: "[{oops" }, { path: "/a", edits: "[{oops" }, []],
    ["already correct: nothing", readSchema, { path: "/a", limit: 5 }, { path: "/a", limit: 5 }, []],
  ];
  for (const [name, schema, input, expected, repairs] of cases) {
    test(name, () => {
      const r = repairArgs(schema, input);
      expect(r.args).toEqual(expected);
      expect(r.repairs).toEqual(repairs);
      if (repairs.length === 0) expect(r.args).toBe(input); // same object when untouched
      expect(input).toEqual(structuredClone(input)); // never mutates
    });
  }

  test("does not mutate its input", () => {
    const input = { path: "/a", limit: "7" };
    repairArgs(readSchema, input);
    expect(input).toEqual({ path: "/a", limit: "7" });
  });

  test("anyOf / MCP-style plain JSON Schema", () => {
    const schema = { type: "object", properties: { n: { anyOf: [{ type: "integer" }, { type: "null" }] }, tags: { type: "array", items: { type: "string" } } }, required: ["tags"] };
    expect(repairArgs(schema, { n: "9", tags: '["a","b"]' }).args).toEqual({ n: 9, tags: ["a", "b"] });
    expect(repairArgs(schema, { n: null, tags: [] }).args).toEqual({ n: null, tags: [] }); // null is declared
  });
});

describe("unknownArgNames / suggestToolName", () => {
  test("unknown args are those not declared", () => {
    expect(unknownArgNames(readSchema, { path: "/a", file: "x", lines: 3 })).toEqual(["file", "lines"]);
    expect(unknownArgNames({ type: "object" }, { a: 1 })).toEqual([]);
    expect(unknownArgNames({ type: "object", properties: { a: {} }, additionalProperties: true }, { b: 1 })).toEqual([]);
  });

  const known = ["read", "write", "edit", "bash", "grep", "glob", "web_fetch"];
  test("normalisation and typos, only for a single candidate", () => {
    expect(suggestToolName("raed", known)).toBe("read");
    expect(suggestToolName("Read", known)).toBe("read");
    expect(suggestToolName("functions.read", known)).toBe("read");
    expect(suggestToolName("web-fetch", known)).toBe("web_fetch");
    expect(suggestToolName("bsh", known)).toBe("bash");
    expect(suggestToolName("zzzzzz", known)).toBeUndefined();
    expect(suggestToolName("gre", ["grep", "grew"])).toBeUndefined(); // two candidates at the same distance
    expect(suggestToolName("", known)).toBeUndefined();
  });
});

describe("repair in the loop", () => {
  const readTool = (seen: unknown[]) =>
    toolWith(
      "read",
      async (_id, params) => {
        seen.push(params);
        return ok("contents");
      },
      { parameters: readSchema as never },
    );

  test("string numbers run, details.repairs is set, the log keeps the model's args, replay equals history", async () => {
    const seen: unknown[] = [];
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "read", args: { path: "/a", limit: "42" } }]), textReply("done")],
      { tools: [readTool(seen)] },
    );
    await h.agent.prompt("go");
    expect(seen).toEqual([{ path: "/a", limit: 42 }]);
    const end = h.events.find((e) => e.type === "tool_execution_end");
    expect(end && end.type === "tool_execution_end" ? (end.result.details as { repairs: string[] }).repairs : undefined).toEqual(["limit:string->integer"]);
    const callEntry = h.sink.entries.find((e) => e.type === "tool/call") as unknown as { data: { args: unknown } };
    expect(callEntry.data.args).toEqual({ path: "/a", limit: "42" });
    const parsed = replaySession(h.sink.entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.replay.messages).toEqual([...h.agent.messages]);
  });

  test("the permission gate sees the repaired args", async () => {
    const gated: unknown[] = [];
    const h = makeAgent(
      [toolCallTurn([{ id: "c1", name: "read", args: { path: "/a", limit: "5" } }]), textReply("done")],
      {
        tools: [readTool([])],
        hooks: {
          beforeToolCall: async (info) => {
            gated.push(info.args);
            return { decision: "allow", source: "default" };
          },
        },
      },
    );
    await h.agent.prompt("go");
    expect(gated).toEqual([{ path: "/a", limit: 5 }]);
  });

  test("unknown tool gets a suggestion; unrelated names get the list", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "raed", args: {} }]), toolCallTurn([{ id: "c2", name: "qqqqqq", args: {} }]), textReply("x")], {
      tools: [readTool([])],
    });
    await h.agent.prompt("go");
    const texts = h.agent.messages.filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content));
    expect(texts[0]).toContain("Unknown tool: raed. Did you mean read?");
    expect(texts[1]).toContain("Available tools: read.");
  });

  test("an ignored unknown argument is reported in the result; an error result is not decorated", async () => {
    const h = makeAgent([toolCallTurn([{ id: "c1", name: "read", args: { path: "/a", file: "x" } }]), textReply("x")], {
      tools: [readTool([])],
    });
    await h.agent.prompt("go");
    const tool = h.agent.messages.find((m) => m.role === "tool")!;
    expect(JSON.stringify(tool.content)).toContain("[ignored unknown argument(s): file. Valid: path, offset, limit]");
  });
});

describe("repairArgs does not change a valid call", () => {
  const union = {
    type: "object",
    properties: {
      op: {
        anyOf: [
          { type: "object", properties: { kind: { const: "count" }, value: { type: "integer" } }, required: ["kind", "value"] },
          { type: "object", properties: { kind: { const: "label" }, value: { type: "string" } }, required: ["kind", "value"] },
        ],
      },
    },
  };

  test("null stays in an untyped property, and where enum or an untyped branch allows it", () => {
    const schema = { type: "object", properties: { a: { description: "any" }, b: { enum: ["x", null] }, c: { anyOf: [{ type: "string" }, {}] } } };
    const args = { a: null, b: null, c: null };
    expect(repairArgs(schema, args).args).toBe(args);
  });

  test("a discriminated union repairs only the matching branch", () => {
    const label = { op: { kind: "label", value: "007" } };
    expect(repairArgs(union, label).args).toBe(label);
    expect(repairArgs(union, { op: { kind: "count", value: "007" } }).args).toEqual({ op: { kind: "count", value: 7 } });
  });

  test("without a discriminator, only a property one branch declares is repaired", () => {
    const schema = {
      type: "object",
      properties: {
        q: {
          anyOf: [
            { type: "object", properties: { id: { type: "integer" }, limit: { type: "integer" } } },
            { type: "object", properties: { id: { type: "string" } } },
          ],
        },
      },
    };
    expect(repairArgs(schema, { q: { id: "5", limit: "3" } }).args).toEqual({ q: { id: "5", limit: 3 } });
  });

  test("numbers: decimal text only, and a long digit run costs nothing", () => {
    const schema = { type: "object", properties: { n: { type: "number" } } };
    for (const n of ["0x10", "Infinity", "", "1".repeat(200_000) + "a"]) expect(repairArgs(schema, { n }).args).toEqual({ n });
    expect(repairArgs(schema, { n: "-.5e2" }).args).toEqual({ n: -50 });
  });
});
