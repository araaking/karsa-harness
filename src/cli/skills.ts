// `karsa skills`: inspect and undo the automatic snapshots taken before curator runs.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { resolveHome, skillsBackupsDir, skillsDir } from "../config";
import { CliError, type CliDeps } from "./deps";
import { listSnapshots, restoreLatestSnapshot } from "./skill-snapshots";

export const SKILLS_HELP = `Usage: karsa skills [options] [snapshots|undo [name]]

Lists skill-library snapshots (taken automatically before every curator review) or
restores the newest (or named) snapshot over ~/.karsa/skills.

Options:
  snapshots        List snapshots, newest first (default)
  undo [name]      Restore the newest (or named) snapshot (the current library is kept aside)
  -h, --help       Show this help
`;

export async function skillsCommand(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    options: { help: { type: "boolean", short: "h" } },
    allowPositionals: true,
    strict: true,
  });
  if (values.help) {
    deps.stdout.write(SKILLS_HELP);
    return 0;
  }
  const sub = positionals[0] ?? "snapshots";
  if (
    (sub !== "snapshots" && sub !== "undo") ||
    (sub === "snapshots" && positionals.length > 1) ||
    (sub === "undo" && positionals.length > 2)
  ) {
    throw new CliError("Usage: karsa skills [snapshots|undo [name]]", 2);
  }
  const home = resolveHome(deps.env, deps.homedir ?? homedir());
  const backups = skillsBackupsDir(home);
  if (sub === "undo") {
    try {
      const restored = restoreLatestSnapshot(skillsDir(home), backups, {
        now: deps.now,
        ...(positionals[1] !== undefined ? { name: positionals[1] } : {}),
      });
      deps.stdout.write(
        `Restored skill snapshot ${restored.name} (${restored.skillCount} skills). The previous library was kept aside under ${backups}.\n`,
      );
    } catch (e) {
      throw new CliError(e instanceof Error ? e.message : String(e), 1);
    }
    return 0;
  }
  const snapshots = listSnapshots(backups);
  if (snapshots.length === 0) {
    deps.stdout.write("No skill snapshots yet. (One is taken automatically before each curator review.)\n");
    return 0;
  }
  for (const s of snapshots) deps.stdout.write(`${s.name}  ${s.skillCount} skills\n`);
  return 0;
}
