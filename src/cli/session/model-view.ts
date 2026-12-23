// How `/model` lays the models out: favorites, recently used, then one section per provider (an
// aggregator's by vendor), and what a search leaves of that.

import type { Favorite } from "../store/model-favorites";
import type { Catalog, ModelRef, ProviderModelList } from "./model-catalog";
import { searchModels } from "./model-search";
import type { ProviderSlot } from "./session-providers";

export interface ModelRow {
  provider: ProviderSlot;
  model: string;
  section: string;
  /** The vendor sub-group inside an aggregator's section. */
  group?: string;
  favorite: boolean;
}

export const refKey = (ref: ModelRef): string => `${ref.provider} ${ref.model}`;
export const rowKey = (row: ModelRow): string => refKey({ provider: row.provider.id, model: row.model });

const vendorOf = (id: string): string | undefined => (id.indexOf("/") > 0 ? id.slice(0, id.indexOf("/")) : undefined);

/** An aggregator's ids look like `vendor/model`, of several vendors. */
function byVendor(list: ProviderModelList): { model: string; group?: string }[] {
  const vendors = list.ids.map(vendorOf).filter((v): v is string => v !== undefined);
  if (vendors.length * 2 < list.ids.length || new Set(vendors).size < 2) return list.ids.map((model) => ({ model }));
  const order = (model: string) => vendorOf(model) ?? "";
  return [...list.ids]
    .sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0))
    .map((model) => ({ model, ...(vendorOf(model) !== undefined ? { group: `${vendorOf(model)}/` } : {}) }));
}

export const sectionTitle = (list: ProviderModelList): string =>
  `${list.slot.name} (${list.slot.primary ? "primary" : "fallback"})${list.missing !== undefined ? ` — ${list.missing} is not set` : ""}`;

export function modelRows(catalog: Catalog, favorites: readonly Favorite[]): ModelRow[] {
  const slots = new Map(catalog.providers.map((l) => [l.slot.id, l.slot]));
  const starred = new Set(favorites.map(refKey));
  const row = (ref: ModelRef, section: string, group?: string): ModelRow[] => {
    const provider = slots.get(ref.provider);
    // A favorite of a provider the config no longer names cannot be picked.
    if (!provider) return [];
    return [{ provider, model: ref.model, section, ...(group !== undefined ? { group } : {}), favorite: starred.has(refKey(ref)) }];
  };
  return [
    ...favorites.flatMap((f) => row(f, "★ Favorites")),
    ...catalog.recent.flatMap((r) => row(r, "Recently used")),
    ...catalog.providers.flatMap((list) =>
      byVendor(list).flatMap(({ model, group }) => row({ provider: list.slot.id, model }, sectionTitle(list), group)),
    ),
  ];
}

export interface FoundRows {
  /** The matching rows, each model once, in their sections, best first within each. */
  rows: ModelRow[];
  /** Index of the best match of all. */
  best: number;
  /** The matches by rank, with how good each is. */
  matches: { row: ModelRow; tier: number; safe: boolean }[];
}

export function searchRows(all: readonly ModelRow[], query: string): FoundRows {
  const once = new Map<string, ModelRow>();
  for (const row of all) if (!once.has(rowKey(row))) once.set(rowKey(row), row);
  const found = searchModels([...once.values()].map((row) => ({ id: row.model, provider: row.provider.name, row })), query);
  const matches = found.map((m) => ({ row: m.item.row, tier: m.tier, safe: m.safe }));
  const rank = new Map(matches.map((m, i) => [m.row, i]));
  // Sections keep their order; so do vendor groups stay together, led by their best match.
  const first = new Map<string, number>();
  const groupKey = (row: ModelRow) => `${row.section}\n${row.group ?? ""}`;
  for (const { row } of matches) if (!first.has(groupKey(row))) first.set(groupKey(row), rank.get(row)!);
  const sections = [...new Set([...once.values()].map((r) => r.section))];
  const rows = matches
    .map((m) => m.row)
    .sort(
      (a, b) =>
        sections.indexOf(a.section) - sections.indexOf(b.section) || first.get(groupKey(a))! - first.get(groupKey(b))! || rank.get(a)! - rank.get(b)!,
    );
  return { rows, best: Math.max(0, rows.indexOf(matches[0]?.row!)), matches };
}

/** At most `max` rows, shared between the sections so each one shows some. */
export function capRows(rows: readonly ModelRow[], max: number): ModelRow[] {
  const sizes = new Map<string, number>();
  for (const row of rows) sizes.set(row.section, (sizes.get(row.section) ?? 0) + 1);
  const take = new Map<string, number>();
  let left = max;
  let open = [...sizes.keys()];
  while (left > 0 && open.length > 0) {
    const share = Math.max(1, Math.floor(left / open.length));
    for (const section of open) {
      const add = Math.min(share, sizes.get(section)! - (take.get(section) ?? 0), left);
      take.set(section, (take.get(section) ?? 0) + add);
      left -= add;
    }
    open = open.filter((s) => take.get(s)! < sizes.get(s)!);
  }
  const used = new Map<string, number>();
  return rows.filter((row) => {
    used.set(row.section, (used.get(row.section) ?? 0) + 1);
    return used.get(row.section)! <= (take.get(row.section) ?? 0);
  });
}
