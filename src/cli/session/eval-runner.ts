// Offline replay and live evaluation runner (F2-01 / E6.2).
// Runs every eval case inside an isolated temporary copy of its fixture with a temporary home.

import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Agent, createMemorySink, replaySession, type StreamEvent } from "../../core";
import type { LlmClient } from "../../llm";
import { createTools } from "../../tools";

const exec = promisify(execFile);

export type EvalCheck =
  | { kind: "file_contains"; path: string; text: string }
  | { kind: "command_exit"; argv: string[]; code: number }
  | { kind: "tool_called"; name: string }
  | { kind: "max_turns"; n: number }
  | { kind: "max_cost_usd"; n: number };

export interface EvalCase {
  id: string;
  prompt: string;
  fixture?: string;
  /** Session JSONL recording replayed as scripted assistant turns when running `--replay`. */
  recording?: string;
  checks: EvalCheck[];
}

export interface EvalCaseResult {
  id: string;
  passed: boolean;
  stopReason: string;
  turns: number;
  costUsd?: number;
  failedChecks: string[];
}

/** Builds a deterministic offline `LlmClient` from assistant messages inside a recorded session JSONL. */
function makeReplayClient(recordingPath: string): LlmClient {
  const raw = readFileSync(recordingPath, "utf8");
  const parsed = replaySession(raw);
  if (!parsed.ok) throw new Error(`Invalid recording ${recordingPath}: ${parsed.error}`);
  const turns = parsed.replay.messages.filter((m) => m.role === "assistant");
  let idx = 0;
  return {
    async *stream(): AsyncIterable<StreamEvent> {
      const msg = turns[idx++];
      if (!msg || msg.role !== "assistant") {
        yield {
          type: "done",
          message: { role: "assistant", content: [{ type: "text", text: "(recording ended)" }], stopReason: "end_turn" },
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          stopReason: "end_turn",
        };
        return;
      }
      for (const c of msg.content) {
        if (c.type === "text") yield { type: "text_delta", text: c.text };
        else if (c.type === "tool_call") {
          yield { type: "tool_call_start", id: c.id, name: c.name };
          yield { type: "tool_call_delta", id: c.id, argsDelta: JSON.stringify(c.args ?? {}) };
          yield { type: "tool_call_end", id: c.id };
        }
      }
      const stopReason = msg.stopReason ?? (msg.content.some((c) => c.type === "tool_call") ? "tool_use" : "end_turn");
      yield {
        type: "done",
        message: msg,
        usage: msg.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        stopReason,
      };
    },
  };
}

export function loadEvalCases(dir: string): EvalCase[] {
  const names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  return names.map((name) => {
    const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as EvalCase;
    if (!raw.id || !raw.prompt || !Array.isArray(raw.checks)) {
      throw new Error(`Invalid eval case file ${name}: requires id, prompt, and checks[].`);
    }
    return {
      ...raw,
      ...(raw.fixture ? { fixture: resolve(dir, raw.fixture) } : {}),
      ...(raw.recording ? { recording: resolve(dir, raw.recording) } : {}),
    };
  });
}

async function runChecks(checks: readonly EvalCheck[], workDir: string, calledTools: ReadonlySet<string>, turns: number, costUsd: number | undefined): Promise<string[]> {
  const failed: string[] = [];
  for (const check of checks) {
    if (check.kind === "file_contains") {
      const target = join(workDir, check.path);
      if (!existsSync(target) || !readFileSync(target, "utf8").includes(check.text)) {
        failed.push(`file_contains failed: ${check.path} does not contain "${check.text}"`);
      }
    } else if (check.kind === "command_exit") {
      const cmd = check.argv[0];
      if (!cmd) {
        failed.push("command_exit failed: empty argv");
        continue;
      }
      try {
        await exec(cmd, check.argv.slice(1), { cwd: workDir, timeout: 30_000 });
        if (check.code !== 0) failed.push(`command_exit failed: expected ${check.code}, got 0`);
      } catch (e) {
        const code = (e as { code?: number }).code ?? 1;
        if (code !== check.code) failed.push(`command_exit failed: expected ${check.code}, got ${code}`);
      }
    } else if (check.kind === "tool_called") {
      if (!calledTools.has(check.name)) failed.push(`tool_called failed: ${check.name} was never called`);
    } else if (check.kind === "max_turns") {
      if (turns > check.n) failed.push(`max_turns failed: ${turns} > ${check.n}`);
    } else if (check.kind === "max_cost_usd") {
      if (costUsd !== undefined && costUsd > check.n) failed.push(`max_cost_usd failed: ${costUsd} > ${check.n}`);
    }
  }
  return failed;
}

export async function runEvalSuite(opts: {
  dir: string;
  mode: "replay" | "live";
  liveClient?: LlmClient;
  model?: string;
  maxCostUsd?: number;
  trials?: number;
}): Promise<EvalCaseResult[]> {
  if (opts.mode === "live" && (opts.maxCostUsd === undefined || opts.maxCostUsd <= 0)) {
    throw new Error("--live eval requires a positive cost cap (--max-cost-usd or [limits] max_cost_usd).");
  }
  const cases = loadEvalCases(opts.dir);
  const trials = opts.mode === "live" ? Math.max(1, opts.trials ?? 1) : 1;
  const results: EvalCaseResult[] = [];

  for (const c of cases) {
    for (let t = 0; t < trials; t++) {
      const workDir = mkdtempSync(join(tmpdir(), `karsa-eval-${c.id}-`));
      const outputsDir = join(workDir, ".karsa-eval-outputs");
      try {
        if (c.fixture && existsSync(c.fixture)) {
          cpSync(c.fixture, workDir, { recursive: true });
        }
        const llm =
          opts.mode === "replay"
            ? c.recording
              ? makeReplayClient(c.recording)
              : (() => {
                  throw new Error(`Eval case "${c.id}" has no recording for --replay mode.`);
                })()
            : opts.liveClient!;
        const tools = createTools({ cwd: workDir, outputsDir });
        const called = new Set<string>();
        let turns = 0;
        const agent = new Agent({
          llm,
          model: opts.model ?? "eval-model",
          system: "Complete the task using the available tools.",
          tools,
          sessionId: `eval-${c.id}-${t}`,
          cwd: workDir,
          sink: createMemorySink(),
          limits: { maxTurns: 20, ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}) },
          hooks: {
            beforeToolCall: async () => ({ decision: "allow", source: "rule" }),
          },
        });
        agent.subscribe((ev) => {
          if (ev.type === "turn_start") turns++;
          if (ev.type === "tool_execution_start") called.add(ev.toolName);
        });
        const res = await agent.prompt(c.prompt);
        await agent.close();
        const failedChecks = await runChecks(c.checks, workDir, called, turns, agent.cost);
        results.push({
          id: trials > 1 ? `${c.id}#${t + 1}` : c.id,
          passed: failedChecks.length === 0 && res.stopReason !== "error",
          stopReason: res.stopReason,
          turns,
          ...(agent.cost !== undefined ? { costUsd: agent.cost } : {}),
          failedChecks,
        });
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    }
  }
  return results;
}
