// The live switches of a session: its mode (with what follows from it), its permission posture and
// plan mode. A `[modes.<name>]` table (F2-07) adds a mode, or restricts a built-in one: its
// `groups` / `edit_globs` hold at the gate, and its `model`, `prompt` and `max_turns` apply while
// the mode is on.

import { DEFAULT_MODE, modeTable, type Config, type PermissionMode, type SessionModeName } from "../../config";
import type { Agent } from "../../core";
import { resolveTierModel } from "./agent-profiles";
import { modelLimits } from "./model-switch";
import { providerId } from "./session-llm";
import type { ProviderSwitch } from "./session-providers";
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

const defaultMode = (config: Config): SessionModeName => config.mode?.default ?? DEFAULT_MODE.default;
const defaultPermissionMode = (config: Config): PermissionMode => config.permissions.defaultMode ?? "ask";
/** The model a mode puts `chosen` on: its own (named for the primary provider), else `chosen`. */
const modeModel = (config: Config, mode: SessionModeName, chosen: string): string =>
  resolveTierModel(modeTable(config.modes, mode)?.model, config.models, chosen);

/** What a new session starts with when nothing is chosen for it. */
export function sessionDefaults(config: Config) {
  const mode = defaultMode(config);
  const model = modeModel(config, mode, config.llm.model);
  const provider = providerId(config.llm);
  return {
    provider,
    model,
    effort: modelLimits(config, model, provider).effort ?? ("off" as const),
    permissionMode: defaultPermissionMode(config),
    mode,
  };
}

type ModeOptions = Pick<SessionOptions, "sessionMode" | "permissionMode" | "allowAll" | "model" | "maxTurns">;

/** A model and the configured provider it runs on; without one, the primary. */
export interface ModelChoice {
  model: string;
  providerId?: string;
}

export function createSessionModes(config: Config, opts: ModeOptions, providers: ProviderSwitch, restored?: ModelChoice) {
  let mode: SessionModeName = opts.sessionMode ?? defaultMode(config);
  // What the user chose (`--model`, else what a resumed session last used, else the config; `/model`
  // changes it). A mode with a model of its own applies it over this one while the mode is on.
  let chosen: ModelChoice = opts.model !== undefined ? { model: opts.model } : (restored ?? { model: config.llm.model });
  /** A mode's model is named by the config for the primary provider. */
  const choiceOf = (name: SessionModeName): ModelChoice => {
    const model = modeModel(config, name, chosen.model);
    return model === chosen.model ? chosen : { model };
  };
  const providerOf = (choice: ModelChoice): string => choice.providerId ?? providers.slots[0]!.id;
  /** `--max-turns` of a run wins, then the mode's, then `[limits]`. */
  const maxTurns = (): number => opts.maxTurns ?? modeTable(config.modes, mode)?.maxTurns ?? config.limits.maxTurns;
  /** The mode's prompt is part of the system prompt, after `base`. */
  const system = (base: string): string => {
    const prompt = modeTable(config.modes, mode)?.prompt?.trim();
    return prompt ? `${base}\n\n${prompt}` : base;
  };
  /** Throws, and changes nothing, when the provider cannot be moved to now. */
  const switchTo = (agent: Agent, choice: ModelChoice, windowOf: (model: string) => number | undefined): void => {
    providers.use(providerOf(choice), choice.model);
    const limits = modelLimits(config, choice.model, providerOf(choice));
    agent.switchModel(choice.model, { contextWindow: windowOf(choice.model), ...limits });
  };
  let permissionMode: PermissionMode = opts.allowAll
    ? "auto"
    : (opts.permissionMode ?? defaultPermissionMode(config));
  let planMode = false;
  // The same rule as the agent's: an explicit mode wins over `[limits] parallel_tools`.
  let parallel = mode === "parallel" || (opts.sessionMode === undefined && (config.limits.parallelTools ?? false));
  return {
    mode: () => mode,
    system,
    maxTurns,
    /** What the session starts on: `--model` wins over the mode's. */
    start(): { model: string; providerId: string } {
      const choice = opts.model !== undefined ? chosen : choiceOf(mode);
      return { model: choice.model, providerId: providerOf(choice) };
    },
    /** Throws why switching to mode `next` cannot happen now. */
    checkMode(next: SessionModeName): void {
      providers.check(providerOf(choiceOf(next)));
    },
    /** Gives the live agent what the mode now on says about model, system prompt and turn limit. */
    apply(agent: Agent, base: string, windowOf: (model: string) => number | undefined): void {
      const next = choiceOf(mode);
      // Only on a change: a switch resets the effort to the model's own.
      if (next.model !== agent.model || providerOf(next) !== providers.current().id) switchTo(agent, next, windowOf);
      agent.setSystem(system(base));
      agent.setMaxTurns(maxTurns());
    },
    /** `/model`: applies now, and is what modes without a model of their own go back to. */
    useModel(agent: Agent, choice: ModelChoice, windowOf: (model: string) => number | undefined): void {
      switchTo(agent, choice, windowOf);
      chosen = choice;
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
