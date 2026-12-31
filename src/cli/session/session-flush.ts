// The pre-compaction memory flush (F2-12, `[review] memory_flush`): `Reviewer.flush` over the
// messages a compaction is about to drop. Every front end has it, also the ones with no background
// review (`karsa run`), so it has its own reviewer that listens to nothing and only flushes.

import type { Config } from "../../config";
import type { Agent, Hooks, Tool } from "../../core";
import { createReviewer, type Reviewer } from "../../review";
import { errorMessage } from "../deps";
import { callBringsOutsideText } from "./outside-text";
import { createReviewRun, formatReviewNotice, lastReviewIndex, saveLabel, type ReviewKit } from "./review";

export interface CompactionFlushInputs {
  config: Config["review"];
  memoryTools: readonly Tool[];
  agent: () => Agent | undefined;
  kit: () => ReviewKit | undefined;
  notice: (line: string) => void;
}

/** The `beforeCompaction` hook, or `undefined` when there is nothing to flush into or it is off. */
export function createCompactionFlush(inputs: CompactionFlushInputs): Hooks["beforeCompaction"] | undefined {
  const { config } = inputs;
  if (config.memoryFlush !== true || !config.enabled || inputs.memoryTools.length === 0) return undefined;

  let reviewer: Promise<Reviewer> | undefined;
  const create = async (agent: Agent, kit: ReviewKit): Promise<Reviewer> =>
    createReviewer({
      source: {
        subscribe: () => () => {},
        get messages() {
          return agent.messages;
        },
        logReview: (data) => agent.logReview(data),
      },
      createRun: (request) => createReviewRun(kit, request, { autoAcceptSkills: config.autoAcceptSkills }),
      omitResult: callBringsOutsideText,
      memoryPossible: true,
      memoryInterval: 1,
      skillPossible: false,
      skillInterval: 0,
      startIndex: await lastReviewIndex(kit.dir),
      labelSave: (name, args) => saveLabel(kit.memoryTools, name, args),
      onOutcome: (outcome) => {
        const line = formatReviewNotice(outcome, config.autoAcceptSkills);
        if (line) inputs.notice(line);
      },
      onInternalError: (e) => inputs.notice(`memory flush: ${errorMessage(e)}`),
    });

  return async (dropped, signal) => {
    const agent = inputs.agent();
    const kit = inputs.kit();
    if (!agent || !kit || signal.aborted) return;
    reviewer ??= create(agent, kit);
    await (await reviewer).flush?.(dropped, signal);
  };
}
