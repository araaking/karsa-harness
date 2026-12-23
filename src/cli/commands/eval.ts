// `karsa eval`: offline replay or live evaluation runner (F2-01).

import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { CliError, type CliDeps } from "../deps";
import { loadCliConfig } from "../session/config-loader";
import { runEvalSuite } from "../session/eval-runner";
import { resolveApiKey } from "../session/session-env";
import { buildLlmChain } from "../session/session-llm";

export const EVAL_HELP = `Usage: karsa eval <dir> --replay | --live [options]

Runs evaluation cases (*.json) inside isolated temporary copies of their fixtures.

Options:
      --replay            Replay recorded session JSONL turns offline (no network)
      --live              Run against the configured live model (requires a cost cap)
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
  const mode = values.live ? "live" : "replay";
  const trials = values.trials ? Number.parseInt(values.trials, 10) : 1;
  if (!Number.isInteger(trials) || trials < 1) throw new CliError("--trials must be a positive integer.", 2);

  let liveClient;
  let model: string | undefined;
  let maxCostUsd: number | undefined;
  if (mode === "live") {
    const loaded = await loadCliConfig(deps);
    const parsedMax = values["max-cost"] !== undefined ? Number(values["max-cost"]) : loaded.config.limits.maxCostUsd;
    if (parsedMax === undefined || !(parsedMax > 0) || !Number.isFinite(parsedMax)) {
      throw new CliError("--live eval requires a cost cap (--max-cost <usd> or [limits] max_cost_usd).", 2);
    }
    maxCostUsd = parsedMax;
    const apiKey = resolveApiKey(loaded.config, deps.env);
    const chain = buildLlmChain({ config: loaded.config, deps, apiKey, onWarning: (m) => void deps.stderr.write(`warning: ${m}\n`) });
    liveClient = chain.llm;
    model = loaded.config.llm.model;
  }

  const results = await runEvalSuite({
    dir: resolve(deps.cwd, dir),
    mode,
    ...(liveClient ? { liveClient } : {}),
    ...(model ? { model } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    trials,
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
