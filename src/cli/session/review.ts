// Wires the background reviewer (src/review) to a chat session: which tools a review gets, the gate
// it runs under, its own log, and the one-line notice when it saved something.

import { readdir } from "node:fs/promises";
import { DEFAULT_CURATOR_INTERVAL, reviewLogPath, reviewsDir, type Config } from "../../config";
import { Agent, createFileSink, type Hooks, type Tool } from "../../core";
import type { LlmClient, Usage } from "../../llm";
import { createGate, createMemoryRuleStore, type GateOptions } from "../../permissions";
import { errorMessage } from "../../shared/errors";
import { stagedSkillManage } from "../../skills";
import { callBringsOutsideText } from "./outside-text";
import { snapshotSkills } from "../store/skill-snapshots";
import type { SpendMeter } from "../store/spend";
import {
  createReviewer,
  REVIEW_IDLE_MS,
  type ReviewKind,
  type ReviewOutcome,
  type ReviewRequest,
  type ReviewRun,
  type Reviewer,
} from "../../review";

export const SKILL_MANAGE = "skill_manage";
export const SKILL_VIEW = "skill_view";
export const SKILLS_LIST = "skills_list";

export const MAX_REVIEW_MEMORY_WRITES = 3;
/** Starts every text a review saves, so a later session can tell it from what the user stated. */
const REVIEW_SOURCE_TAG = "[src:review]";

/** Tests set `idleMs` to 0 so a due review starts as soon as a prompt ends. */
export const reviewTiming = { idleMs: REVIEW_IDLE_MS };

/** Everything a review agent is built from; assembled once per session by `openSession`. */
export interface ReviewKit {
  llm: LlmClient;
  model: string;
  /** The same static system prompt as the main agent (so a provider's prompt cache is shared). */
  system: string;
  cwd: string;
  /** The session folder; review logs go to `<dir>/reviews/<n>.jsonl`. */
  dir: string;
  /** Gives each review log its own number when more than one reviewer numbers them. */
  claimIndex?: (wanted: number) => number;
  sessionId: string;
  /** The user's skills folder; snapshotted before curator runs when set. */
  skillsDir?: string;
  /** Where skill snapshots go (`<home>/skills-backups`). Required for snapshotting. */
  skillsBackupsDir?: string;
  /** `read`, limited to the working directory by the gate. */
  readTool: Tool;
  /** `skill_view` and `skill_manage`; empty when skills are off. */
  skillTools: Tool[];
  /** The memory session's tools; empty for the `none` provider. */
  memoryTools: Tool[];
  /** The permission rules from the config (deny rules still apply to a review). */
  rules: GateOptions["rules"];
  platform?: NodeJS.Platform;
  maxIterations: number;
  contextWindow?: number;
  costOf: (model: string, usage: Usage) => number | undefined;
  now: () => number;
  onWarning: (message: string) => void;
  /** Records what a review costs and holds it to the spend caps. */
  spend?: SpendMeter;
}

/**
 * The tools a review agent is given, which is also its whitelist (any other tool is "unknown"):
 * `read`, the skill tools when skills are on, and the memory tools that are not irreversible when
 * the review covers memory.
 */
export function reviewTools(kit: ReviewKit, kind: ReviewKind): Tool[] {
  const memory = kind === "skill" || kind === "curate" ? [] : kit.memoryTools.filter((t) => !t.irreversible);
  return [kit.readTool, ...kit.skillTools, ...memory];
}

/** Memory writes of one review run: marked with their source and at most {@link MAX_REVIEW_MEMORY_WRITES}. */
function limitedMemoryTool(tool: Tool, budget: { writes: number }): Tool {
  return {
    ...tool,
    async execute(id, params, signal, onUpdate) {
      if (budget.writes >= MAX_REVIEW_MEMORY_WRITES) {
        const text = `A review saves at most ${MAX_REVIEW_MEMORY_WRITES} memory changes. Stop saving.`;
        return { content: [{ type: "text", text }], isError: true };
      }
      budget.writes++;
      let args = params;
      if (typeof params === "object" && params !== null && !Array.isArray(params)) {
        const marked: Record<string, unknown> = { ...params };
        for (const key of ["text", "content"]) {
          if (typeof marked[key] === "string") marked[key] = `${REVIEW_SOURCE_TAG} ${marked[key]}`;
        }
        args = marked;
      }
      const result = await tool.execute(id, args, signal, onUpdate);
      if (result.isError) budget.writes--;
      return result;
    },
  };
}

