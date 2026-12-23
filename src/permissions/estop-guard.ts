// While an emergency stop is on (F2-09): the ways, beyond `estop resume` itself, in which a call of the
// model could lift it. This reads the command text, so it is not a sandbox: only the OS sandbox keeps a
// program away from the state file.

import type { ToolCallInfo } from "../core/hooks";
import { changesNoFile } from "./bash-analysis";
import { actionAndResource } from "./policy";
import { resolveRealTarget } from "./rules";

export function reachesEstopState(
  call: ToolCallInfo,
  where: { cwd: string; home: string; stateFile: string; platform: NodeJS.Platform },
): boolean {
  const targets = call.resources?.length ? call.resources.map((r) => ({ ...call, describe: r })) : [call];
  const state = resolveRealTarget(where.stateFile, where.cwd, where.platform);
  return targets.some((target) => {
    const { action, resource } = actionAndResource(target);
    if (action === "write" || action === "edit") return resolveRealTarget(resource, where.cwd, where.platform) === state;
    if (action === "bash") {
      const flat = resource.replace(/["'\\]/g, "").toLowerCase();
      const names = ["estop", "karsa_home", ".karsa", where.home.toLowerCase()];
      return names.some((name) => flat.includes(name)) && !changesNoFile(resource);
    }
    return call.name.startsWith("mcp") && /\bestop\b/i.test(JSON.stringify(call.args ?? null));
  });
}
