// Offline replay and live evaluation runner (F2-01 / E6.2). Every case runs in a temporary copy of its
// fixture, with a temporary HOME, a filtered environment and the permission gate: only reads, edits
// inside that copy, and what the case's `allow` list names. An eval folder is code: run only your own.

import { execFile } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { Agent, createMemorySink, replaySession, type Hooks, type StreamEvent, type Tool } from "../../core";
import { costOf as builtInCostOf, type LlmClient } from "../../llm";
import { createGate, createMemoryRuleStore } from "../../permissions";
import { createApplyPatchTool, createTools } from "../../tools";
import type { Usage } from "../../llm";
import type { SpendMeter } from "../store/spend";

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
  /** Extra tool names or bash command prefixes allowed for this case, as `--allow` takes them. */
  allow?: string[];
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
function makeReplayClient(recordingPath: string): { llm: LlmClient; model: string } {
  const raw = readFileSync(recordingPath, "utf8");
  const parsed = replaySession(raw);
  if (!parsed.ok) throw new Error(`Invalid recording ${recordingPath}: ${parsed.error}`);
  const turns = parsed.replay.messages.filter((m) => m.role === "assistant");
  let idx = 0;
  const llm: LlmClient = {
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
  return { llm, model: parsed.replay.header.model };
}

/** The only variables a case's commands inherit: enough to find programs, nothing that holds a key. */
const INHERITED_ENV = new Set(["PATH", "PATHEXT", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "SHELL", "COMSPEC", "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE"]);

function isolatedEnv(env: Readonly<Record<string, string | undefined>>, home: string, temp: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) if (INHERITED_ENV.has(name.toUpperCase())) out[name] = value;
  return {
    ...out,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    KARSA_HOME: join(home, ".karsa"),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
}

/** The normal gate, unattended: reads and edits inside the copy, plus the case's own `allow`. */
function evalGate(
  cwd: string,
  tools: readonly Tool[],
  allow: readonly string[],
  checkEstop: EvalSuiteOptions["checkEstop"],
): NonNullable<Hooks["beforeToolCall"]> {
  return createGate({
    cwd,
    mode: "unattended",
    rules: [],
    allow: [...allow],
    allowAll: false,
    store: createMemoryRuleStore(),
    irreversibleTools: new Set(tools.filter((t) => t.irreversible).map((t) => t.name)),
    defaultAllowTools: new Set(["todo"]),
    knownTools: new Set(tools.map((t) => t.name)),
    readOnlyTools: new Set(tools.filter((t) => t.readOnly === true).map((t) => t.name)),
    getPermissionMode: () => "auto-edit",
    folderTrusted: false,
    diffPreview: false,
    ...(checkEstop ? { checkEstop } : {}),
  }) as NonNullable<Hooks["beforeToolCall"]>;
}

export function loadEvalCases(dir: string): EvalCase[] {
  const names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  return names.map((name) => {
    const raw = JSON.parse(readFileSync(join(dir, name), "utf8")) as EvalCase;
    if (!raw.id || !raw.prompt || !Array.isArray(raw.checks)) {
      throw new Error(`Invalid eval case file ${name}: requires id, prompt, and checks[].`);
    }
    if (raw.allow !== undefined && !(Array.isArray(raw.allow) && raw.allow.every((a) => typeof a === "string"))) {
      throw new Error(`Invalid eval case file ${name}: "allow" must be a list of tool names or bash prefixes.`);
    }
    return {
      ...raw,
      ...(raw.fixture ? { fixture: resolve(dir, raw.fixture) } : {}),
      ...(raw.recording ? { recording: resolve(dir, raw.recording) } : {}),
    };
  });
}

async function runChecks(
  checks: readonly EvalCheck[],
  workDir: string,
  env: Record<string, string | undefined>,
  calledTools: ReadonlySet<string>,
  turns: number,
  costUsd: number | undefined,
): Promise<string[]> {
  const failed: string[] = [];
  for (const check of checks) {
    if (check.kind === "file_contains") {
      const target = resolve(workDir, check.path);
      const rel = relative(workDir, target);
      const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
      if (!inside || !existsSync(target) || !readFileSync(target, "utf8").includes(check.text)) {
        failed.push(`file_contains failed: ${check.path} does not contain "${check.text}"`);
      }
    } else if (check.kind === "command_exit") {
      const cmd = check.argv[0];
      if (!cmd) {
        failed.push("command_exit failed: empty argv");
        continue;
      }
      try {
        await exec(cmd, check.argv.slice(1), { cwd: workDir, env, timeout: 30_000 });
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
      if (costUsd === undefined) failed.push("max_cost_usd failed: the cost of this run is unknown");
      else if (costUsd > check.n) failed.push(`max_cost_usd failed: ${costUsd} > ${check.n}`);
    }
  }
  return failed;
}

export interface EvalSuiteOptions {
  dir: string;
  mode: "replay" | "live";
  liveClient?: LlmClient;
  model?: string;
  /** Per trial: the run stops at the first model call that would follow it. */
  maxCostUsd?: number;
  trials?: number;
  /** Prices a call (config `[pricing]` and the built-in tables). Default: the built-in tables. */
  costOf?: (model: string, usage: Usage) => number | undefined;
  /** The environment the cases' commands start from (only a few variables are passed on). */
  env?: Readonly<Record<string, string | undefined>>;
  /** The user's emergency stop. */
  checkEstop?: (call: { name: string; describe?: { action?: string } }) => string | undefined;
  /** Spend caps and ledger around the model calls (`--live`). */
  spend?: SpendMeter;
  /** Enable anchored line edits (`[edit] anchors`, F2-13). */
  editAnchors?: boolean;
  /** Offer the `apply_patch` tool (`[edit] patch_models`, F2-13). */
  applyPatch?: boolean;
}

export async function runEvalSuite(opts: EvalSuiteOptions): Promise<EvalCaseResult[]> {
  if (opts.mode === "live" && (opts.maxCostUsd === undefined || opts.maxCostUsd <= 0)) {
    throw new Error("--live eval requires a positive cost cap (--max-cost-usd or [limits] max_cost_usd).");
  }
  const costOf = opts.costOf ?? ((model: string, usage: Usage) => builtInCostOf(model, usage));
  const cases = loadEvalCases(opts.dir);
  const trials = opts.mode === "live" ? Math.max(1, opts.trials ?? 1) : 1;
  const results: EvalCaseResult[] = [];

  for (const c of cases) {
    for (let t = 0; t < trials; t++) {
      const base = mkdtempSync(join(tmpdir(), `karsa-eval-${c.id.replace(/[^A-Za-z0-9_-]/g, "_")}-`));
      try {
        const workDir = join(base, "work");
        const home = join(base, "home");
        const temp = join(base, "tmp");
        for (const dir of [workDir, home, temp]) mkdirSync(dir, { recursive: true, mode: 0o700 });
        if (c.fixture && existsSync(c.fixture)) cpSync(c.fixture, workDir, { recursive: true });
        let llm: LlmClient;
        let model = opts.model;
        if (opts.mode === "replay") {
          if (!c.recording) throw new Error(`Eval case "${c.id}" has no recording for --replay mode.`);
          const replay = makeReplayClient(c.recording);
          llm = replay.llm;
          model ??= replay.model;
        } else {
          llm = opts.liveClient!;
        }
        model ??= "eval-model";
        const env = isolatedEnv(opts.env ?? process.env, home, temp);
        const tools = createTools({
          cwd: workDir,
          outputsDir: join(base, "outputs"),
          baseEnv: env,
          ...(opts.editAnchors === true ? { editAnchors: true } : {}),
        });
        if (opts.applyPatch === true) tools.push(createApplyPatchTool({ cwd: workDir }));
        const called = new Set<string>();
        let turns = 0;
        let ledger: ReturnType<SpendMeter["follow"]> | undefined;
        const agent = new Agent({
          llm,
          model,
          system: "Complete the task using the available tools.",
          tools,
          sessionId: `eval-${c.id}-${t}`,
          cwd: workDir,
          sink: createMemorySink(),
          costOf,
          limits: { maxTurns: 20, ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}) },
          hooks: {
            beforeToolCall: evalGate(workDir, tools, c.allow ?? [], opts.checkEstop),
            ...(opts.spend
              ? {
                  spendCheck: async () => {
                    const check = await opts.spend!.load(model);
                    return check && (() => check(ledger?.pending() ?? 0));
                  },
                }
              : {}),
          },
        });
        ledger = opts.spend?.follow(agent, "prompt");
        agent.subscribe((ev) => {
          if (ev.type === "turn_start") turns++;
          if (ev.type === "tool_execution_start") called.add(ev.toolName);
        });
        const res = await agent.prompt(c.prompt);
        await ledger?.flush();
        await agent.close();
        const failedChecks = await runChecks(c.checks, workDir, env, called, turns, agent.cost);
        results.push({
          id: trials > 1 ? `${c.id}#${t + 1}` : c.id,
          passed: failedChecks.length === 0 && res.stopReason !== "error",
          stopReason: res.stopReason,
          turns,
          ...(agent.cost !== undefined ? { costUsd: agent.cost } : {}),
          failedChecks,
        });
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    }
  }
  return results;
}
