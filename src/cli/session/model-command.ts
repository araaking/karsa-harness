// `/model` for Karsa's own engine: a picker on a terminal, a numbered list elsewhere, switching by id,
// number or search (also to another configured provider), and favorites.

import type { Config } from "../../config";
import { errorMessage } from "../../shared/errors";
import { stripTerminalControls } from "../../shared/terminal-text";
import { readFavorites, setFavorite } from "../store/model-favorites";
import type { Catalog, ModelCatalog, ModelFetchFailure } from "./model-catalog";
import { isIdLike, searchModels } from "./model-search";
import { configuredModels } from "./model-switch";
import { capRows, modelRows, rowKey, searchRows, type ModelRow } from "./model-view";
import type { Session } from "./session";
import type { ProviderSlot, ProviderSwitch } from "./session-providers";

const MAX_LISTED = 30;
const MAX_COMPLETIONS = 50;
const SUBCOMMANDS: ReadonlySet<string> = new Set(["fav", "unfav", "favs"]);

export interface ModelChoice {
  value: string;
  label: string;
  /** "current", provider, context window and price, as far as they are known. */
  hint: string;
  section: string;
  group?: string;
}

/** What the picker shows for the text typed so far, and where the cursor goes. */
export interface ModelList {
  items: ModelChoice[];
  cursor: number;
}

/** Lets the user choose on a terminal; `undefined` when they cancel. */
export type ModelPicker = (
  list: (query: string) => ModelList,
  toggleFavorite: (value: string) => void,
  note: string,
) => Promise<string | undefined>;

export interface ModelCompletion {
  id: string;
  hint: string;
}

/** One row of what `/model` lists, for a front end that draws its own picker. */
export interface ModelEntry {
  /** The configured provider's id (see `providerId`). */
  provider: string;
  providerName: string;
  model: string;
  /** "★ Favorites", "Recently used" or the provider's heading: a model may come under more than one. */
  section: string;
  favorite: boolean;
  current: boolean;
}

function failureLabel(failure: ModelFetchFailure | undefined): string | undefined {
  if (!failure) return undefined;
  switch (failure.reason) {
    case "auth":
      return `HTTP ${failure.status}: check API key`;
    case "unsupported":
      return `HTTP ${failure.status}: listing unsupported`;
    case "rate_limit":
      return "HTTP 429: rate limited";
    case "http":
      return `HTTP ${failure.status}`;
    case "timeout":
      return "timed out";
    case "invalid_response":
      return "invalid JSON response";
    case "network":
      return "network error";
  }
}

function sourceNote(catalog: Catalog): string {
  const several = catalog.providers.length > 1;
  return (["registry", "configured"] as const)
    .flatMap((source) => {
      const failed = catalog.providers.filter((l) => l.source === source && l.missing === undefined);
      if (failed.length === 0) return [];
      const names = failed.map((l) => {
        const why = failureLabel(l.fetchError);
        return why ? `${l.slot.name} (${why})` : l.slot.name;
      });
      const singleWhy = failureLabel(failed[0]?.fetchError);
      const whose = several
        ? `The model list of ${names.join(", ")}`
        : singleWhy
          ? `The provider's model list (${singleWhy})`
          : "The provider's model list";
      return source === "registry"
        ? [`${whose} could not be fetched: the rest comes from the models.dev catalog.`]
        : [`${whose} could not be fetched: showing configured and recently used models.`];
    })
    .join(" ");
}

export interface ModelCommand {
  run(args: string, signal?: AbortSignal): Promise<string>;
  /** What the composer offers after `/model `. */
  completions(partial: string): ModelCompletion[];
  /** Every row of the list, uncapped. May ask the providers; one that fails does not fail it. */
  modelEntries(): Promise<ModelEntry[]>;
}

