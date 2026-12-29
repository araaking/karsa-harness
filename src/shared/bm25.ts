// Shared deterministic BM25 ranker used by deferred `tool_search` and session `history` search.

import { AbiReader, AbiWriter, callComputeWasm, encodeUtf8, hasLoneSurrogate } from "./compute-wasm";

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

const COMPLEX_SCRIPT_RE =
  /[\u0e00-\u109f\u1100-\u11ff\u1780-\u17ff\u19e0-\u19ff\u2e80-\u9fff\ua9e0-\uaa7f\uac00-\ud7af\uf900-\ufaff\uff65-\uff9f\u{20000}-\u{2fa1f}]/u;

function needsSegmenterFallback(text: string): boolean {
  if (hasLoneSurrogate(text)) return true;
  return wordSegmenter !== undefined && COMPLEX_SCRIPT_RE.test(text);
}

function tokenizeTs(text: string): string[] {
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

function decodeTokens(bytes: Uint8Array): string[] {
  const r = new AbiReader(bytes);
  const count = r.u32();
  const out: string[] = [];
  for (let i = 0; i < count; i++) out.push(r.lenStr());
  return out;
}

/** Splits text into lowercase word tokens, keeping underscores/identifiers split for search recall. */
export function tokenize(text: string): string[] {
  if (text === "") return [];
  if (needsSegmenterFallback(text)) return tokenizeTs(text);
  const bytes = encodeUtf8(text);
  const res = callComputeWasm("karsa_bm25_tokenize", bytes, Math.max(256, bytes.length * 2 + 16), decodeTokens);
  return res ?? tokenizeTs(text);
}

export interface RankOptions {
  limit?: number;
  /** Weight multiplier for title token frequency relative to body. Default 3. */
  titleWeight?: number;
  /** Bonus when the raw query matches the title (or is contained in it). Default 4. */
  exactTitleBonus?: number;
}

function rankBm25Ts<T>(docs: readonly RankDoc<T>[], query: string, opts: RankOptions = {}): RankHit<T>[] {
  const qTokens = tokenizeTs(query);
  if (docs.length === 0 || qTokens.length === 0) return [];
  const rawQuery = query.trim().toLowerCase();
  const titleWeight = opts.titleWeight ?? 3;
  const exactBonus = opts.exactTitleBonus ?? 4;
  const limit = opts.limit ?? 10;
  const k1 = 1.2;
  const b = 0.75;

  const prepared = docs.map((doc) => {
    const titleTokens = tokenizeTs(doc.title);
    const bodyTokens = tokenizeTs(doc.body);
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

function decodeBm25Hits(bytes: Uint8Array): { idx: number; score: number }[] {
  const r = new AbiReader(bytes);
  const count = r.u32();
  const out: { idx: number; score: number }[] = [];
  for (let i = 0; i < count; i++) {
    const idx = r.u32();
    const score = r.f64();
    out.push({ idx, score });
  }
  return out;
}

/**
 * Deterministic BM25 ranking over `docs`. Ties break deterministically by `id` ascending.
 */
export function rankBm25<T>(docs: readonly RankDoc<T>[], query: string, opts: RankOptions = {}): RankHit<T>[] {
  if (docs.length === 0 || query.trim() === "") return [];
  const rawLimit = opts.limit ?? 10;
  if (!(rawLimit > 0)) return [];
  const limit = Number.isFinite(rawLimit) ? Math.min(docs.length, Math.floor(rawLimit)) : docs.length;
  const titleWeight = opts.titleWeight ?? 3;
  const exactBonus = opts.exactTitleBonus ?? 4;
  if (!Number.isFinite(titleWeight) || !Number.isFinite(exactBonus)) {
    return rankBm25Ts(docs, query, opts);
  }
  if (needsSegmenterFallback(query)) return rankBm25Ts(docs, query, opts);
  for (const d of docs) {
    if (needsSegmenterFallback(d.id) || needsSegmenterFallback(d.title) || needsSegmenterFallback(d.body)) {
      return rankBm25Ts(docs, query, opts);
    }
  }

  const w = new AbiWriter(256 + docs.length * 64);
  w.u32(limit);
  w.f64(titleWeight);
  w.f64(exactBonus);
  w.lenStr(query);
  w.u32(docs.length);
  for (const d of docs) {
    w.lenStr(d.id);
    w.lenStr(d.title);
    w.lenStr(d.body);
  }
  const res = callComputeWasm("karsa_bm25_rank", w.finish(), Math.max(256, 4 + limit * 12), decodeBm25Hits);
  if (!res) return rankBm25Ts(docs, query, opts);
  return res.map(({ idx, score }) => {
    const doc = docs[idx]!;
    return { id: doc.id, score, payload: doc.payload };
  });
}
