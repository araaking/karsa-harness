// Background shell job manager and `job` tool (F2-06).
// Keeps bounded ring buffers per job. Every job's process group is on the forced-exit kill list, and
// stopping a job (or `closeAll()`) ends its whole process tree, leftovers of an exited job included.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { Type } from "@sinclair/typebox";
import { filterSecretEnv } from "../core/secret-env";
import type { Tool, ToolDescription, ToolResult } from "../core/types";
import { errorMessage } from "../shared/errors";
import { isGroupAlive, liveBashGroups, type LiveGroups } from "../shared/live-groups";
import { killGroupNow, terminateTree } from "../shared/process-tree";
import { resolveShell } from "./shell";
import { errorResult, textResult, validate } from "./util";

const COMMAND_ENV = "KARSA_BASH_COMMAND";
const DRAIN_GRACE_MS = 150;
const DRAIN_MAX_MS = 1500;
/** A stopped job gets this long after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 1000;
/** Finished jobs that stay readable: each holds up to `ring_kb` of output for as long as the session lives. */
const KEPT_FINISHED = 20;

export type JobStatus = "running" | "exited" | "killed";

/**
 * The last `size` characters of a stream and how many before them were let go. It is cut at twice the size
 * or when read, not on every chunk: a full one would be copied whole for each chunk of a flood.
 */
export class TextTail {
  private text = "";
  private gone = 0;
  private sealed = false;

  constructor(private readonly size: number) {}

  push(chunk: string): void {
    this.text += chunk;
    if (this.text.length > (this.sealed ? this.size : 2 * this.size)) this.cut();
  }

  read(): string {
    this.cut();
    return this.text;
  }

  get dropped(): number {
    this.cut();
    return this.gone;
  }

  /** The characters held right now, cut or not. */
  get held(): number {
    return this.text.length;
  }

  /** What `read` gives, and the tail starts over. */
  take(): string {
    const text = this.read();
    this.text = "";
    this.gone = 0;
    return text;
  }

  /** For a tail that stays around: from now on it holds its size and no more. */
  seal(): void {
    this.sealed = true;
    this.cut();
    // `slice` keeps the longer string it was cut from alive; this copy does not, and changes no code unit.
    if (this.gone > 0) this.text = JSON.parse(JSON.stringify(this.text)) as string;
  }

  private cut(): void {
    const overflow = this.text.length - this.size;
    if (overflow <= 0) return;
    this.gone += overflow;
    this.text = this.text.slice(overflow);
  }
}

interface JobEntry {
  id: string;
  command: string;
  pid: number | undefined;
  status: JobStatus;
  exitCode: number | null;
  startedAt: number;
  finishedAt: number | undefined;
  ring: TextTail;
  child: ChildProcess;
  waiters: (() => void)[];
  /** A kill is under way: the job ends as "killed", whatever its exit says. */
  killing: boolean;
  networkIsolated: boolean;
  groups: LiveGroups;
  /** The spill file of a promoted command. */
  outputPath?: string;
}

export interface JobStartOptions {
  cwd?: string;
  baseEnv?: Record<string, string | undefined>;
  envPassthrough?: readonly string[];
  shellPath?: string;
  /** Turns the shell's argv into what is spawned (the OS sandbox launcher). */
  wrap?: (argv: string[]) => string[];
  /** The job cannot reach the network, so a network stop leaves it running. */
  networkIsolated?: boolean;
  /** Forced-exit kill list. Default: the manager's. */
  liveGroups?: LiveGroups;
}

/** A foreground command that outlived its timeout and goes on as a job. */
export interface AdoptedProcess {
  command: string;
  /** Spawned as its own group leader, with piped stdout and stderr. */
  child: ChildProcess;
  /** Output read so far. */
  output: string;
  /** The stdout and stderr decoders, which may hold part of a character. */
  decoders: readonly [TextDecoder, TextDecoder];
  /** Every further chunk, for the spill file. */
  onChunk(chunk: Buffer): void;
  /** No more output is collected. Called once. */
  onDone(): void;
  outputPath: string;
  networkIsolated?: boolean;
  liveGroups?: LiveGroups;
}

type Started = { ok: true; id: string } | { ok: false; error: string };

