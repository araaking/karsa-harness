// The matcher behind `/model <text>` and the picker. Words are matched as subsequences against the
// model id, its name without the vendor prefix, the vendor and the provider; `@word` keeps one
// provider or vendor. Better kinds of match come first: exact, prefix, substring, then fuzzy.

export interface Searchable {
  id: string;
  /** The provider's name, as shown. */
  provider: string;
}

export interface ModelMatch<T> {
  item: T;
  /** 0 exact, 1 prefix, 2 substring, 3 fuzzy (the worst word counts). */
  tier: number;
  /** A match close enough to switch to without asking when it is the only one. */
  safe: boolean;
}

interface Hit {
  tier: number;
  /** Characters skipped by a fuzzy match. */
  gaps: number;
  safe: boolean;
}

const FUZZY = 3;
/** A match of the provider or vendor ranks just behind the same kind of match of the model. */
const NOT_THE_MODEL = 0.5;

/** Holds the separators of a model id, so it was meant as one rather than as a search word. */
export const isIdLike = (text: string): boolean => /[-/.:_]/.test(text);

const digitRuns = (text: string): string => (text.match(/\d+/g) ?? []).join(" ");
const isSegmentStart = (text: string, i: number): boolean => i === 0 || /[^a-z0-9]/.test(text[i - 1]!) || /\d/.test(text[i]!) !== /\d/.test(text[i - 1]!);

/** The fewest characters skipped to find `word` in order in `field`, starting where a part of it starts. */
function skipped(word: string, field: string): number | undefined {
  let best: number | undefined;
  for (let start = 0; start < field.length; start++) {
    if (field[start] !== word[0] || !isSegmentStart(field, start)) continue;
    let at = start;
    let found = 1;
    while (found < word.length && ++at < field.length) if (field[at] === word[found]) found++;
    if (found < word.length) continue;
    const gaps = at - start + 1 - word.length;
    if (best === undefined || gaps < best) best = gaps;
  }
  return best;
}

function hit(word: string, field: string): Hit | undefined {
  if (field === word) return { tier: 0, gaps: 0, safe: true };
  if (field.startsWith(word)) return { tier: 1, gaps: 0, safe: true };
  if (field.includes(word)) return { tier: 2, gaps: 0, safe: true };
  const gaps = skipped(word, field);
  if (gaps === undefined) return undefined;
  // A search word like "sonet" may be taken at its word; something typed like a whole id may be a typo,
  // and "opus5" must not be taken for "opus-4-5": with digits, the version numbers have to agree.
  const safe = gaps <= word.length && !isIdLike(word) && (!/\d/.test(word) || digitRuns(word) === digitRuns(field));
  return { tier: FUZZY, gaps, safe };
}

function wordHit(word: string, fields: readonly { text: string; behind: number }[]): Hit | undefined {
  let best: Hit | undefined;
  for (const { text, behind } of fields) {
    const found = hit(word, text);
    if (!found) continue;
    const ranked = { ...found, tier: found.tier + behind };
    if (!best || ranked.tier < best.tier || (ranked.tier === best.tier && ranked.gaps < best.gaps)) best = ranked;
  }
  return best;
}

/** The items that match every word and `@` filter of `query`, best first; all of them for no query. */
export function searchModels<T extends Searchable>(items: readonly T[], query: string): ModelMatch<T>[] {
  const tokens = query.toLowerCase().split(/\s+/).filter((t) => t !== "" && t !== "@");
  const words = tokens.filter((t) => !t.startsWith("@"));
  const filters = tokens.filter((t) => t.startsWith("@")).map((t) => t.slice(1));
  const matches = items.flatMap((item, index) => {
    const id = item.id.toLowerCase();
    const slash = id.indexOf("/");
    const vendor = slash > 0 ? id.slice(0, slash) : "";
    const name = id.slice(slash + 1);
    const provider = item.provider.toLowerCase().replace(/\s+/g, "");
    if (!filters.every((f) => vendor.includes(f) || provider.includes(f))) return [];
    const hits = words.map((word) => {
      const fields = [
        { text: name, behind: 0 },
        // Skipping across the vendor prefix only finds noise; typing the slash asks for the whole id.
        ...(id !== name && (word.includes("/") || id.includes(word)) ? [{ text: id, behind: 0 }] : []),
        ...(vendor ? [{ text: vendor, behind: NOT_THE_MODEL }] : []),
        { text: provider, behind: NOT_THE_MODEL },
      ];
      return wordHit(word, fields);
    });
    if (!hits.every((h): h is Hit => h !== undefined)) return [];
    return [{
      item,
      index,
      tier: Math.max(0, ...hits.map((h) => h.tier)),
      sum: hits.reduce((a, h) => a + h.tier, 0),
      gaps: hits.reduce((a, h) => a + h.gaps, 0),
      safe: hits.every((h) => h.safe),
    }];
  });
  matches.sort((a, b) => a.tier - b.tier || a.sum - b.sum || a.gaps - b.gaps || a.index - b.index);
  return matches.map(({ item, tier, safe }) => ({ item, tier: Math.floor(tier), safe }));
}
