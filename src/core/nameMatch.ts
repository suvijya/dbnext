/**
 * The one fuzzy name matcher of DBNext: how close a typed or generated name is to a table, model,
 * column or enum name. Used by the schema query layer (schemaQuery.ts, behind the MCP server, the
 * language model tools and `@dbnext`) and as the variant fallback of the DB Map search and Go to
 * Table (webview/search.ts).
 *
 * It replaced three matchers: substring / subsequence matching (kept in webview/search.ts for
 * type-ahead highlighting), a stem-based exact / prefix / substring score and this one, which was
 * the only one tolerant of case, separators, plurals AND typos at once.
 *
 * Its own module, depending only on naming.ts, so the webview bundle does not pull in the rest of
 * the query layer. Pure TypeScript: no Node / VS Code / DOM APIs.
 */

import { singularize, words } from './naming';

/** Normalised form of a name: singular lower-case words, and their concatenation. */
export interface NameKey {
  key: string;
  words: string[];
}

/** Memo of {@link nameKeyOf} results; names repeat a lot (every `id`, `created_at`…). */
export type NameKeyCache = Map<string, NameKey>;

export function nameKeyOf(text: string, cache?: NameKeyCache): NameKey {
  const hit = cache?.get(text);
  if (hit) return hit;
  const ws = words(text).map((w) => singularize(w.toLowerCase()));
  const value = { key: ws.length ? ws.join('') : text.toLowerCase(), words: ws };
  cache?.set(text, value);
  return value;
}

/**
 * Comparison key that ignores case, separators and plurals:
 * `OrderItems`, `order_items`, `order-item` and `orderItem` all give `orderitem`.
 */
export function nameKey(text: string): string {
  return nameKeyOf(text).key;
}

/** Levenshtein distance, or `max + 1` as soon as it is certain to exceed `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Score of a case / separator / plural variant (`User` for `users`). */
export const VARIANT_SCORE = 95;

/**
 * How well `candidate` matches `query`, 0 (no match) to 100 (identical). Exact text beats
 * case / separator / plural variants, which beat prefixes, substrings, all-words and typo matches.
 * Scores below 30 only share a short word (`id`) and are not worth showing.
 */
export function matchScore(query: string, candidate: string, cache?: NameKeyCache): number {
  const q = query.trim().toLowerCase();
  if (!q || !candidate) return 0;
  if (q === candidate.toLowerCase()) return 100;
  const qn = nameKeyOf(query, cache);
  const cn = nameKeyOf(candidate, cache);
  if (!qn.key || !cn.key) return 0;
  if (qn.key === cn.key) return VARIANT_SCORE;
  if (cn.key.startsWith(qn.key)) return Math.max(60, 85 - (cn.key.length - qn.key.length));
  if (cn.key.includes(qn.key)) return Math.max(50, 75 - (cn.key.length - qn.key.length));
  const hit = qn.words.filter((w) => cn.words.some((x) => x === w || (w.length >= 3 && x.startsWith(w))));
  if (qn.words.length > 1 && hit.length === qn.words.length) return 65;
  if (qn.key.length >= 4) {
    const max = qn.key.length >= 8 ? 2 : 1;
    const d = editDistance(qn.key, cn.key, max);
    if (d <= max) return 60 - 5 * d;
  }
  // Some words match: weighted by how much of the query they cover, so a shared `id` alone stays below the cut-off.
  const covered = hit.reduce((n, w) => n + w.length, 0);
  return covered ? Math.round(20 + (25 * covered) / qn.key.length) : 0;
}
