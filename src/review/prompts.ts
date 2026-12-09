// The three review prompts (memory, skill, combined), shortened from hermes-agent's
// agent/background_review.py. Plain text; the tool names available are appended per run.

import type { ReviewKind } from "./nudge";

export const NOTHING_TO_SAVE = "Nothing to save.";

const MEMORY_RULES = [
  "Save only durable knowledge that would still matter in a future session: the user's standing preferences and working style, project conventions, decisions and the reason behind them, and non-obvious facts about the environment.",
  'Save only what is grounded in this conversation (a user message or a tool result you can point to). Never infer traits or preferences from tone or topic. Never turn a one-off request into a standing preference unless the user said it is general ("always", "from now on", "remember").',
  "Do not save secrets, transient errors, task narratives, or anything the project files already document. Check first (recall) that it is not already stored; if it is, do not save it again. Save each fact once.",
];

const SKILL_RULES = [
  "A skill is instructions for doing a class of task the right way for this user: the steps in order with the concrete commands and decision points, the user's preferences for the result, and the pitfalls that cost time (each as a general rule plus one clause of why). It is not a diary of this session: no dates, ticket or PR numbers, or quoted chat as content.",
  "Prefer, in this order: (1) patch a skill that was loaded in this conversation and turned out wrong or incomplete (load it again with skill_view first, and base the patch on what it returns); (2) patch an existing skill that covers the area; (3) add a supporting file (references/<topic>.md) to an existing skill and point to it from SKILL.md; (4) create a new skill named for the class of task, never for today's task.",
  "Signals worth acting on: the user corrected your style, format or workflow; a non-trivial technique, fix or workaround emerged that a future session would want; a skill you used was wrong or outdated.",
  "Do not capture: failures that come from the environment (missing programs, unset credentials), claims that a tool does not work, one-off task narratives, or attempts that never found a working way. Never delete a skill.",
];

const MEMORY = [
  "Review the conversation above and decide whether anything is worth saving to long-term memory.",
  "",
  ...MEMORY_RULES,
  `If nothing is worth saving, reply "${NOTHING_TO_SAVE}" and stop.`,
].join("\n");

const SKILL = [
  "Review the conversation above and decide whether the skill library should change.",
  "",
  ...SKILL_RULES,
  `If the session ran smoothly and taught nothing reusable, reply "${NOTHING_TO_SAVE}" and stop.`,
].join("\n");

const COMBINED = [
  "Review the conversation above and decide what is worth saving, in two places.",
  "",
  `Memory (long-term facts): ${MEMORY_RULES.join(" ")}`,
  "",
  `Skills (how to do a class of task): ${SKILL_RULES.join("\n")}`,
  "",
  "A preference about how a task should be done belongs in exactly one place: the skill that governs the task when there is one, memory only when no skill owns it. Never both.",
  `If nothing is worth saving in either place, reply "${NOTHING_TO_SAVE}" and stop.`,
].join("\n");

/**
 * The user message that starts a review. `toolNames` are the tools the review agent really has;
 * the model is told so it does not burn model calls on tools that do not exist for it.
 */
export function buildReviewPrompt(kind: ReviewKind, toolNames: readonly string[]): string {
  const body = kind === "memory" ? MEMORY : kind === "skill" ? SKILL : COMBINED;
  const tools = toolNames.length > 0 ? toolNames.join(", ") : "none";
  return `${body}\n\nYou can only call these tools: ${tools}. Any other tool fails, so do not try it. Save only through them, and keep your final reply to one short line.`;
}
