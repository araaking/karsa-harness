// The `subagent` tool: the main agent can delegate a self-contained task to a fresh agent
// (same model unless configured otherwise, its own bounded loop, no session log of its own)
// and gets the child's final answer back as the tool result. The child never gets the
// `subagent` tool itself, so delegation is one level deep.

import { Type } from "@sinclair/typebox";
import type { StopReason, Tool, ToolDescription, ToolResult } from "../../core";
import type { ChildPool, PoolJob } from "./child-pool";
import type { TaskNode } from "./task-graph";

export const SUBAGENT_TOOL = "subagent";

export interface SubagentOutcome {
  text: string;
  modelCalls: number;
  costUsd: number | undefined;
  stopReason: StopReason;
  resumeId?: string;
}

export interface SubagentCallOptions {
  kind?: "general" | "explore";
  resume?: string;
  agent?: string;
  isolation?: "worktree";
  /** Run under an unattended permission gate (never block on interactive prompts). */
  background?: boolean;
  /** Attaches the running child's steer handle to the pool job. */
  onSteer?: (steer: (text: string) => void) => void;
}

/** A newer parameter is offered only when its feature is on; off, the schema does not have it. */
export interface SubagentToolOptions {
  pool?: ChildPool;
  /** `[subagent] batch = true`: offer `tasks`. */
  allowBatch?: boolean;
  /** `[subagent] background = true`: offer `background`. */
  allowBackground?: boolean;
  /** `[subagent] persist` (on unless turned off): offer `resume`. */
  allowResume?: boolean;
  /** At least one usable agent profile exists: offer `agent`. */
  allowAgent?: boolean;
  /** `[subagent] worktree = true`: offer `isolation: "worktree"`. */
  allowIsolation?: boolean;
}

export type RunSubagent = (prompt: string, signal?: AbortSignal, opts?: SubagentCallOptions) => Promise<SubagentOutcome>;

const kindSchema = Type.Union([Type.Literal("general"), Type.Literal("explore")]);
const agentSchema = Type.Optional(Type.String({ description: "Optional markdown agent profile name." }));

function subagentSchema(o: SubagentToolOptions) {
  const task = Type.Object({
    id: Type.String({ minLength: 1, description: "Unique short identifier for this task within the batch." }),
    prompt: Type.String({ minLength: 1, description: "Complete self-contained task prompt for this sub-agent." }),
    after: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { description: "Task ids in this batch that must complete first." }),
    ),
    kind: Type.Optional(kindSchema),
    ...(o.allowAgent ? { agent: agentSchema } : {}),
  });
  const prompt = Type.String({
    minLength: 1,
    description: `The complete task for a single sub-agent, written as if to a colleague who sees none of this conversation: goal, relevant files/paths, and what the final answer must contain.${o.allowBatch ? " Omit when passing `tasks`." : ""}`,
  });
  return Type.Object({
    prompt: o.allowBatch ? Type.Optional(prompt) : prompt,
    ...(o.allowBatch
      ? {
          tasks: Type.Optional(
            Type.Array(task, {
              minItems: 1,
              maxItems: 8,
              description:
                "Optional batch of up to 8 tasks (with optional `after` DAG dependencies) run through the child pool. Omit when passing `prompt`.",
            }),
          ),
        }
      : {}),
    ...(o.allowBackground
      ? {
          background: Type.Optional(
            Type.Boolean({ description: "Run in the background and return immediately. Manage with `subagent_status`." }),
          ),
        }
      : {}),
    kind: Type.Optional(
      Type.Union([Type.Literal("general"), Type.Literal("explore")], {
        description: 'Child profile: "general" (default) or "explore" (read-only tools only, no bash/write/edit).',
      }),
    ),
    ...(o.allowResume
      ? {
          resume: Type.Optional(
            Type.String({ description: "Resume a previous persisted sub-agent of this session by its id." }),
          ),
        }
      : {}),
    ...(o.allowAgent ? { agent: agentSchema } : {}),
    ...(o.allowIsolation
      ? {
          isolation: Type.Optional(
            Type.Literal("worktree", {
              description: "Run writer child inside an isolated git worktree (returns diff, never auto-merges).",
            }),
          ),
        }
      : {}),
  });
}

