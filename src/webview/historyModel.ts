/**
 * Schema history, pure part of the webview: turns a snapshot + its diff into the model the diagram
 * draws (removed tables and columns kept as ghosts) with per-table / column / relation change
 * marks, and the small formatting helpers of the timeline (marker size, relative dates).
 * DOM-free so it is unit tested in a node environment.
 */

import { relationKey, type ChangeKind, type SchemaDiff } from '../core/diff';
import type { ChangeCounts } from '../core/historyTypes';
import type { Column, Entity, Relation, SchemaModel } from '../core/model';

export type Mark = ChangeKind;

export interface SnapshotMarks {
  entities: Map<string, Mark>;
  /** Entity id → lower-case column name → mark. */
  columns: Map<string, Map<string, Mark>>;
  /** Relation id (as drawn) → mark. */
  relations: Map<string, Mark>;
}

export interface ComposedSnapshot {
  /** The snapshot plus ghosts of what this commit removed. */
  model: SchemaModel;
  marks: SnapshotMarks;
  /** Entities this commit touched (added first), used to bring them into view. */
  touched: string[];
}

/** Id prefix of relations that only exist as ghosts (removed by the commit). */
export const GHOST_RELATION_PREFIX = 'history-removed:';

function ghostEntity(id: string, name: string, kind: Entity['kind'], columns: Column[]): Entity {
  return { id, name, kind, modelNames: [], columns, indexes: [], sources: [], files: [] };
}

/**
 * Composes what the diagram shows for one commit. `previous` (the schema before the commit, when
 * loaded) supplies full definitions of removed tables and relations; without it removed tables are
 * rebuilt from the diff and removed relations are not drawn.
 */
export function composeSnapshot(current: SchemaModel, diff: SchemaDiff, previous?: SchemaModel): ComposedSnapshot {
  const marks: SnapshotMarks = { entities: new Map(), columns: new Map(), relations: new Map() };
  const touched: string[] = [];
  const changes = new Map(diff.entities.map((c) => [c.id, c]));
  const prevById = new Map((previous?.entities ?? []).map((e) => [e.id, e]));

  const entities: Entity[] = current.entities.map((e) => {
    const change = changes.get(e.id);
    if (!change) return e;
    marks.entities.set(e.id, change.kind);
    const cols = new Map<string, Mark>();
    if (change.kind === 'added') {
      for (const c of e.columns) cols.set(c.name.toLowerCase(), 'added');
      marks.columns.set(e.id, cols);
      return e;
    }
    for (const c of change.columns) cols.set(c.name.toLowerCase(), c.kind);
    marks.columns.set(e.id, cols);
    const removed = change.columns.filter((c) => c.kind === 'removed' && c.before).map((c) => c.before!);
    if (!removed.length) return e;
    // Removed columns stay visible (struck through) where they used to be, when the old order is known.
    const oldOrder = prevById.get(e.id)?.columns.map((c) => c.name.toLowerCase());
    const columns = [...e.columns];
    for (const col of removed) {
      const at = oldOrder ? oldOrder.indexOf(col.name.toLowerCase()) : -1;
      columns.splice(at >= 0 ? Math.min(at, columns.length) : columns.length, 0, col);
    }
    return { ...e, columns };
  });

  for (const change of diff.entities) {
    if (change.kind !== 'removed') continue;
    const old = prevById.get(change.id);
    const ghost = old ?? ghostEntity(change.id, change.name, change.entityKind, change.columns.map((c) => c.before).filter((c): c is Column => !!c));
    entities.push(ghost);
    marks.entities.set(change.id, 'removed');
  }
  for (const kind of ['added', 'changed', 'removed'] as const) {
    for (const change of diff.entities) if (change.kind === kind) touched.push(change.id);
  }

  const relationChanges = new Map(diff.relations.map((r) => [r.key, r.kind]));
  const relations: Relation[] = current.relations.map((r) => {
    const kind = relationChanges.get(relationKey(r));
    if (kind) marks.relations.set(r.id, kind);
    return r;
  });
  if (previous) {
    const ids = new Set(entities.map((e) => e.id));
    for (const r of previous.relations) {
      if (relationChanges.get(relationKey(r)) !== 'removed' || !ids.has(r.from) || !ids.has(r.to)) continue;
      const id = `${GHOST_RELATION_PREFIX}${r.id}`;
      relations.push({ ...r, id });
      marks.relations.set(id, 'removed');
    }
  }

  return { model: { ...current, entities, relations }, marks, touched };
}

