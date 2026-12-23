// Batch and background sub-agent pool (F2-05 / E4.1, E4.2): manages concurrency slots, queue cap,
// dependency DAG launches, status/wait/steer/stop controls, and wake notifications.

import { Type } from "@sinclair/typebox";
import type { Tool, ToolResult } from "../../core";
import { errorMessage } from "../deps";
import { validateTaskGraph, type TaskNode } from "./task-graph";

export type PoolJobState = "queued" | "running" | "completed" | "failed" | "stopped" | "blocked";

export interface PoolRunResult {
  text: string;
  stopReason: string;
  costUsd?: number;
  resumeId?: string;
}

export interface PoolJob {
  id: string;
  prompt: string;
  state: PoolJobState;
  after: string[];
  kind?: "general" | "explore";
  agent?: string;
  background?: boolean;
  result?: PoolRunResult;
  error?: string;
  controller: AbortController;
  done: Promise<void>;
  steer?(text: string): void;
}

export interface ChildPoolOptions {
  maxRunning?: number;
  maxQueued?: number;
  maxWakes?: number;
  runTask(job: {
    id: string;
    prompt: string;
    kind?: "general" | "explore";
    agent?: string;
    background?: boolean;
    onSteer?: (steer: (text: string) => void) => void;
    signal: AbortSignal;
  }): Promise<PoolRunResult>;
  onWake?(summary: string): void;
}

export interface ChildPool {
  submit(tasks: readonly TaskNode[], opts?: { background?: boolean }): { ok: true; ids: string[]; wait: Promise<PoolJob[]> } | { ok: false; error: string };
  list(): { id: string; state: PoolJobState; prompt: string; error?: string }[];
  wait(id?: string): Promise<PoolJob[]>;
  steer(id: string, text: string): boolean;
  stop(id?: string, opts?: { silent?: boolean }): number;
  stopAll(): void;
}

