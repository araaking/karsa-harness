// `<home>/model-favorites.json`: the models starred in `/model`. A favorite is a model on one
// configured provider (named by its id, which holds no URL and no key), so the same model id under
// two providers stays two. A file that cannot be read counts as empty.

import { readFileSync } from "node:fs";
import { modelFavoritesPath } from "../../config";
import { atomicWriteFileSync } from "../../shared/atomic-file";
import { isRecord } from "../../shared/is-record";

export interface Favorite {
  /** The configured provider's id. */
  provider: string;
  model: string;
}

export function readFavorites(home: string): Favorite[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(modelFavoritesPath(home), "utf8"));
    const list = isRecord(parsed) && Array.isArray(parsed.favorites) ? parsed.favorites : [];
    return list.flatMap((f: unknown) =>
      isRecord(f) && typeof f.provider === "string" && typeof f.model === "string" ? [{ provider: f.provider, model: f.model }] : [],
    );
  } catch {
    return [];
  }
}

/** Stars or unstars; false when it already was that way. Throws when the file cannot be written. */
export function setFavorite(home: string, favorite: Favorite, on: boolean): boolean {
  const all = readFavorites(home);
  const same = (f: Favorite) => f.provider === favorite.provider && f.model === favorite.model;
  if (all.some(same) === on) return false;
  const favorites = on ? [...all, { provider: favorite.provider, model: favorite.model }] : all.filter((f) => !same(f));
  atomicWriteFileSync(modelFavoritesPath(home), `${JSON.stringify({ version: 1, favorites }, null, 2)}\n`, {
    mode: 0o600,
    dirMode: 0o700,
  });
  return true;
}