export interface JobManager {
  start(command: string, opts?: JobStartOptions): Started;
  adopt(running: AdoptedProcess): Started;
  status(id: string): { id: string; command: string; status: JobStatus; exitCode: number | null; startedAt: number; finishedAt?: number; droppedBytes: number; outputPath?: string } | undefined;
  output(id: string, maxChars?: number): string | undefined;
  list(): { id: string; command: string; status: JobStatus; exitCode: number | null }[];
  wait(id: string, signal?: AbortSignal, timeoutMs?: number): Promise<{ done: boolean; status: JobStatus; exitCode: number | null; output: string } | undefined>;
  kill(id: string): Promise<boolean>;
  /** Ends every job (or those `keep` does not spare), noting `note` in the output of the running ones. */
  killAll(note?: string, keep?: (job: { networkIsolated: boolean }) => boolean): Promise<void>;
  /** The process groups of the jobs `match` picks: what a kill of the session's other groups must spare. */
  groupsOf(match: (job: { networkIsolated: boolean }) => boolean): number[];
  /** `killAll`, and no job starts afterwards. */
  closeAll(): Promise<void>;
  readonly runningCount: number;
  /** How many finished jobs are not kept any more. */
  readonly droppedCount: number;
  /** Why there is no job `id`: it was dropped, or there never was one. */
  missing(id: string): string;
}

