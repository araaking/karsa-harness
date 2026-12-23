// `karsa schedule`: one-shot cron/heartbeat tick runner (F2-16 / E6.7).
// Always runs unattended, respects emergency stop, lockfile, and `max_runs_per_day`. Always on Karsa's
// own engine: a job nobody watches must not spend a subscription login through an external one.

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_SCHEDULE, heartbeatPath } from "../../config";
import { isScheduleDue } from "../../shared/schedule";
import { CliError, errorMessage, type CliDeps } from "../deps";
import { loadCliConfig } from "../session/config-loader";
import { estopReasonFor } from "../store/estop-store";
import { acquireScheduleLock, readScheduleState, writeScheduleState } from "../store/schedule-store";
import { runCommand } from "./run";

export const SCHEDULE_HELP = `Usage: karsa schedule [tick|status]

Evaluates due \`[[schedule.jobs]]\` entries and \`<home>/HEARTBEAT.md\`, running them unattended with
Karsa's own engine (\`[engine] kind\` does not apply).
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
    const jobs = cfg.jobs.map((job) => ({ ...job, activeHours: job.activeHours ?? cfg.activeHours }));
    const due = jobs.filter((job) => isScheduleDue(job, nowMs, state.lastRun[job.id])).map(({ id, prompt }) => ({ id, prompt }));
    const hb = heartbeatPath(loaded.home);
    const text = cfg.heartbeatEvery !== "off" && existsSync(hb) ? readFileSync(hb, "utf8").trim() : "";
    const beat = { id: "heartbeat", when: `every:${cfg.heartbeatEvery}`, prompt: text, activeHours: cfg.activeHours };
    // An empty task file calls no model.
    if (text !== "" && isScheduleDue(beat, nowMs, state.lastRun.heartbeat)) due.push({ id: beat.id, prompt: text });
    let failed = false;
    const engine = loaded.config.engine?.kind ?? "karsa";
    if (engine !== "karsa" && due.length > 0) {
      deps.stderr.write(`note: karsa schedule always uses Karsa's own engine; [engine] kind = "${engine}" is ignored for scheduled jobs.\n`);
    }
    for (const item of due) {
      if (state.runsToday >= cfg.maxRunsPerDay) {
        deps.stderr.write(`Daily schedule cap reached (${cfg.maxRunsPerDay}); stopping.\n`);
        break;
      }
      // Recorded before the run: a tick that dies mid-run does not repeat it.
      state.runsToday++;
      state.lastRun[item.id] = nowMs;
      writeScheduleState(loaded.home, state);
      try {
        // `--prompt=` form: a task that starts with "-" (a markdown list) is not read as an option.
        if ((await runCommand(["--engine=karsa", `--prompt=${item.prompt}`], deps)) !== 0) failed = true;
      } catch (e) {
        failed = true;
        deps.stderr.write(`schedule job "${item.id}" failed: ${errorMessage(e)}\n`);
      }
    }
    return failed ? 1 : 0;
  } finally {
    release();
  }
}