export function createModelCommand(i: {
  session: Session;
  providers: ProviderSwitch;
  config: Config;
  home: string;
  catalog: ModelCatalog;
  pick?: ModelPicker;
}): ModelCommand {
  const { session, providers, config, home, catalog, pick } = i;
  /** What the last list showed: a number the user types refers to it. */
  let shown: ModelRow[] | undefined;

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
  const isCurrent = (row: ModelRow): boolean => row.model === session.agent.model && row.provider.id === providers.current().id;
  const hint = (row: ModelRow): string => {
    // A provider's own section already says whose the model is.
    const elsewhere = providers.slots.length > 1 && (row.section === "★ Favorites" || row.section === "Recently used");
    return [...(isCurrent(row) ? ["current"] : []), ...(elsewhere ? [row.provider.name] : []), ...facts(row.model)].join(" · ");
  };
  const label = (row: ModelRow): string => `${stripTerminalControls(row.model)}${row.favorite ? " ★" : ""}`;

  const rowsOf = (from: Catalog): ModelRow[] => modelRows(from, readFavorites(home));

  /** Numbers the rows under their headings, and remembers them. */
  const numbered = (rows: ModelRow[]): string[] => {
    shown = rows;
    const width = String(rows.length).length;
    return rows.flatMap((row, at) => {
      const before = rows[at - 1];
      const about = hint(row);
      return [
        ...(before?.section === row.section ? [] : [row.section]),
        ...(row.group === undefined || (before?.section === row.section && before.group === row.group) ? [] : [` ${row.group}`]),
        `  ${String(at + 1).padStart(width)}. ${label(row)}${about ? `  — ${about}` : ""}`,
      ];
    });
  };

  const switchTo = (model: string, slot: ProviderSlot): string => {
    try {
      session.setModel(model, slot.id);
    } catch (e) {
      return `Cannot switch to ${stripTerminalControls(model)} on ${slot.name}: ${errorMessage(e)}.`.replace(/\.\.$/, ".");
    }
    const note = session.windowOf(model) === undefined ? " Its context window is unknown; the previous limit still applies." : "";
    return `Switched to ${stripTerminalControls(model)} on ${slot.name}.${note}`;
  };
  const choose = (row: ModelRow): string => switchTo(row.model, row.provider);

  const picker = async (from: Catalog, run: ModelPicker, signal: AbortSignal | undefined): Promise<string> => {
    const unchanged = `Model unchanged (${stripTerminalControls(session.agent.model)}).`;
    if (signal?.aborted) return unchanged;
    let rows = rowsOf(from);
    const byValue = new Map<string, ModelRow>();
    const list = (query: string): ModelList => {
      const found = query.trim() === "" ? undefined : searchRows(rows, query);
      const visible = found?.rows ?? rows;
      const items = visible.map((row) => {
        byValue.set(rowKey(row), row);
        const about = hint(row);
        return { value: rowKey(row), label: label(row), hint: about, section: row.section, ...(row.group !== undefined ? { group: row.group } : {}) };
      });
      return { items, cursor: found?.best ?? Math.max(0, visible.findIndex(isCurrent)) };
    };
    const toggle = (value: string): void => {
      const row = byValue.get(value);
      if (!row) return;
      try {
        setFavorite(home, { provider: row.provider.id, model: row.model }, !row.favorite);
      } catch {
        return; // The star on screen shows it did not take.
      }
      rows = rowsOf(from);
    };
    const chosen = await run(list, toggle, sourceNote(from));
    const row = chosen === undefined ? undefined : byValue.get(chosen);
    return row ? choose(row) : unchanged;
  };

  const listAll = async (signal: AbortSignal | undefined): Promise<string> => {
    const from = await catalog.list();
    if (pick) return picker(from, pick, signal);
    const rows = rowsOf(from);
    const listed = capRows(rows, MAX_LISTED);
    const count = rows.length > listed.length ? `Showing ${listed.length} of ${rows.length}. ` : "";
    const note = sourceNote(from);
    return [
      `Current model: ${stripTerminalControls(session.agent.model)} on ${providers.current().name}`,
      ...numbered(listed),
      `${count}Type /model <text> to filter (@provider or @vendor narrows), /model <number> or /model <id> to switch, /model fav <id> to star.`,
      ...(note ? [note] : []),
    ].join("\n");
  };

  const matchList = (heading: string, rows: ModelRow[], verb = "switch"): string => {
    const listed = capRows(rows, MAX_LISTED);
    const more = rows.length - listed.length;
    return [
      heading,
      ...numbered(listed),
      ...(more > 0 ? [`… and ${more} more: type a longer text.`] : []),
      verb === "switch" ? "Type /model <number> or the full id to switch." : `Type /model ${verb} <number> to pick one.`,
    ].join("\n");
  };

  const byNumber = async (typed: string): Promise<ModelRow | string> => {
    shown ??= capRows(rowsOf(await catalog.list()), MAX_LISTED);
    return shown[Number(typed) - 1] ?? `No model number ${typed}: the list has ${shown.length}. Type /model to see it.`;
  };

  /**
   * The one row a text means: an exact id (on the current provider, if it is there), else the only
   * match that is not a mere subsequence, else the only one if it is close. Otherwise the candidates,
   * `loose` when they are all mere subsequences.
   */
  const find = (rows: ModelRow[], query: string): { row: ModelRow } | { many: ModelRow[]; loose?: boolean } => {
    const found = searchRows(rows, query);
    const words = query.split(/\s+/).filter((t) => !t.startsWith("@"));
    if (words.length === 0) return { many: found.rows };
    const id = words.length === 1 ? words[0]! : undefined;
    const exactly = found.rows.filter((r) => r.model === id);
    const exact = exactly.length > 0 ? exactly : found.rows.filter((r) => r.model.toLowerCase() === id?.toLowerCase());
    if (exact.length > 0) {
      const here = exact.find((r) => r.provider.id === providers.current().id) ?? (exact.length === 1 ? exact[0] : undefined);
      return here ? { row: here } : { many: exact };
    }
    const strong = found.matches.filter((m) => m.tier < 3);
    const only = strong.length === 1 ? strong[0] : strong.length === 0 && found.matches.length === 1 && found.matches[0]!.safe ? found.matches[0] : undefined;
    return only ? { row: only.row } : { many: found.rows, loose: strong.length === 0 };
  };

  const unknown = (typed: string): string =>
    `Unknown model "${typed}": neither config.toml nor the model catalog knows it. ` +
    `Configured: ${configuredModels(config).join(", ")}. Use "/model ${typed} --force" to switch anyway.`;

  const byText = async (query: string): Promise<string> => {
    const result = find(rowsOf(await catalog.list()), query);
    if ("row" in result) return choose(result.row);
    const typed = stripTerminalControls(query);
    const oneWord = /^[^@\s]+$/.test(query);
    if (result.many.length === 0) return oneWord ? unknown(typed) : `No model matches "${typed}".`;
    // A whole id that only loosely resembles others is most likely a typo, or a model nobody lists.
    if (result.loose && oneWord && isIdLike(query)) return matchList(`${unknown(typed)}\nThe closest:`, result.many);
    return matchList(`${result.many.length} model${result.many.length === 1 ? " matches" : "s match"} "${typed}":`, result.many);
  };

  /** A whole id that config.toml, the price tables or the catalog know needs no search. */
  const known = async (model: string): Promise<string> => {
    const current = providers.current();
    if (providers.slots.length === 1) return switchTo(model, current);
    const offering = (from: Catalog) => from.providers.filter((l) => l.ids.includes(model)).map((l) => l.slot);
    let owners = offering(catalog.peek());
    if (!owners.includes(current)) owners = offering(await catalog.list());
    if (owners.includes(current)) return switchTo(model, current);
    if (owners.length <= 1) return switchTo(model, owners[0] ?? current);
    return byText(model);
  };

  /** `fav` and `unfav`: what they name is found like a model to switch to; nothing named is the current one. */
  const star = async (words: string[], on: boolean): Promise<string> => {
    const verb = on ? "fav" : "unfav";
    const typed = words.join(" ");
    let row: ModelRow;
    if (words.length === 0) {
      row = { provider: providers.current(), model: session.agent.model, section: "", favorite: false };
    } else if (/^\d+$/.test(typed)) {
      const at = await byNumber(typed);
      if (typeof at === "string") return at;
      row = at;
    } else {
      const starred = readFavorites(home);
      // Only a favorite can be unstarred, so only favorites are searched: nothing to ask anyone.
      const from = on ? rowsOf(await catalog.list()) : modelRows({ ...catalog.peek(), recent: [] }, starred).filter((r) => r.section === "★ Favorites");
      const result = find(from, typed);
      if (!("row" in result)) {
        if (result.many.length > 0) return matchList(`${result.many.length} models match "${stripTerminalControls(typed)}":`, result.many, verb);
        return on ? `No model matches "${stripTerminalControls(typed)}".` : `"${stripTerminalControls(typed)}" is not a favorite.`;
      }
      row = result.row;
    }
    const name = `${stripTerminalControls(row.model)} (${row.provider.name})`;
    try {
      const changed = setFavorite(home, { provider: row.provider.id, model: row.model }, on);
      if (on) return changed ? `Added ${name} to favorites.` : `${name} is already a favorite.`;
      return changed ? `Removed ${name} from favorites.` : `${name} is not a favorite.`;
    } catch (e) {
      return `Could not save the favorite: ${errorMessage(e)}`;
    }
  };

  const listFavorites = (): string => {
    const all = readFavorites(home);
    const rows = modelRows({ ...catalog.peek(), recent: [] }, all).filter((r) => r.section === "★ Favorites");
    const gone = all.length - rows.length;
    const note = gone > 0 ? [`${gone} more belong to providers config.toml no longer names.`] : [];
    if (rows.length === 0) return ["No favorites yet: /model fav <id> adds one, or Ctrl+F in the picker.", ...note].join("\n");
    return [...numbered(rows), ...note, "Type /model <number> to switch, /model unfav <number> to remove."].join("\n");
  };

  return {
    async run(args, signal) {
      const tokens = args.trim().split(/\s+/).filter((t) => t !== "");
      const force = tokens.some((t) => t === "--force" || t === "force");
      const rest = tokens.filter((t) => t !== "--force" && t !== "force");
      const [head, ...tail] = rest;
      if (head === undefined) return listAll(signal);
      if (head === "favs" && tail.length === 0) return listFavorites();
      if (head === "fav" || head === "unfav") return star(tail, head === "fav");
      const filters = rest.filter((t) => t.startsWith("@"));
      const words = rest.filter((t) => !t.startsWith("@"));
      if (force) {
        if (words.length !== 1) return "Usage: /model [@provider] <id> --force";
        const named = providers.slots.filter((s) => filters.every((f) => s.name.toLowerCase().replace(/\s+/g, "").includes(f.slice(1).toLowerCase())));
        if (filters.length === 0) return switchTo(words[0]!, providers.current());
        if (named.length === 1) return switchTo(words[0]!, named[0]!);
        if (named.length > 1) {
          return `Multiple configured providers match ${filters.join(" ")}: ${named.map((s) => s.name).join(", ")}. Narrow the @provider filter.`;
        }
        return `No configured provider matches ${filters.join(" ")} (${providers.slots.map((s) => s.name).join(", ")}).`;
      }
      if (filters.length === 0 && words.length === 1) {
        if (/^\d+$/.test(head)) {
          const at = await byNumber(head);
          return typeof at === "string" ? at : choose(at);
        }
        if (session.knowsModel(head)) return known(head);
      }
      return byText(rest.join(" "));
    },
    async modelEntries() {
      return rowsOf(await catalog.list()).map((row) => ({
        provider: row.provider.id,
        providerName: row.provider.name,
        model: row.model,
        section: row.section,
        favorite: row.favorite,
        current: isCurrent(row),
      }));
    },
    completions(partial) {
      if (partial.startsWith("-") || partial.startsWith("@") || /^\d+$/.test(partial) || SUBCOMMANDS.has(partial)) return [];
      const rows = rowsOf(catalog.peek());
      const once = new Map<string, ModelRow>();
      for (const row of rows) if (!once.has(row.model)) once.set(row.model, row);
      // Enter takes the first: a loose match that may not be meant is not offered.
      const matches = searchModels([...once.values()].map((row) => ({ id: row.model, provider: row.provider.name, row })), partial)
        .filter((m) => m.tier < 3 || m.safe)
        .map((m) => m.item.row);
      const exact = matches.findIndex((r) => r.model.toLowerCase() === partial.toLowerCase());
      // A known id typed in full must run as typed, not as a longer one from the list.
      if (exact < 0 && partial !== "" && session.knowsModel(partial)) return [];
      if (exact > 0) matches.unshift(...matches.splice(exact, 1));
      return matches.slice(0, MAX_COMPLETIONS).map((row) => {
        const about = [...(isCurrent(row) ? ["current"] : []), ...(row.provider.id === providers.current().id ? [] : [row.provider.name]), ...facts(row.model)];
        return { id: row.model, hint: about.join(" · ") };
      });
    },
  };
}
