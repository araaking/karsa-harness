// Structured question tool (`ask_user`): lets the model ask the user one focused question with
// optional choices (max 6) and optional free-text input. Without an interactive callback
// (`karsa run`), it fails politely so the model decides or reports the blocker.

import { Type } from "@sinclair/typebox";
import type { AskUser } from "../core/hooks";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { errorResult, textResult, validate } from "./util";

export const ASK_USER_TOOL = "ask_user";
export const MAX_ASK_USER_OPTIONS = 6;

const optionSchema = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 64 }),
  label: Type.String({ minLength: 1, maxLength: 200 }),
});

const schema = Type.Object({
  question: Type.String({ minLength: 1, description: "One clear question for the user." }),
  options: Type.Optional(
    Type.Array(optionSchema, {
      maxItems: MAX_ASK_USER_OPTIONS,
      description: "Optional choices (at most 6).",
    }),
  ),
  allowFreeText: Type.Optional(
    Type.Boolean({ description: "Whether the user may type a custom answer (default true)." }),
  ),
});

export function createAskUserTool(ask: AskUser | undefined): Tool {
  return {
    name: ASK_USER_TOOL,
    readOnly: true,
    waitsForUser: true,
    description:
      "Ask the user one short question (with up to 6 optional choices and optional free text) when a decision cannot be made from the repo alone.",
    parameters: schema,
    describe(params): ToolDescription {
      const v = validate(ASK_USER_TOOL, schema, params);
      const q = v.ok ? v.value.question : String((params as { question?: unknown } | null)?.question ?? "");
      return { action: ASK_USER_TOOL, resource: "", summary: `Ask user: ${q.slice(0, 120)}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate(ASK_USER_TOOL, schema, params);
      if (!v.ok) return errorResult(v.error);
      if (!ask) {
        return errorResult("no interactive user is available; decide yourself or report the blocker");
      }
      const ac = new AbortController();
      const onAbort = () => ac.abort();
      if (signal) {
        if (signal.aborted) ac.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      try {
        const answer = await ask(
          {
            question: v.value.question,
            ...(v.value.options !== undefined ? { options: v.value.options } : {}),
            ...(v.value.allowFreeText !== undefined ? { allowFreeText: v.value.allowFreeText } : {}),
          },
          ac.signal,
        );
        if (answer.kind === "cancelled") {
          return errorResult("The user cancelled the question without answering.");
        }
        if (answer.kind === "option") {
          const hit = v.value.options?.find((o) => o.id === answer.id);
          return textResult(
            hit ? `User selected: ${hit.label} (id: ${hit.id})` : `User selected option: ${answer.id}`,
            { kind: "option", id: answer.id },
          );
        }
        return textResult(`User answered: ${answer.text}`, { kind: "text", text: answer.text });
      } catch (e) {
        return errorResult(`Could not ask the user: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
  };
}
