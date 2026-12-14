import { describe, expect, test } from "bun:test";
import { estimateToolSpecsTokens, minifyToolParameters, type Tool } from "../../src/core";
import { textReply, toolCallTurn } from "../support/fake-llm";
import { makeAgent, textTool } from "../support/agent-helpers";

const described: Tool = {
  ...textTool("echo", () => "ok"),
  description: "Echo back.",
  parameters: {
    type: "object",
    description: "outer param docs",
    required: ["text"],
    properties: {
      text: { type: "string", description: "the exact text" },
      nested: {
        type: "object",
        properties: { inner: { type: "integer", description: "deep doc" } },
      },
    },
  },
};

function hasDescription(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasDescription);
  if (typeof v === "object" && v !== null) {
    return Object.entries(v).some(([k, val]) => k === "description" || hasDescription(val));
  }
  return false;
}

describe("tool spec token diet", () => {
  test("nested schema descriptions are stripped on the wire, structure preserved", async () => {
    expect(hasDescription(minifyToolParameters(described.parameters))).toBe(false);
    const min = minifyToolParameters(described.parameters) as { required?: string[]; properties?: Record<string, unknown> };
    expect(min.required).toEqual(["text"]);
    expect(Object.keys(min.properties ?? {}).sort()).toEqual(["nested", "text"]);

    const { agent, llm } = makeAgent(
      [toolCallTurn([{ id: "c1", name: "echo", args: { text: "hi" } }]), textReply("done")],
      { tools: [described] },
    );
    await agent.prompt("go");
    const sent = llm.requests[0]!.tools[0]!;
    expect(sent.description).toBe("Echo back."); // the tool's own description stays
    expect(hasDescription(sent.parameters)).toBe(false);
  });

  test("estimate reflects the minified wire size, below the naive size", () => {
    const naive = Math.round(
      JSON.stringify([{ name: described.name, description: described.description, parameters: described.parameters }]).length / 4,
    );
    const est = estimateToolSpecsTokens([described]);
    expect(est).toBeGreaterThan(0);
    expect(est).toBeLessThan(naive);
  });

  test("a parameter literally named 'description' inside properties is preserved", () => {
    const schema = {
      type: "object",
      description: "tool schema docs",
      required: ["description"],
      properties: {
        description: { type: "string", description: "docs about description field" },
        nested: {
          type: "object",
          properties: {
            description: { type: "string", description: "nested field docs" },
          },
        },
      },
    };
    const min = minifyToolParameters(schema) as {
      description?: unknown;
      properties?: {
        description?: { type?: string; description?: unknown };
        nested?: { properties?: { description?: { type?: string; description?: unknown } } };
      };
    };
    expect(min.description).toBeUndefined();
    expect(min.properties?.description).toEqual({ type: "string" });
    expect(min.properties?.nested?.properties?.description).toEqual({ type: "string" });
  });
});