export function createJobManager(opts: { maxJobs?: number; ringKb?: number; cwd: string; liveGroups?: LiveGroups }): JobManager {
  const maxJobs = Math.max(1, opts.maxJobs ?? 4);
  const ringBytes = Math.max(16, opts.ringKb ?? 256) * 1024;
  const win = process.platform === "win32";
  const jobs = new Map<string, JobEntry>();
  /** The finished ones of `jobs`, in the order they ended. */
  const finished: JobEntry[] = [];
  let droppedCount = 0;
  let nextSeq = 0;
  let closed = false;
  // Windows has no process groups, so the shared kill list cannot cover it: end the trees at exit here.
  let exitHook: (() => void) | undefined;

  const runningCount = (): number => {
    let n = 0;
    for (const j of jobs.values()) if (j.status === "running") n++;
    return n;
  };

  const refusal = (): string | undefined => {
    if (closed) return "The session is closing; no new background job can be started.";
    if (runningCount() >= maxJobs) return `Maximum background jobs reached (${maxJobs}). Wait for or kill an existing job first.`;
    return undefined;
  };

  /**
   * Drops the jobs that ended longest ago. One that still runs, or whose process group lives on, stays: so a
   * `wait` never loses its job, which is the newest when it ends.
   */
  const prune = (): void => {
    const over = finished.filter((e) => win || e.pid === undefined || !isGroupAlive(e.pid));
    for (const entry of over.slice(0, Math.max(0, over.length - KEPT_FINISHED))) {
      if (entry.pid !== undefined) entry.groups.remove(entry.pid);
      jobs.delete(entry.id);
      finished.splice(finished.indexOf(entry), 1);
      droppedCount++;
    }
  };

  const settle = (entry: JobEntry, status: JobStatus, code: number | null): void => {
    if (entry.status !== "running") return;
    entry.status = entry.killing ? "killed" : status;
    entry.exitCode = entry.killing ? null : code;
    entry.finishedAt = Date.now();
    entry.ring.seal();
    // Nothing left in the group: off the kill list, and the id forgotten before it can be reused.
    if (entry.pid !== undefined && !win && !isGroupAlive(entry.pid)) {
      entry.groups.remove(entry.pid);
      entry.pid = undefined;
    }
    for (const wake of entry.waiters.splice(0)) wake();
    finished.push(entry);
    prune();
  };

  /** Follows a started process: its output into the ring, its end into the status. */
  const track = (entry: JobEntry, decoders: readonly [TextDecoder, TextDecoder], tee?: Pick<AdoptedProcess, "onChunk" | "onDone">): void => {
    const { child } = entry;
    jobs.set(entry.id, entry);
    if (entry.pid !== undefined) entry.groups.add(entry.pid);
    if (win && !exitHook) {
      exitHook = () => {
        for (const j of jobs.values()) {
          if (j.status === "running" && j.pid !== undefined) spawnSync("taskkill", ["/T", "/F", "/PID", String(j.pid)], { windowsHide: true });
        }
      };
      process.on("exit", exitHook);
    }
    let exited = false;
    let exitCode: number | null = null;
    let exitedAt = 0;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    let teed = tee !== undefined;

    const endTee = (): void => {
      if (!teed) return;
      teed = false;
      tee!.onDone();
    };

    const finish = (code: number | null): void => {
      clearTimeout(drainTimer);
      drainTimer = undefined;
      if (entry.status === "running") {
        entry.ring.push(decoders[0].decode());
        entry.ring.push(decoders[1].decode());
        settle(entry, "exited", code);
      }
      endTee();
    };

    const armDrain = (): void => {
      clearTimeout(drainTimer);
      const left = DRAIN_MAX_MS - (Date.now() - exitedAt);
      drainTimer = setTimeout(() => {
        for (const stream of [child.stdout, child.stderr]) {
          if (!stream) continue;
          stream.resume();
          (stream as unknown as { unref?: () => void }).unref?.();
        }
        finish(exitCode);
      }, Math.max(0, Math.min(DRAIN_GRACE_MS, left)));
      (drainTimer as unknown as { unref?: () => void }).unref?.();
    };

    for (const [i, stream] of [child.stdout, child.stderr].entries()) {
      stream?.on("data", (chunk: Buffer) => {
        if (teed) tee!.onChunk(chunk);
        entry.ring.push(decoders[i]!.decode(chunk, { stream: true }));
        if (exited && entry.status === "running") armDrain();
      });
    }
    child.on("error", (err) => {
      entry.ring.push(`\n[job error: ${err.message}]\n`);
      finish(null);
    });
    child.on("exit", (code) => {
      if (entry.status !== "running") return;
      exited = true;
      exitCode = code;
      exitedAt = Date.now();
      armDrain();
    });
    child.on("close", (code) => finish(code ?? exitCode));
  };

  const newEntry = (command: string, child: ChildProcess, o: { networkIsolated?: boolean | undefined; liveGroups?: LiveGroups | undefined }): JobEntry => ({
    id: `job-${++nextSeq}`,
    command,
    pid: child.pid,
    status: "running",
    exitCode: null,
    startedAt: Date.now(),
    finishedAt: undefined,
    ring: new TextTail(ringBytes),
    child,
    waiters: [],
    killing: false,
    networkIsolated: o.networkIsolated === true,
    groups: o.liveGroups ?? opts.liveGroups ?? liveBashGroups,
  });

  const stop = async (entry: JobEntry): Promise<void> => {
    const { pid } = entry;
    const running = entry.status === "running";
    if (running) entry.killing = true;
    if (pid === undefined) {
      if (running) entry.child.kill("SIGKILL");
    } else if (running || (!win && isGroupAlive(pid))) {
      // The tree is listed before the first signal, so a child that left the group goes too.
      await terminateTree(pid, KILL_GRACE_MS);
      // What the shell left behind has no parent to be found through, only the group.
      if (!win && isGroupAlive(pid)) await killGroupNow(pid);
      entry.groups.remove(pid);
    }
    settle(entry, "killed", null);
  };

  const killAll: JobManager["killAll"] = async (note, keep) => {
    const doomed = [...jobs.values()].filter((j) => !keep?.(j));
    if (note) for (const j of doomed) if (j.status === "running") j.ring.push(`\n${note}\n`);
    await Promise.all(doomed.map(stop));
  };

  return {
    get runningCount() {
      return runningCount();
    },
    get droppedCount() {
      return droppedCount;
    },
    missing(id) {
      // Ids are counted up, and every one handed out was a job.
      const n = Number(/^job-(\d+)$/.exec(id)?.[1]);
      return n >= 1 && n <= nextSeq
        ? `${id} finished and was dropped: only the last ${KEPT_FINISHED} finished jobs are kept.`
        : `Unknown job id: ${id}`;
    },
    start(command, startOpts = {}) {
      const refused = refusal();
      if (refused) return { ok: false, error: refused };
      let shell: string;
      try {
        shell = resolveShell(startOpts.shellPath !== undefined ? { shellPath: startOpts.shellPath } : {});
      } catch (e) {
        return { ok: false, error: errorMessage(e) };
      }
      const env = filterSecretEnv(startOpts.baseEnv ?? process.env, startOpts.envPassthrough ?? []);
      const args = win
        ? ["-c", `c="$${COMMAND_ENV}"; unset ${COMMAND_ENV}; eval "$c"`]
        : ["-c", command];
      if (win) env[COMMAND_ENV] = command;
      let child: ChildProcess;
      try {
        const argv = startOpts.wrap ? startOpts.wrap([shell, ...args]) : [shell, ...args];
        child = spawn(argv[0]!, argv.slice(1), {
          cwd: startOpts.cwd ?? opts.cwd,
          env,
          windowsHide: true,
          detached: !win,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (e) {
        return { ok: false, error: `Failed to start job: ${errorMessage(e)}` };
      }
      const entry = newEntry(command, child, startOpts);
      track(entry, [new TextDecoder("utf-8"), new TextDecoder("utf-8")]);
      return { ok: true, id: entry.id };
    },
    adopt(running) {
      const refused = refusal();
      if (refused) return { ok: false, error: refused };
      const entry = newEntry(running.command, running.child, running);
      entry.outputPath = running.outputPath;
      entry.ring.push(running.output);
      track(entry, running.decoders, running);
      return { ok: true, id: entry.id };
    },
    status(id) {
      const entry = jobs.get(id);
      if (!entry) return undefined;
      return {
        id: entry.id,
        command: entry.command,
        status: entry.status,
        exitCode: entry.exitCode,
        startedAt: entry.startedAt,
        ...(entry.finishedAt !== undefined ? { finishedAt: entry.finishedAt } : {}),
        droppedBytes: entry.ring.dropped,
        ...(entry.outputPath !== undefined ? { outputPath: entry.outputPath } : {}),
      };
    },
    output(id, maxChars = 16_000) {
      const entry = jobs.get(id);
      if (!entry) return undefined;
      const held = entry.ring.read();
      const body = held.length > maxChars ? held.slice(-maxChars) : held;
      const { dropped } = entry.ring;
      return dropped > 0 ? `[...${dropped} earlier chars dropped]\n${body}` : body;
    },
    list() {
      return [...jobs.values()].map((j) => ({ id: j.id, command: j.command, status: j.status, exitCode: j.exitCode }));
    },
    async wait(id, signal, timeoutMs = 30_000) {
      const entry = jobs.get(id);
      if (!entry) return undefined;
      if (entry.status !== "running") {
        return { done: true, status: entry.status, exitCode: entry.exitCode, output: this.output(id) ?? "" };
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        entry.waiters.push(done);
        signal?.addEventListener("abort", done, { once: true });
        if (signal?.aborted) done();
      });
      return {
        done: entry.status !== "running",
        status: entry.status,
        exitCode: entry.exitCode,
        output: this.output(id) ?? "",
      };
    },
    async kill(id) {
      const entry = jobs.get(id);
      if (!entry) return false;
      await stop(entry);
      return true;
    },
    killAll,
    groupsOf: (match) => [...jobs.values()].flatMap((j) => (j.pid !== undefined && match(j) ? [j.pid] : [])),
    async closeAll() {
      closed = true;
      await killAll();
      if (exitHook) process.off("exit", exitHook);
      exitHook = undefined;
    },
  };
}

const jobSchema = Type.Object({
  action: Type.Union([Type.Literal("status"), Type.Literal("output"), Type.Literal("wait"), Type.Literal("kill"), Type.Literal("list")]),
  id: Type.Optional(Type.String({ description: "Job id (required except for list)." })),
  timeout_s: Type.Optional(Type.Integer({ minimum: 1, maximum: 600 })),
});

export function createJobTool(manager: JobManager): Tool {
  return {
    name: "job",
    concurrency: () => "exclusive",
    description: "Inspect, read output from, wait for, or kill background shell jobs started with bash background:true.",
    parameters: jobSchema,
    describe(params): ToolDescription {
      const v = validate("job", jobSchema, params);
      // Not `bash`: these act only on jobs this session already started. The resource is the action,
      // so a rule can name `kill`.
      return {
        action: "job",
        resource: v.ok ? v.value.action : "",
        summary: v.ok ? `Job ${v.value.action}${v.value.id ? ` ${v.value.id}` : ""}` : "Job action",
      };
    },
    async execute(_id, params, signal): Promise<ToolResult> {
      const v = validate("job", jobSchema, params);
      if (!v.ok) return errorResult(v.error);
      const { action, id, timeout_s } = v.value;
      if (action === "list") {
        const list = manager.list();
        if (list.length === 0) return textResult("No background jobs.");
        const lines = list.map((j) => `${j.id}: [${j.status}${j.exitCode !== null ? ` exit ${j.exitCode}` : ""}] ${j.command}`);
        if (manager.droppedCount > 0) lines.push(`(${manager.droppedCount} older finished jobs were dropped: only the last ${KEPT_FINISHED} are kept.)`);
        return textResult(lines.join("\n"), { jobs: list });
      }
      if (!id) return errorResult(`Job action "${action}" requires id.`);
      if (action === "status") {
        const st = manager.status(id);
        if (!st) return errorResult(manager.missing(id));
        const file = st.outputPath !== undefined ? `\nFull output: ${st.outputPath}` : "";
        return textResult(`${st.id}: ${st.status}${st.exitCode !== null ? ` (exit ${st.exitCode})` : ""} — ${st.command}${file}`, st);
      }
      if (action === "output") {
        const out = manager.output(id);
        if (out === undefined) return errorResult(manager.missing(id));
        return textResult(out === "" ? "[no output yet]" : out, { id });
      }
      if (action === "wait") {
        const res = await manager.wait(id, signal, (timeout_s ?? 30) * 1000);
        if (!res) return errorResult(manager.missing(id));
        return textResult(`[${res.status}${res.exitCode !== null ? ` exit ${res.exitCode}` : ""}${res.done ? "" : " (still running)"}]\n${res.output}`, res);
      }
      const killed = await manager.kill(id);
      return killed ? textResult(`Killed job ${id}.`, { id, killed: true }) : errorResult(manager.missing(id));
    },
  };
}