/** The review's tools as they run unattended: skill changes stay pending, memory writes are limited. */
function unattended(tools: Tool[], autoAcceptSkills: boolean): Tool[] {
  const budget = { writes: 0 };
  return tools.flatMap((tool) => {
    if (tool.name === SKILL_MANAGE) {
      // Fails closed: a tool that cannot keep changes pending is not given to the review.
      const staged = autoAcceptSkills ? tool : stagedSkillManage(tool);
      return staged ? [staged] : [];
    }
    if (tool.name === "read" || tool.name === SKILL_VIEW || tool.name === SKILLS_LIST || tool.readOnly) return [tool];
    return [limitedMemoryTool(tool, budget)];
  });
}

/**
 * The gate of a review: unattended (nothing is ever asked), `skill_manage` explicitly allowed;
 * `read` inside the working directory, `skill_view`/`skills_list` and non-irreversible memory
 * tools by default; everything else that would ask is denied.
 *
 * Deleting a skill is the curator's consolidation tool and nobody else's: in every non-curate
 * review kind a `skill_manage delete` is denied here even though skill_manage is allowed —
 * enforcement must not rest on the review prompt merely saying "never delete".
 */
export function reviewGate(kit: ReviewKit, tools: readonly Tool[], kind?: ReviewKind): Hooks["beforeToolCall"] {
  const memoryNames = new Set(kit.memoryTools.filter((t) => !t.irreversible).map((t) => t.name));
  const skillNames = new Set(kit.skillTools.map((t) => t.name));
  const inner = createGate({
    cwd: kit.cwd,
    mode: "unattended",
    rules: kit.rules,
    allow: skillNames.has(SKILL_MANAGE) ? [SKILL_MANAGE] : [],
    allowAll: false,
    store: createMemoryRuleStore(),
    irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
    defaultAllowTools: new Set([
      ...memoryNames,
      ...(skillNames.has(SKILL_VIEW) ? [SKILL_VIEW] : []),
      ...(skillNames.has(SKILLS_LIST) ? [SKILLS_LIST] : []),
    ]),
    knownTools: new Set(tools.map((t) => t.name)),
    ...(kit.platform ? { platform: kit.platform } : {}),
  });
  return async (call, signal) => {
    if (call.name === SKILL_MANAGE) {
      const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
      // Nobody is there to approve what a remote URL puts into a persistent skill, and a reviewer
      // steered by injected tool output must not be able to fetch or install remote instructions.
      // It can still create or patch a skill from the conversation it reviews.
      if (args.action === "import_url") {
        return {
          decision: "deny",
          source: "unattended",
          reason: "a review never imports a skill from a URL (import_url needs a person to approve it); create or patch the skill from the conversation instead",
        };
      }
    }
    if (kind !== "curate" && call.name === SKILL_MANAGE) {
      const args = (typeof call.args === "object" && call.args !== null ? call.args : {}) as Record<string, unknown>;
      if (args.action === "delete") {
        return {
          decision: "deny",
          source: "unattended",
          reason: "only a curator review may delete skills; ordinary reviews never delete (delete the skill folder by hand if it must go)",
        };
      }
    }
    return inner(call, signal);
  };
}

/** Builds the review agent for one run: its own log, the digest as history, a bounded number of model calls. */
export function createReviewRun(
  kit: ReviewKit,
  request: ReviewRequest,
  options: { autoAcceptSkills?: boolean } = {},
): ReviewRun {
  // Snapshot-before-curate: the curator may merge/delete skills; `karsa skills undo` restores.
  // Synchronous and best-effort: a failed snapshot warns, never blocks, and adjusts the curator prompt.
  let snapshotTaken = true;
  if (request.kind === "curate") {
    if (kit.skillsDir !== undefined && kit.skillsBackupsDir !== undefined) {
      try {
        snapshotTaken = snapshotSkills(kit.skillsDir, kit.skillsBackupsDir, { now: kit.now }) !== undefined;
      } catch (e) {
        snapshotTaken = false;
        kit.onWarning(`skill snapshot before curator failed: ${errorMessage(e)}`);
      }
    } else {
      snapshotTaken = false;
    }
  }
  const tools = unattended(reviewTools(kit, request.kind), options.autoAcceptSkills === true);
  const index = kit.claimIndex?.(request.index) ?? request.index;
  const logPath = reviewLogPath(kit.dir, index);
  const agent = new Agent({
    llm: kit.llm,
    model: kit.model,
    system: kit.system,
    tools,
    sessionId: `${kit.sessionId}-review-${index}`,
    cwd: kit.cwd,
    limits: {
      maxTurns: kit.maxIterations,
      ...(kit.contextWindow !== undefined ? { contextWindow: kit.contextWindow } : {}),
    },
    // No onTurnEnd: a review is never captured as a memory episode.
    hooks: {
      beforeToolCall: reviewGate(kit, tools, request.kind),
      ...(kit.spend ? { spendCheck: () => kit.spend!.load(kit.model) } : {}),
    },
    sink: createFileSink(logPath),
    costOf: kit.costOf,
    now: kit.now,
    onInternalError: (e) => kit.onWarning(`internal error in a review: ${errorMessage(e)}`),
    resume: { messages: request.history, lastSeq: 0, headerWritten: false },
  });
  kit.spend?.follow(agent, "review");
  return { agent, logPath, toolNames: tools.map((t) => t.name), snapshotTaken };
}

