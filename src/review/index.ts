// Background review ("self-improvement"): nudge counters, a digest of the conversation, review
// prompts, and the reviewer that runs a separate agent over them. Imports only core.

export { digestHistory, DIGEST_TAIL } from "./digest";
export { Nudges, type NudgeOptions, type PromptSummary, type ReviewKind } from "./nudge";
export { buildReviewPrompt, NOTHING_TO_SAVE } from "./prompts";
export {
  createReviewer,
  REVIEW_IDLE_MS,
  type FinishOptions,
  type FinishResult,
  type ReviewAgent,
  type ReviewOutcome,
  type ReviewRequest,
  type ReviewRun,
  type ReviewSource,
  type Reviewer,
  type ReviewerOptions,
} from "./reviewer";
