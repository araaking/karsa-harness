// The `subagent` tool: the main agent can delegate a self-contained task to a fresh agent
// (same model unless configured otherwise, its own bounded loop, no session log of its own)
// and gets the child's final answer back as the tool result. The child never gets the
// `subagent` tool itself, so delegation is one level deep.

import { Type } from "@sinclair/typebox";
import type { Tool, ToolDescription, ToolResult } from "../../core";
import type { StopReason } from "../../core";

export const SUBAGENT_TOOL = "subagent";

export interface SubagentOutcome {
  text: string;
  modelCalls: number;
  costUsd: number | undefined;
  stopReason: StopReason;
}

export type RunSubagent = (prompt: string, signal?: AbortSignal) => Promise<SubagentOutcome>;

const schema = Type.Object({
  prompt: Type.String({
    minLength: 1,
    description:
      "The complete task for the sub-agent, written as if to a colleague who sees none of this conversation: goal, relevant files/paths, and what the final answer must contain.",
  }),
});

function firstLine(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export function createSubagentTool(run: RunSubagent): Tool {
  return {
    name: SUBAGENT_TOOL,
    description:
      "Delegate one self-contained task to a sub-agent with its own conversation, the same tools, and a bounded number of model calls. " +
      "Use it for a well-defined chunk of work whose intermediate steps you do not need to watch (research a question, explore a folder, try an approach in isolation). " +
      "The sub-agent sees only the prompt you give it, so include everything it needs. It returns its final answer as this tool's result.",
    parameters: schema,
    describe(params): ToolDescription {
      const p = (typeof params === "object" && params !== null ? params : {}) as { prompt?: unknown };
      const prompt = typeof p.prompt === "string" ? p.prompt : "";
      return { action: SUBAGENT_TOOL, resource: firstLine(prompt, 80), summary: `Subagent: ${firstLine(prompt)}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
      if (prompt === "") {
        return { content: [{ type: "text", text: "The subagent needs a prompt: the complete task to delegate." }], isError: true };
      }
      let outcome: SubagentOutcome;
      try {
        outcome = await run(prompt, signal);
      } catch (e) {
        return {
          content: [{ type: "text", text: `The subagent failed: ${e instanceof Error ? e.message : String(e)}` }],
          isError: true,
        };
      }
      const cost =
        outcome.costUsd === undefined
          ? ", cost unknown"
          : outcome.costUsd > 0
            ? `, $${outcome.costUsd.toFixed(4)}`
            : "";
      // Anything but a normal finish (turn limit, token limit, cost cap, refusal, cancel, error)
      // means the text is a partial note, not a final answer: flag it so the parent does not
      // take it for a finished result.
      const isError = outcome.stopReason !== "end_turn";
      const stopped = isError ? `, stopped: ${outcome.stopReason}` : "";
      const footer = `[subagent: ${outcome.modelCalls} model call${outcome.modelCalls === 1 ? "" : "s"}${cost}${stopped}]`;
      return {
        content: [{ type: "text", text: outcome.text !== "" ? `${outcome.text}\n${footer}` : footer }],
        details: { modelCalls: outcome.modelCalls, costUsd: outcome.costUsd, stopReason: outcome.stopReason },
        ...(isError ? { isError: true } : {}),
      };
    },
  };
}