/** Number of the highest review log that exists in the session folder (0 when none). */
export async function lastReviewIndex(dir: string): Promise<number> {
  let names: string[];
  try {
    names = await readdir(reviewsDir(dir));
  } catch {
    return 0;
  }
  let max = 0;
  for (const name of names) {
    const m = /^(\d+)\.jsonl$/.exec(name);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** "skill_manage create foo" for a skill write; the tool name for a memory write; `undefined` for a read. */
export function saveLabel(memoryTools: readonly Tool[], toolName: string, args: unknown): string | undefined {
  if (toolName === SKILL_MANAGE) {
    const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
    return [SKILL_MANAGE, str(a.action), str(a.name)].filter((p) => p !== "").join(" ");
  }
  // Only skill_manage and the memory tools that are not read-only save anything.
  return memoryTools.some((t) => t.name === toolName && !t.readOnly) ? toolName : undefined;
}

/** `a, b x2, c` in first-seen order. */
export function groupLabels(labels: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const l of labels) counts.set(l, (counts.get(l) ?? 0) + 1);
  return [...counts].map(([label, n]) => (n > 1 ? `${label} x${n}` : label)).join(", ");
}

/** How to accept the skill changes among the labels of a review; empty when it made none. */
function acceptHint(saved: readonly string[]): string {
  const prefix = `${SKILL_MANAGE} `;
  const names = [...new Set(saved.filter((l) => l.startsWith(prefix)).map((l) => l.slice(l.lastIndexOf(" ") + 1)))];
  if (names.length === 0) return "";
  return names.length === 1
    ? ` (pending, accept with: karsa skills accept ${names[0]})`
    : " (pending, see: karsa skills pending)";
}

/**
 * One line for a finished review: what it saved, plus its cost when known and above zero.
 * `undefined` when it saved nothing and did not fail (a review that finds nothing is silent).
 */
export function formatReviewNotice(outcome: ReviewOutcome, autoAcceptSkills = false): string | undefined {
  if (outcome.saved.length > 0) {
    const cost = outcome.costUsd !== undefined && outcome.costUsd > 0 ? ` | $${outcome.costUsd.toFixed(4)}` : "";
    const hint = autoAcceptSkills ? "" : acceptHint(outcome.saved);
    return `[review: ${groupLabels(outcome.saved)}${hint}${cost}]`;
  }
  if (outcome.reason === "error") return `[review failed: ${outcome.error ?? "unknown error"}]`;
  return undefined;
}

export interface StartReviewerOptions {
  /** The main agent. */
  agent: Agent;
  kit: ReviewKit;
  config: Config["review"];
  /** Receives one line per notable review (see `formatReviewNotice`). */
  notice: (line: string) => void;
}

/**
 * Creates the reviewer of a chat session, or `undefined` when it is off: `[review] enabled = false`,
 * or no kind can run (no memory tools and no skills, or both intervals 0).
 */
export async function startReviewer(opts: StartReviewerOptions): Promise<Reviewer | undefined> {
  const { agent, kit, config } = opts;
  if (!config.enabled) return undefined;
  const { autoAcceptSkills } = config;
  const reviewer = createReviewer({
    source: agent,
    createRun: (request) => createReviewRun(kit, request, { autoAcceptSkills }),
    omitResult: callBringsOutsideText,
    idleMs: reviewTiming.idleMs,
    memoryPossible: kit.memoryTools.length > 0,
    skillPossible: kit.skillTools.length > 0,
    memoryInterval: config.memoryInterval,
    skillInterval: config.skillInterval,
    curatorInterval: config.curatorInterval ?? DEFAULT_CURATOR_INTERVAL,
    startIndex: await lastReviewIndex(kit.dir),
    labelSave: (name, args) => saveLabel(kit.memoryTools, name, args),
    saveKind: (name) => {
      if (name === SKILL_MANAGE) return "skill";
      const memoryNames = kit.memoryTools.filter((t) => !t.readOnly).map((t) => t.name);
      return memoryNames.includes(name) ? "memory" : undefined;
    },
    onOutcome: (outcome) => {
      const line = formatReviewNotice(outcome, autoAcceptSkills);
      if (line) opts.notice(line);
    },
    onInternalError: (e) => kit.onWarning(`review: ${errorMessage(e)}`),
  });
  if (!reviewer.available) {
    reviewer.dispose();
    return undefined;
  }
  return reviewer;
}
