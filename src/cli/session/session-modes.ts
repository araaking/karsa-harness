// The live switches of a session: its mode (with what follows from it), its permission posture and
// plan mode. A `[modes.<name>]` table (F2-07) adds a mode, or restricts a built-in one: its
// `groups` / `edit_globs` hold at the gate, and its `model`, `prompt` and `max_turns` apply while
// the mode is on.

import { DEFAULT_MODE, modeTable, type Config, type PermissionMode, type SessionModeName } from "../../config";
import type { Agent } from "../../core";
import { resolveTierModel } from "./agent-profiles";
import { modelLimits } from "./model-switch";
import type { SessionOptions } from "./session-types";

/** What `[modes.<name>]` restricts that mode to. */
export function modeRestriction(modes: Config["modes"], name: string) {
  const cm = modeTable(modes, name);
  if (!cm) return undefined;
  return {
    ...(cm.groups ? { groups: cm.groups } : {}),
    ...(cm.editGlobs ? { editGlobs: cm.editGlobs } : {}),
  };
}

type ModeOptions = Pick<SessionOptions, "sessionMode" | "permissionMode" | "allowAll" | "model" | "maxTurns">;

export function createSessionModes(config: Config, opts: ModeOptions) {
  let mode: SessionModeName = opts.sessionMode ?? config.mode?.default ?? DEFAULT_MODE.default;
  // What the user chose (`--model`, else the config; `/model` changes it). A mode with a model of
  // its own applies it over this one while the mode is on.
  let chosenModel = opts.model ?? config.llm.model;
  const modelOfMode = (): string => resolveTierModel(modeTable(config.modes, mode)?.model, config.models, chosenModel);
  /** `--max-turns` of a run wins, then the mode's, then `[limits]`. */
  const maxTurns = (): number => opts.maxTurns ?? modeTable(config.modes, mode)?.maxTurns ?? config.limits.maxTurns;
  /** The mode's prompt is part of the system prompt, after `base`. */
  const system = (base: string): string => {
    const prompt = modeTable(config.modes, mode)?.prompt?.trim();
    return prompt ? `${base}\n\n${prompt}` : base;
  };
  const switchTo = (agent: Agent, model: string, windowOf: (model: string) => number | undefined): void =>
    agent.switchModel(model, { contextWindow: windowOf(model), ...modelLimits(config, model) });
  let permissionMode: PermissionMode = opts.allowAll
    ? "auto"
    : (opts.permissionMode ?? config.permissions.defaultMode ?? "ask");
  let planMode = false;
  // The same rule as the agent's: an explicit mode wins over `[limits] parallel_tools`.
  let parallel = mode === "parallel" || (opts.sessionMode === undefined && (config.limits.parallelTools ?? false));
  return {
    mode: () => mode,
    system,
    maxTurns,
    /** The model the session starts on: `--model` wins over the mode's. */
    startModel: (): string => opts.model ?? modelOfMode(),
    /** Gives the live agent what the mode now on says about model, system prompt and turn limit. */
    apply(agent: Agent, base: string, windowOf: (model: string) => number | undefined): void {
      agent.setSystem(system(base));
      agent.setMaxTurns(maxTurns());
      // Only on a change: a switch resets the effort to the model's own.
      if (modelOfMode() !== agent.model) switchTo(agent, modelOfMode(), windowOf);
    },
    /** `/model`: applies now, and is what modes without a model of their own go back to. */
    useModel(agent: Agent, model: string, windowOf: (model: string) => number | undefined): void {
      chosenModel = model;
      switchTo(agent, model, windowOf);
    },
    switchMode(next: SessionModeName): void {
      mode = next;
      parallel = next === "parallel";
    },
    parallelTools: () => parallel,
    /** What `[modes.<name>]` restricts the current mode to. */
    customMode: () => modeRestriction(config.modes, mode),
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