function subagentDescription(o: SubagentToolOptions): string {
  return [
    o.allowBatch
      ? "Delegate one self-contained task (`prompt`) or a batch/DAG of up to 8 tasks (`tasks`) to sub-agents with their own conversations, isolated tools, and bounded model calls."
      : "Delegate one self-contained task to a sub-agent with its own conversation, isolated tools, and a bounded number of model calls.",
    ...(o.allowBackground ? ["Set `background: true` to launch asynchronously and manage it with `subagent_status`."] : []),
    "Each sub-agent sees only the prompt you give it, so include everything it needs.",
  ].join(" ");
}

function firstLine(text: string, max = 100): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function parseTaskNodes(raw: unknown): { ok: true; nodes: TaskNode[] } | { ok: false; error: string } {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "`tasks` must be a non-empty array of { id, prompt, after?, kind?, agent? }." };
  }
  const nodes: TaskNode[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, error: `tasks[${i}] must be an object.` };
    }
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const prompt = typeof rec.prompt === "string" ? rec.prompt.trim() : "";
    if (id === "" || prompt === "") {
      return { ok: false, error: `tasks[${i}] needs non-empty string id and prompt.` };
    }
    let after: string[] | undefined;
    if (rec.after !== undefined) {
      if (!Array.isArray(rec.after) || rec.after.some((a) => typeof a !== "string" || a.trim() === "")) {
        return { ok: false, error: `tasks[${i}].after must be an array of non-empty task ids.` };
      }
      after = (rec.after as string[]).map((a) => a.trim());
    }
    const kind = rec.kind === "explore" || rec.kind === "general" ? rec.kind : undefined;
    const agent = typeof rec.agent === "string" && rec.agent.trim() !== "" ? rec.agent.trim() : undefined;
    nodes.push({
      id,
      prompt,
      ...(after && after.length > 0 ? { after } : {}),
      ...(kind ? { kind } : {}),
      ...(agent ? { agent } : {}),
    });
  }
  return { ok: true, nodes };
}

function formatBatchJobs(jobs: readonly PoolJob[]): ToolResult {
  const sections = jobs.map((j) => {
    const body = j.result?.text || j.error || "(no output)";
    const stop = j.result && j.result.stopReason !== "end_turn" ? `, stopped: ${j.result.stopReason}` : "";
    return `### ${j.id} [${j.state}${stop}]\n${body}`;
  });
  const anyError = jobs.some((j) => j.state !== "completed" || (j.result !== undefined && j.result.stopReason !== "end_turn"));
  return {
    content: [{ type: "text", text: sections.join("\n\n") }],
    details: {
      jobs: jobs.map((j) => ({
        id: j.id,
        state: j.state,
        costUsd: j.result?.costUsd,
        stopReason: j.result?.stopReason,
        ...(j.error ? { error: j.error } : {}),
      })),
    },
    ...(anyError ? { isError: true } : {}),
  };
}