/** Radius of a timeline marker: area proportional to the amount of change, 5 to 12 px. */
export function markerRadius(total: number, maxTotal: number): number {
  const MIN = 5;
  const MAX = 12;
  if (total <= 0 || maxTotal <= 0) return MIN;
  const t = Math.sqrt(Math.min(total, maxTotal) / maxTotal);
  return Math.round((MIN + (MAX - MIN) * t) * 10) / 10;
}

/** Shares of the marker pie (added, changed, removed) in percent; they sum to 100 for a non-empty change. */
export function markerShares(c: ChangeCounts): { added: number; changed: number; removed: number } {
  if (c.total <= 0) return { added: 0, changed: 0, removed: 0 };
  const added = (c.added / c.total) * 100;
  const changed = (c.changed / c.total) * 100;
  return { added, changed, removed: Math.max(0, 100 - added - changed) };
}

/** The dominant kind of change, used for the marker's accessible label and fallback colour. */
export function markerTone(c: ChangeCounts): 'added' | 'changed' | 'removed' | 'mixed' | 'none' {
  if (c.total <= 0) return 'none';
  const kinds = (['added', 'changed', 'removed'] as const).filter((k) => c[k] > 0);
  return kinds.length === 1 ? kinds[0] : 'mixed';
}

const UNITS: [limit: number, ms: number, unit: string][] = [
  [60_000, 1000, 'second'],
  [3_600_000, 60_000, 'minute'],
  [86_400_000, 3_600_000, 'hour'],
  [7 * 86_400_000, 86_400_000, 'day'],
  [30 * 86_400_000, 7 * 86_400_000, 'week'],
  [365 * 86_400_000, 30 * 86_400_000, 'month'],
  [Infinity, 365 * 86_400_000, 'year'],
];

/** `3 weeks ago`, `just now`, `in 2 days` (clock skew). */
export function relativeTime(ms: number | undefined, now: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return 'unknown date';
  const delta = now - ms;
  const abs = Math.abs(delta);
  if (abs < 45_000) return 'just now';
  for (const [limit, unitMs, unit] of UNITS) {
    if (abs < limit) {
      const n = Math.max(1, Math.round(abs / unitMs));
      const text = `${n} ${unit}${n === 1 ? '' : 's'}`;
      return delta >= 0 ? `${text} ago` : `in ${text}`;
    }
  }
  return 'unknown date';
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Compact marker label: `Mar 3`, or `Mar '23` for another year. Uses local time. */
export function shortDate(ms: number | undefined, now: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return sameYear ? `${MONTHS[d.getMonth()]} ${d.getDate()}` : `${MONTHS[d.getMonth()]} '${String(d.getFullYear()).slice(-2)}`;
}

/** `+3 −1 ~2` with zero parts left out (`no changes` when empty). */
export function countsText(c: ChangeCounts): string {
  const parts: string[] = [];
  if (c.added) parts.push(`+${c.added}`);
  if (c.removed) parts.push(`−${c.removed}`);
  if (c.changed) parts.push(`~${c.changed}`);
  return parts.join(' ') || 'no changes';
}

/** Index to show after pressing ← / → (`count` includes the trailing "Now" marker). */
export function stepIndex(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  return Math.max(0, Math.min(count - 1, current + delta));
}
