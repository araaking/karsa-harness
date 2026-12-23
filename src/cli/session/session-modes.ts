// The live switches of a session: its mode (with what follows from it), its permission posture and
// plan mode.

import { DEFAULT_MODE, type Config, type PermissionMode, type SessionModeName } from "../../config";
import type { SessionOptions } from "./session-types";

export function createSessionModes(config: Config, opts: Pick<SessionOptions, "sessionMode" | "permissionMode" | "allowAll">) {
  let mode: SessionModeName = opts.sessionMode ?? config.mode?.default ?? DEFAULT_MODE.default;
  let permissionMode: PermissionMode = opts.allowAll
    ? "auto"
    : (opts.permissionMode ?? config.permissions.defaultMode ?? "ask");
  let planMode = false;
  // The same rule as the agent's: an explicit mode wins over `[limits] parallel_tools`.
  let parallel = mode === "parallel" || (opts.sessionMode === undefined && (config.limits.parallelTools ?? false));
  return {
    mode: () => mode,
    switchMode(next: SessionModeName): void {
      mode = next;
      parallel = next === "parallel";
    },
    parallelTools: () => parallel,
    /** What `[modes.<name>]` restricts the current mode to. */
    customMode() {
      const cm = config.modes?.[mode];
      if (!cm) return undefined;
      return {
        ...(cm.groups ? { groups: cm.groups } : {}),
        ...(cm.editGlobs ? { editGlobs: cm.editGlobs } : {}),
      };
    },
    planMode: () => planMode,
    setPlanMode(on: boolean): void {
      planMode = on;
    },
    permissionMode: () => permissionMode,
    setPermissionMode(next: PermissionMode): void {
      permissionMode = next;
    },
  };
}
