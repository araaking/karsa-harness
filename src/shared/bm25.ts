// Shared deterministic BM25 ranker used by deferred `tool_search` and session `history` search.

export interface RankDoc<T = unknown> {
  id: string;
  /** Primary field (e.g. tool name or session title), weighted higher and eligible for exact-match bonus. */
  title: string;
  /** Secondary body text (e.g. description or message snippets). */
  body: string;
  payload: T;
}

export interface RankHit<T = unknown> {
  id: string;
  score: number;
  payload: T;
}

const wordSegmenter =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : undefined;

/** Splits text into lowercase word tokens, keeping underscores/identifiers split for search recall. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const lower = text.toLowerCase();
  if (wordSegmenter) {
    for (const seg of wordSegmenter.segment(lower)) {
      if (!seg.isWordLike) continue;
      for (const piece of seg.segment.split(/[_-]+/)) {
        if (piece.length > 0) out.push(piece);
      }
    }
    return out;
  }
  for (const m of lower.matchAll(/[\p{L}\p{N}]+/gu)) {
    out.push(m[0]);
  }
  return out;
}

export interface RankOptions {
  limit?: number;
  /** Weight multiplier for title token frequency relative to body. Default 3. */
  titleWeight?: number;
  /** Bonus when the raw query matches the title (or is contained in it). Default 4. */
  exactTitleBonus?: number;
}

/**
 * Deterministic BM25 ranking over `docs`. Ties break deterministically by `id` ascending.
 */
export function rankBm25<T>(docs: readonly RankDoc<T>[], query: string, opts: RankOptions = {}): RankHit<T>[] {
  const qTokens = tokenize(query);
  if (docs.length === 0 || qTokens.length === 0) return [];
  const rawQuery = query.trim().toLowerCase();
  const titleWeight = opts.titleWeight ?? 3;
  const exactBonus = opts.exactTitleBonus ?? 4;
  const limit = opts.limit ?? 10;
  const k1 = 1.2;
  const b = 0.75;

  const prepared = docs.map((doc) => {
    const titleTokens = tokenize(doc.title);
    const bodyTokens = tokenize(doc.body);
    const tf = new Map<string, number>();
    for (const t of titleTokens) tf.set(t, (tf.get(t) ?? 0) + titleWeight);
    for (const t of bodyTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    const length = titleTokens.length * titleWeight + bodyTokens.length;
    return { doc, tf, length };
  });

  const avgdl = Math.max(1, prepared.reduce((s, d) => s + d.length, 0) / prepared.length);
  const uniqueQ = [...new Set(qTokens)];
  const df = new Map<string, number>();
  for (const term of uniqueQ) {
    let count = 0;
    for (const p of prepared) {
      if (p.tf.has(term)) count++;
    }
    df.set(term, count);
  }

  const hits: RankHit<T>[] = [];
  for (const p of prepared) {
    let score = 0;
    for (const term of uniqueQ) {
      const freq = p.tf.get(term) ?? 0;
      if (freq === 0) continue;
      const n = df.get(term) ?? 0;
      const idf = Math.log(1 + (prepared.length - n + 0.5) / (n + 0.5));
      score += (idf * (freq * (k1 + 1))) / (freq + k1 * (1 - b + (b * p.length) / avgdl));
    }
    const lowerTitle = p.doc.title.toLowerCase();
    if (rawQuery !== "" && lowerTitle === rawQuery) score += exactBonus * 2;
    else if (rawQuery !== "" && lowerTitle.includes(rawQuery)) score += exactBonus;
    if (score > 0) hits.push({ id: p.doc.id, score, payload: p.doc.payload });
  }

  hits.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return hits.slice(0, Math.max(0, limit));
}