export function createSubagentTool(run: RunSubagent, toolOpts: SubagentToolOptions = {}): Tool {
  return {
    name: SUBAGENT_TOOL,
    description: subagentDescription(toolOpts),
    parameters: subagentSchema(toolOpts),
    describe(params): ToolDescription {
      const p = (typeof params === "object" && params !== null ? params : {}) as {
        prompt?: unknown;
        tasks?: unknown;
        background?: unknown;
      };
      const bg = p.background === true ? " (background)" : "";
      if (Array.isArray(p.tasks) && p.tasks.length > 0) {
        const ids = p.tasks
          .map((t) => (typeof t === "object" && t !== null && typeof (t as { id?: unknown }).id === "string" ? (t as { id: string }).id : "?"))
          .join(", ");
        return {
          action: SUBAGENT_TOOL,
          resource: firstLine(ids, 80),
          summary: `Subagent batch (${p.tasks.length})${bg}: ${firstLine(ids, 80)}`,
        };
      }
      const prompt = typeof p.prompt === "string" ? p.prompt : "";
      return { action: SUBAGENT_TOOL, resource: firstLine(prompt, 80), summary: `Subagent${bg}: ${firstLine(prompt)}` };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const p = (typeof params === "object" && params !== null ? params : {}) as Record<string, unknown>;
      const prompt = typeof p.prompt === "string" ? p.prompt.trim() : "";
      const hasTasks = p.tasks !== undefined && p.tasks !== null;
      const background = p.background === true;
      const hasResume = typeof p.resume === "string" && p.resume.trim() !== "";
      const hasIsolation = p.isolation === "worktree";

      if (p.tasks !== undefined && p.tasks !== null && !toolOpts.allowBatch) {
        return {
          content: [{ type: "text", text: "Batch sub-agents are off. Pass one `prompt`, or enable `[subagent] batch = true` in config." }],
          isError: true,
        };
      }

      // Never run in the session folder when the model believes it is isolated.
      if (p.isolation !== undefined && !(hasIsolation && toolOpts.allowIsolation)) {
        return {
          content: [{ type: "text", text: "Worktree isolation is not available. Enable `[subagent] worktree = true` in config." }],
          isError: true,
        };
      }

      if (background && !toolOpts.allowBackground) {
        return {
          content: [{ type: "text", text: "Background sub-agents are disabled. Enable `[subagent] background = true` in config." }],
          isError: true,
        };
      }

      if (hasTasks || background) {
        if (hasTasks && prompt !== "") {
          return { content: [{ type: "text", text: "Pass either `prompt` or `tasks`, not both." }], isError: true };
        }
        if (hasResume || hasIsolation) {
          return {
            content: [{ type: "text", text: "`resume` and `isolation` are only supported for single foreground `prompt` calls." }],
            isError: true,
          };
        }
        if (!toolOpts.pool) {
          return { content: [{ type: "text", text: "The sub-agent pool is not available in this session." }], isError: true };
        }
        let nodes: TaskNode[];
        if (hasTasks) {
          const parsed = parseTaskNodes(p.tasks);
          if (!parsed.ok) return { content: [{ type: "text", text: parsed.error }], isError: true };
          nodes = parsed.nodes;
        } else {
          if (prompt === "") {
            return { content: [{ type: "text", text: "The subagent needs either a prompt or a tasks array." }], isError: true };
          }
          nodes = [
            {
              id: "t1",
              prompt,
              ...(p.kind === "explore" || p.kind === "general" ? { kind: p.kind } : {}),
              ...(typeof p.agent === "string" && p.agent.trim() !== "" ? { agent: p.agent.trim() } : {}),
            },
          ];
        }
        const submitted = toolOpts.pool.submit(nodes, { background });
        if (!submitted.ok) return { content: [{ type: "text", text: submitted.error }], isError: true };
        if (background) {
          return {
            content: [
              {
                type: "text",
                text: `Started ${submitted.ids.length} background sub-agent task(s): ${submitted.ids.join(", ")}. Use subagent_status (list/wait/steer/stop) to manage them.`,
              },
            ],
            details: { ids: submitted.ids, background: true },
          };
        }
        const onAbort = () => {
          for (const id of submitted.ids) toolOpts.pool?.stop(id, { silent: true });
        };
        if (signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener("abort", onAbort, { once: true });
        }
        try {
          const done = await submitted.wait;
          return formatBatchJobs(done);
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }

      if (prompt === "") {
        return { content: [{ type: "text", text: "The subagent needs a prompt: the complete task to delegate." }], isError: true };
      }
      let outcome: SubagentOutcome;
      const callOpts: SubagentCallOptions = {
        ...(p.kind === "explore" || p.kind === "general" ? { kind: p.kind } : {}),
        ...(hasResume ? { resume: (p.resume as string).trim() } : {}),
        ...(typeof p.agent === "string" && p.agent.trim() !== "" ? { agent: p.agent.trim() } : {}),
        ...(hasIsolation ? { isolation: "worktree" } : {}),
      };
      try {
        outcome = await run(prompt, signal, callOpts);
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
