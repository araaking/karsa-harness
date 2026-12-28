// `karsa eval`: offline replay or live evaluation runner (F2-01).

import { homedir } from "node:os";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveHome } from "../../config";
import { costOf } from "../../llm";
import { CliError, type CliDeps } from "../deps";
import { loadCliConfig } from "../session/config-loader";
import { runEvalSuite, type EvalSuiteOptions } from "../session/eval-runner";
import { resolveApiKey } from "../session/session-env";
import { buildLlmChain } from "../session/session-llm";
import { resolveModelInfo } from "../session/session-models";
import { estopReasonFor } from "../store/estop-store";
import { createSpendMeter } from "../store/spend";

export const EVAL_HELP = `Usage: karsa eval <dir> --replay | --live [options]

Runs evaluation cases (*.json) inside isolated temporary copies of their fixtures, with a temporary HOME
and only basic environment variables. Calls pass the permission gate: reads, and edits inside the copy,
plus what a case lists in "allow" (tool names or bash command prefixes). Run only your own eval folders.

Options:
      --replay            Replay recorded session JSONL turns offline (no network)
      --live              Run against the configured live model (requires a cost cap)
      --model <id>        Override the model id used for evaluation
      --anchors           Enable anchored line edits ([edit] anchors)
      --apply-patch       Offer the apply_patch tool ([edit] patch_models)
      --trials <n>        Number of trials per case in --live mode (default 1)
      --max-cost <usd>    Maximum cost per trial in --live mode
      --json              Print results as JSONL
  -h, --help              Show this help
`;

export async function evalCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: {
      replay: { type: "boolean" },
      live: { type: "boolean" },
      model: { type: "string" },
      anchors: { type: "boolean" },
      "apply-patch": { type: "boolean" },
      trials: { type: "string" },
      "max-cost": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(EVAL_HELP);
    return 0;
  }
  const dir = positionals[0];
  if (!dir) throw new CliError("Usage: karsa eval <dir> --replay | --live", 2);
  if (Boolean(values.replay) === Boolean(values.live)) {
    throw new CliError("Specify exactly one of --replay or --live.", 2);
  }
  if (values.model !== undefined && values.model.trim() === "") {
    throw new CliError("--model must not be empty.", 2);
  }
  const mode = values.live ? "live" : "replay";
  const trials = values.trials ? Number.parseInt(values.trials, 10) : 1;
  if (!Number.isInteger(trials) || trials < 1) throw new CliError("--trials must be a positive integer.", 2);

  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const warn = (m: string): void => void deps.stderr.write(`warning: ${m}\n`);
  let live: Partial<EvalSuiteOptions> = {};
  let editAnchors = values.anchors === true;
  let applyPatch = values["apply-patch"] === true;
  if (mode === "live") {
    const loaded = await loadCliConfig(deps);
    const { config } = loaded;
    const parsedMax = values["max-cost"] !== undefined ? Number(values["max-cost"]) : config.limits.maxCostUsd;
    if (parsedMax === undefined || !(parsedMax > 0) || !Number.isFinite(parsedMax)) {
      throw new CliError("--live eval requires a cost cap (--max-cost <usd> or [limits] max_cost_usd).", 2);
    }
    const model = values.model ?? config.llm.model;
    const patchModels = config.edit?.patchModels ?? [];
    editAnchors ||= config.edit?.anchors === true;
    applyPatch ||= patchModels.includes("*") || patchModels.includes(model);
    const { overrides } = await resolveModelInfo({ config, home, deps: { now: deps.now }, model, onWarning: warn });
    const price = (m: string, usage: Parameters<typeof costOf>[1]) => costOf(m, usage, overrides);
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    if (price(model, zero) === undefined) {
      throw new CliError(
        `The price of model "${model}" is unknown, so the cost cap cannot be enforced. Add [pricing."${model}"] to config.toml.`,
        2,
      );
    }
    const apiKey = resolveApiKey(config, deps.env);
    const chain = buildLlmChain({ config, deps, apiKey, onWarning: warn });
    const spend = createSpendMeter({
      home,
      sessionId: "eval",
      now: deps.now,
      onWarning: warn,
      surface: "run",
      caps: { day: config.limits.maxCostUsdPerDay, month: config.limits.maxCostUsdPerMonth },
      priced: (m) => price(m, zero) !== undefined,
    });
    live = { liveClient: chain.llm, model, maxCostUsd: parsedMax, costOf: price, spend };
  }

  const results = await runEvalSuite({
    ...live,
    ...(values.model !== undefined && mode === "replay" ? { model: values.model } : {}),
    dir: resolve(deps.cwd, dir),
    mode,
    trials,
    env: deps.env,
    editAnchors,
    applyPatch,
    checkEstop: (call) => estopReasonFor(home, call.name, call.describe?.action),
  });

  if (values.json) {
    for (const r of results) deps.stdout.write(`${JSON.stringify(r)}\n`);
  } else {
    for (const r of results) {
      const tag = r.passed ? "PASS" : "FAIL";
      deps.stdout.write(`${tag}  ${r.id}  (${r.stopReason}, ${r.turns} turn(s))\n`);
      for (const f of r.failedChecks) deps.stdout.write(`      - ${f}\n`);
    }
    const passed = results.filter((r) => r.passed).length;
    deps.stdout.write(`${passed}/${results.length} passed.\n`);
  }
  return results.every((r) => r.passed) ? 0 : 1;
}
