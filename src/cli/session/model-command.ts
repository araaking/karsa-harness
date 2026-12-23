// `/model` for Karsa's own engine: a picker on a terminal, a numbered list elsewhere, and switching
// by id, number or a text that matches one model.

import type { Config } from "../../config";
import { stripTerminalControls } from "../../shared/terminal-text";
import type { ModelCatalog, ModelSource } from "./model-catalog";
import { configuredModels } from "./model-switch";
import type { Session } from "./session";

const MAX_LISTED = 30;
const MAX_COMPLETIONS = 50;

export interface ModelChoice {
  value: string;
  label: string;
  /** "current", context window and price, as far as they are known. */
  hint: string;
}

/** Lets the user choose on a terminal, the current model first; `undefined` when they cancel. */
export type ModelPicker = (choices: ModelChoice[], note: string) => Promise<string | undefined>;

export interface ModelCompletion {
  id: string;
  hint: string;
}

const SOURCE_NOTE: Readonly<Record<ModelSource, string>> = {
  provider: "",
  registry: "The provider's model list could not be fetched: the rest comes from the models.dev catalog.",
  configured: "The provider's model list could not be fetched: showing configured and recently used models.",
};

export interface ModelCommand {
  run(args: string, signal?: AbortSignal): Promise<string>;
  /** What the composer offers after `/model `. */
  completions(partial: string): ModelCompletion[];
}

export function createModelCommand(i: {
  session: Session;
  config: Config;
  catalog: ModelCatalog;
  pick?: ModelPicker;
}): ModelCommand {
  const { session, config, catalog, pick } = i;
  /** What the last list showed: a number the user types refers to it. */
  let shown: string[] | undefined;

  const perMillion = (id: string, side: "input" | "output"): number | undefined => {
    const cost = session.costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, [side]: 1000 }, id);
    return cost === undefined ? undefined : Number((cost * 1000).toFixed(4));
  };
  const facts = (id: string): string[] => {
    const window = session.windowOf(id);
    const [input, output] = [perMillion(id, "input"), perMillion(id, "output")];
    return [
      ...(window === undefined ? [] : [window >= 1e6 ? `${Number((window / 1e6).toFixed(2))}M ctx` : `${Math.round(window / 1000)}k ctx`]),
      ...(input === undefined || output === undefined ? [] : [`$${input}/$${output} per M`]),
    ];
  };
  const hint = (id: string): string => [...(id === session.agent.model ? ["current"] : []), ...facts(id)].join(" · ");

  const rows = (all: string[], some: string[]): string[] => {
    const width = String(all.length).length;
    return some.slice(0, MAX_LISTED).map((id) => {
      const about = hint(id);
      return `  ${String(all.indexOf(id) + 1).padStart(width)}. ${stripTerminalControls(id)}${about ? `  — ${about}` : ""}`;
    });
  };

  const switchTo = (id: string): string => {
    session.setModel(id);
    const note = session.windowOf(id) === undefined ? " Its context window is unknown; the previous limit still applies." : "";
    return `Model switched to ${stripTerminalControls(id)}.${note}`;
  };

  const listAll = async (signal: AbortSignal | undefined): Promise<string> => {
    const { ids, source } = await catalog.list();
    const current = stripTerminalControls(session.agent.model);
    if (pick) {
      const unchanged = `Model unchanged (${current}).`;
      if (signal?.aborted) return unchanged;
      const chosen = await pick(ids.map((id) => ({ value: id, label: id, hint: hint(id) })), SOURCE_NOTE[source]);
      return chosen === undefined ? unchanged : switchTo(chosen);
    }
    shown = ids;
    const count = ids.length > MAX_LISTED ? `Showing ${MAX_LISTED} of ${ids.length}. ` : "";
    return [
      `Current model: ${current}`,
      ...rows(ids, ids),
      `${count}Type /model <text> to filter, /model <number> or /model <id> to switch.`,
      ...(SOURCE_NOTE[source] ? [SOURCE_NOTE[source]] : []),
    ].join("\n");
  };

  const byNumber = async (typed: string): Promise<string> => {
    shown ??= (await catalog.list()).ids;
    const id = shown[Number(typed) - 1];
    return id === undefined ? `No model number ${typed}: the list has ${shown.length}. Type /model to see it.` : switchTo(id);
  };

  /** An id nobody knows: an exact or single match in the list is taken, else it is not a model. */
  const byText = async (target: string): Promise<string> => {
    const { ids } = await catalog.list();
    const text = target.toLowerCase();
    const matches = ids.filter((id) => id.toLowerCase().includes(text));
    const exact = ids.includes(target) ? target : matches.find((id) => id.toLowerCase() === text);
    if (exact !== undefined) return switchTo(exact);
    if (matches.length === 1) return switchTo(matches[0]!);
    const typed = stripTerminalControls(target);
    if (matches.length === 0) {
      return (
        `Unknown model "${typed}": neither config.toml nor the model catalog knows it. ` +
        `Configured: ${configuredModels(config).join(", ")}. Use "/model ${typed} --force" to switch anyway.`
      );
    }
    shown = ids;
    const more = matches.length - MAX_LISTED;
    return [
      `${matches.length} models match "${typed}":`,
      ...rows(ids, matches),
      ...(more > 0 ? [`… and ${more} more: type a longer text.`] : []),
      "Type /model <number> or the full id to switch.",
    ].join("\n");
  };

  return {
    async run(args, signal) {
      const tokens = args.trim().split(/\s+/).filter((t) => t !== "");
      const force = tokens.some((t) => t === "--force" || t === "force");
      const [target, ...extra] = tokens.filter((t) => t !== "--force" && t !== "force");
      if (target === undefined) return listAll(signal);
      if (extra.length > 0) return "Usage: /model [id|number|text] [--force]";
      if (force) return switchTo(target);
      if (/^\d+$/.test(target)) return byNumber(target);
      return session.knowsModel(target) ? switchTo(target) : byText(target);
    },
    completions(partial) {
      if (partial.startsWith("-") || /^\d+$/.test(partial)) return [];
      const text = partial.toLowerCase();
      const matches = catalog.peek().filter((id) => id.toLowerCase().includes(text));
      const exact = matches.findIndex((id) => id.toLowerCase() === text);
      // A known id typed in full must run as typed, not as a longer one from the list.
      if (exact < 0 && partial !== "" && session.knowsModel(partial)) return [];
      if (exact > 0) matches.unshift(...matches.splice(exact, 1));
      return matches.slice(0, MAX_COMPLETIONS).map((id) => ({ id, hint: hint(id) }));
    },
  };
}