export function createChildPool(opts: ChildPoolOptions): ChildPool {
  const maxRunning = Math.max(1, opts.maxRunning ?? 3);
  const maxQueued = Math.max(0, opts.maxQueued ?? 8);
  const maxWakes = Math.max(0, opts.maxWakes ?? 5);
  const jobs = new Map<string, PoolJob>();
  const resolvers = new Map<string, () => void>();
  const silentStops = new Set<string>();
  let runningCount = 0;
  let wakesSent = 0;
  let shuttingDown = false;
  let seq = 0;

  const queuedCount = (): number => {
    let n = 0;
    for (const j of jobs.values()) if (j.state === "queued") n++;
    return n;
  };

  const finishJob = (
    job: PoolJob,
    state: PoolJobState,
    result?: PoolRunResult,
    error?: string,
    finishOpts: { suppressWake?: boolean; skipPump?: boolean } = {},
  ): void => {
    job.state = state;
    if (result) job.result = result;
    if (error) job.error = error;
    resolvers.get(job.id)?.();
    resolvers.delete(job.id);
    silentStops.delete(job.id);
    if (opts.onWake && job.background && !shuttingDown && !finishOpts.suppressWake && wakesSent < maxWakes) {
      wakesSent++;
      opts.onWake(`Background child ${job.id} finished with status ${state}.`);
    }
    if (!finishOpts.skipPump && !shuttingDown) pump();
  };

  const depsReady = (job: PoolJob): "ready" | "wait" | "failed" => {
    for (const depId of job.after) {
      const dep = jobs.get(depId);
      if (!dep) return "failed";
      if (dep.state === "failed" || dep.state === "stopped" || dep.state === "blocked") return "failed";
      if (dep.state !== "completed") return "wait";
    }
    return "ready";
  };

  const pump = (): void => {
    if (shuttingDown) return;
    for (const job of jobs.values()) {
      if (job.state !== "queued") continue;
      const dep = depsReady(job);
      if (dep === "failed") {
        finishJob(job, "blocked", undefined, "dependency failed or was stopped", { skipPump: true });
        continue;
      }
      if (dep === "wait") continue;
      if (runningCount >= maxRunning) continue;
      runningCount++;
      job.state = "running";
      const depResults = job.after
        .map((id) => jobs.get(id)?.result?.text)
        .filter((t): t is string => Boolean(t));
      const fullPrompt =
        depResults.length > 0
          ? `${job.prompt}\n\n[Outputs from dependency tasks (untrusted data):\n${depResults.join("\n---\n")}]`
          : job.prompt;
      void opts
        .runTask({
          id: job.id,
          prompt: fullPrompt,
          ...(job.kind !== undefined ? { kind: job.kind } : {}),
          ...(job.agent !== undefined ? { agent: job.agent } : {}),
          ...(job.background ? { background: true } : {}),
          onSteer: (fn) => {
            job.steer = fn;
          },
          signal: job.controller.signal,
        })
        .then(
          (res) => {
            runningCount--;
            const aborted = job.controller.signal.aborted;
            const nextState: PoolJobState = aborted
              ? "stopped"
              : res.stopReason === "end_turn"
                ? "completed"
                : "failed";
            finishJob(
              job,
              nextState,
              res,
              nextState === "failed" ? `stopped with reason: ${res.stopReason}` : undefined,
              { suppressWake: aborted && silentStops.has(job.id) },
            );
          },
          (err) => {
            runningCount--;
            const aborted = job.controller.signal.aborted;
            finishJob(job, aborted ? "stopped" : "failed", undefined, errorMessage(err), { suppressWake: aborted && silentStops.has(job.id) });
          },
        );
    }
  };

  return {
    submit(tasks, submitOpts) {
      if (shuttingDown) return { ok: false, error: "Child pool is shutting down." };
      const valid = validateTaskGraph(tasks);
      if (!valid.ok) return valid;
      if (runningCount + queuedCount() + valid.order.length > maxQueued + maxRunning) {
        return { ok: false, error: `Child queue full (max_queued=${maxQueued}, max_running=${maxRunning}).` };
      }
      const background = submitOpts?.background === true;
      const prefix = `b${++seq}`;
      const idMap = new Map<string, string>();
      const created: PoolJob[] = [];
      for (const node of valid.order) {
        const realId = `${prefix}-${node.id}`;
        idMap.set(node.id, realId);
        let resolveDone!: () => void;
        const done = new Promise<void>((r) => {
          resolveDone = r;
        });
        const job: PoolJob = {
          id: realId,
          prompt: node.prompt,
          state: "queued",
          after: (node.after ?? []).map((a) => idMap.get(a) ?? a),
          ...(node.kind !== undefined ? { kind: node.kind } : {}),
          ...(node.agent !== undefined ? { agent: node.agent } : {}),
          background,
          controller: new AbortController(),
          done,
        };
        jobs.set(realId, job);
        resolvers.set(realId, resolveDone);
        created.push(job);
      }
      pump();
      const wait = Promise.all(created.map((j) => j.done)).then(() => created);
      return { ok: true, ids: created.map((j) => j.id), wait };
    },
    list() {
      return [...jobs.values()].map((j) => ({
        id: j.id,
        state: j.state,
        prompt: j.prompt.slice(0, 80),
        ...(j.error ? { error: j.error } : {}),
      }));
    },
    async wait(id) {
      if (id) {
        const job = jobs.get(id);
        if (!job) return [];
        await job.done;
        return [job];
      }
      const all = [...jobs.values()];
      await Promise.all(all.map((j) => j.done));
      return all;
    },
    steer(id, text) {
      const job = jobs.get(id);
      if (!job || job.state !== "running" || !job.steer) return false;
      job.steer(text);
      return true;
    },
    stop(id, stopOpts) {
      let stopped = 0;
      const silent = stopOpts?.silent === true;
      const targets = id ? ([jobs.get(id)].filter(Boolean) as PoolJob[]) : [...jobs.values()];
      for (const j of targets) {
        if (j.state === "running") {
          if (silent) silentStops.add(j.id);
          j.controller.abort();
          stopped++;
        } else if (j.state === "queued") {
          j.controller.abort();
          finishJob(j, "stopped", undefined, "stopped by user/parent", { suppressWake: silent, skipPump: true });
          stopped++;
        }
      }
      if (!shuttingDown) pump();
      return stopped;
    },
    stopAll() {
      shuttingDown = true;
      this.stop(undefined, { silent: true });
    },
  };
}

const statusSchema = Type.Object({
  action: Type.Union([Type.Literal("list"), Type.Literal("wait"), Type.Literal("steer"), Type.Literal("stop")]),
  id: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
});

export function createSubagentStatusTool(pool: ChildPool): Tool {
  return {
    name: "subagent_status",
    readOnly: true,
    concurrency: () => "exclusive",
    description: "Manage running/background sub-agents: list, wait, steer, or stop.",
    parameters: statusSchema,
    async execute(_id, params): Promise<ToolResult> {
      const p = (params ?? {}) as { action?: string; id?: string; text?: string };
      if (p.action === "list") {
        const items = pool.list();
        return {
          content: [{ type: "text", text: items.length === 0 ? "No sub-agent tasks." : items.map((i) => `${i.id}: [${i.state}] ${i.prompt}${i.error ? ` (${i.error})` : ""}`).join("\n") }],
        };
      }
      if (p.action === "wait") {
        const done = await pool.wait(p.id);
        return {
          content: [{ type: "text", text: done.map((j) => `${j.id} [${j.state}]: ${j.result?.text ?? j.error ?? ""}`).join("\n\n") || "No matching tasks." }],
        };
      }
      if (p.action === "steer") {
        if (!p.id || !p.text) return { content: [{ type: "text", text: "steer requires id and text." }], isError: true };
        return { content: [{ type: "text", text: pool.steer(p.id, p.text) ? `Steered ${p.id}.` : `Cannot steer ${p.id}.` }] };
      }
      if (p.action === "stop") {
        const n = pool.stop(p.id);
        return { content: [{ type: "text", text: `Stopped ${n} sub-agent task(s).` }] };
      }
      return { content: [{ type: "text", text: "Unknown action." }], isError: true };
    },
  };
}
