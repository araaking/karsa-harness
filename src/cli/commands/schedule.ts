// `karsa schedule`: one-shot cron/heartbeat tick runner (F2-16 / E6.7).
// Always runs unattended, respects emergency stop, lockfile, and `max_runs_per_day`.

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_SCHEDULE, heartbeatPath } from "../../config";
import { isScheduleDue } from "../../shared/schedule";
import { CliError, type CliDeps } from "../deps";
import { loadCliConfig } from "../session/config-loader";
import { estopReasonFor } from "../store/estop-store";
import { acquireScheduleLock, readScheduleState, writeScheduleState } from "../store/schedule-store";
import { runCommand } from "./run";

export const SCHEDULE_HELP = `Usage: karsa schedule [tick|status]

Evaluates due \`[[schedule.jobs]]\` entries and \`<home>/HEARTBEAT.md\`, running them unattended.
`;

export async function scheduleCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(SCHEDULE_HELP);
    return 0;
  }
  const sub = positionals[0] ?? "status";
  const loaded = await loadCliConfig(deps);
  const cfg = loaded.config.schedule ?? DEFAULT_SCHEDULE;

  if (sub === "status") {
    const st = readScheduleState(loaded.home, deps.now());
    deps.stdout.write(`Schedule enabled: ${cfg.enabled}; runs today: ${st.runsToday}/${cfg.maxRunsPerDay}; jobs: ${cfg.jobs.length}\n`);
    return 0;
  }
  if (sub !== "tick") throw new CliError(`Unknown schedule subcommand "${sub}".`, 2);
  if (!cfg.enabled) {
    deps.stdout.write("Schedule is disabled ([schedule] enabled = false).\n");
    return 0;
  }
  const estop = estopReasonFor(loaded.home, "schedule");
  if (estop) {
    deps.stderr.write(`${estop}\n`);
    return 1;
  }
  const release = acquireScheduleLock(loaded.home);
  if (!release) {
    deps.stdout.write("Another schedule tick is already running; skipping.\n");
    return 0;
  }
  try {
    const nowMs = deps.now();
    const state = readScheduleState(loaded.home, nowMs);
    const due: { id: string; prompt: string }[] = [];
    for (const job of cfg.jobs) {
      if (isScheduleDue(job, nowMs, state.lastRun[job.id])) {
        due.push({ id: job.id, prompt: job.prompt });
      }
    }
    const hb = heartbeatPath(loaded.home);
    if (due.length === 0 && existsSync(hb)) {
      const text = readFileSync(hb, "utf8").trim();
      if (text !== "") due.push({ id: "heartbeat", prompt: text });
    }
    for (const item of due) {
      if (state.runsToday >= cfg.maxRunsPerDay) {
        deps.stderr.write(`Daily schedule cap reached (${cfg.maxRunsPerDay}); stopping.\n`);
        break;
      }
      state.runsToday++;
      state.lastRun[item.id] = nowMs;
      writeScheduleState(loaded.home, state);
      await runCommand(["-p", item.prompt], deps);
    }
    return 0;
  } finally {
    release();
  }
}
