/**
 * Fuzzy ranking for the Go to Table quick pick, reusing the DB Map's pure search (substring and
 * subsequence matching, tables before columns). VS Code's own quick pick filter only matches
 * prefixes, camel-case humps and contiguous substrings, so `usem` would not find `users.email`.
 * No VS Code APIs (unit tested).
 */

import type { TableEntry } from '../core/schemaText';
import { search, type SearchItem } from '../webview/search';

/** Identity of an entry: its table and, for columns, the column. */
export function entryKey(e: Pick<TableEntry, 'entityId' | 'column'>): string {
  return `${e.entityId}\u0000${e.column ?? ''}`;
}

interface EntryItem extends SearchItem {
  entry: TableEntry;
}

/** Returns a ranking function over `entries` (the search items are built once). */
export function createEntrySearch(entries: readonly TableEntry[]): (query: string, limit?: number) => TableEntry[] {
  const items: EntryItem[] = entries.map((entry) => ({
    entityId: entry.entityId,
    haystack: entry.name.toLowerCase(),
    label: entry.name,
    kind: entry.column === undefined ? 'table' : 'column',
    ...(entry.column === undefined ? {} : { column: entry.column }),
    entry,
  }));
  return (query, limit = 100) => search(items, query, limit).map((hit) => (hit.item as EntryItem).entry);
}
