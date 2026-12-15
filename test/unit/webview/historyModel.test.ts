import { describe, expect, it } from 'vitest';
import { diffSchemas } from '../../../src/core/diff';
import type { Column, Entity, Relation, SchemaModel } from '../../../src/core/model';
import {
  composeSnapshot,
  countsText,
  GHOST_RELATION_PREFIX,
  markerRadius,
  markerShares,
  markerTone,
  relativeTime,
  shortDate,
  stepIndex,
} from '../../../src/webview/historyModel';

const col = (name: string, extra: Partial<Column> = {}): Column => ({ name, type: 'int', nullable: false, primaryKey: false, unique: false, ...extra });
const ent = (id: string, columns: Column[], extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'table', modelNames: [], columns, indexes: [], sources: ['sql'], files: ['a.sql'], ...extra });
const rel = (id: string, from: string, to: string): Relation => ({ id, from, fromColumns: ['user_id'], to, toColumns: ['id'], cardinality: 'many-to-one', kind: 'foreign-key', optional: false, sources: ['sql'] });
const model = (entities: Entity[], relations: Relation[] = []): SchemaModel => ({
  version: 1,
  generatedAt: '',
  workspaceName: 'w',
  entities,
  relations,
  enums: [],
  engines: [],
  sources: [],
  warnings: [],
  stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
});

const id = col('id', { primaryKey: true });

describe('composeSnapshot', () => {
  const before = model(
    [ent('users', [id, col('legacy'), col('email', { type: 'varchar(100)' })]), ent('sessions', [id, col('user_id')]), ent('posts', [id, col('user_id')])],
    [rel('r1', 'sessions', 'users'), rel('r2', 'posts', 'users')],
  );
  const after = model(
    [ent('users', [id, col('email', { type: 'varchar(255)' }), col('avatar')]), ent('posts', [id, col('user_id')]), ent('invoices', [id, col('user_id')])],
    [rel('x2', 'posts', 'users'), rel('x3', 'invoices', 'users')],
  );
  const diff = diffSchemas(before, after);

  it('marks added, changed and removed tables, columns and relations', () => {
    const c = composeSnapshot(after, diff, before);
    expect(c.marks.entities).toEqual(new Map([['users', 'changed'], ['invoices', 'added'], ['sessions', 'removed']]));
    expect(c.marks.columns.get('users')).toEqual(new Map([['avatar', 'added'], ['email', 'changed'], ['legacy', 'removed']]));
    expect(c.marks.columns.get('invoices')).toEqual(new Map([['id', 'added'], ['user_id', 'added']]));
    expect(c.marks.columns.has('posts')).toBe(false);
    expect(c.marks.relations.get('x3')).toBe('added');
    expect(c.marks.relations.has('x2')).toBe(false); // unchanged, although its id differs between the models
    expect(c.marks.relations.get(`${GHOST_RELATION_PREFIX}r1`)).toBe('removed');
    expect(c.touched).toEqual(['invoices', 'users', 'sessions']);
  });

  it('keeps removed tables and columns as ghosts, removed columns at their old place', () => {
    const c = composeSnapshot(after, diff, before);
    expect(c.model.entities.map((e) => e.id)).toEqual(['users', 'posts', 'invoices', 'sessions']);
    expect(c.model.entities[0].columns.map((x) => x.name)).toEqual(['id', 'legacy', 'email', 'avatar']);
    expect(c.model.relations.map((r) => r.id)).toEqual(['x2', 'x3', `${GHOST_RELATION_PREFIX}r1`]);
    // The inputs are not modified.
    expect(after.entities.map((e) => e.id)).toEqual(['users', 'posts', 'invoices']);
    expect(after.entities[0].columns).toHaveLength(3);
  });

  it('rebuilds removed tables from the diff when the previous snapshot is not loaded', () => {
    const c = composeSnapshot(after, diff);
    const ghost = c.model.entities.find((e) => e.id === 'sessions')!;
    expect(ghost.columns.map((x) => x.name)).toEqual(['id', 'user_id']);
    expect(c.model.entities[0].columns.map((x) => x.name)).toEqual(['id', 'email', 'avatar', 'legacy']);
    expect(c.model.relations.some((r) => r.id.startsWith(GHOST_RELATION_PREFIX))).toBe(false);
  });

  it('returns the model unchanged for an empty diff', () => {
    const c = composeSnapshot(after, diffSchemas(after, after), after);
    expect(c.model.entities).toEqual(after.entities);
    expect(c.marks.entities.size + c.marks.relations.size).toBe(0);
    expect(c.touched).toEqual([]);
  });
});

describe('timeline markers', () => {
  it('scales the marker area with the amount of change, clamped to 5..12 px', () => {
    expect(markerRadius(0, 10)).toBe(5);
    expect(markerRadius(1, 1)).toBe(12);
    expect(markerRadius(50, 10)).toBe(12);
    const sizes = [1, 2, 5, 10].map((n) => markerRadius(n, 10));
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
    expect(new Set(sizes).size).toBe(4);
  });

  it('splits the marker pie into added / changed / removed shares', () => {
    expect(markerShares({ added: 1, changed: 1, removed: 2, total: 4 })).toEqual({ added: 25, changed: 25, removed: 50 });
    expect(markerShares({ added: 0, changed: 0, removed: 0, total: 0 })).toEqual({ added: 0, changed: 0, removed: 0 });
    expect(markerTone({ added: 3, changed: 0, removed: 0, total: 3 })).toBe('added');
    expect(markerTone({ added: 0, changed: 0, removed: 1, total: 1 })).toBe('removed');
    expect(markerTone({ added: 1, changed: 1, removed: 0, total: 2 })).toBe('mixed');
    expect(markerTone({ added: 0, changed: 0, removed: 0, total: 0 })).toBe('none');
  });

  it('formats counts', () => {
    expect(countsText({ added: 3, removed: 1, changed: 2, total: 6 })).toBe('+3 −1 ~2');
    expect(countsText({ added: 0, removed: 0, changed: 1, total: 1 })).toBe('~1');
    expect(countsText({ added: 0, removed: 0, changed: 0, total: 0 })).toBe('no changes');
  });

  it('steps through markers without leaving the range', () => {
    expect(stepIndex(2, 1, 4)).toBe(3);
    expect(stepIndex(3, 1, 4)).toBe(3);
    expect(stepIndex(0, -1, 4)).toBe(0);
    expect(stepIndex(0, 1, 0)).toBe(-1);
  });
});

describe('dates', () => {
  const now = Date.UTC(2026, 11, 15, 12, 0, 0);
  const day = 86_400_000;

  it('formats relative times', () => {
    expect(relativeTime(now - 10_000, now)).toBe('just now');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5 minutes ago');
    expect(relativeTime(now - 3_600_000, now)).toBe('1 hour ago');
    expect(relativeTime(now - 2 * day, now)).toBe('2 days ago');
    expect(relativeTime(now - 21 * day, now)).toBe('3 weeks ago');
    expect(relativeTime(now - 90 * day, now)).toBe('3 months ago');
    expect(relativeTime(now - 800 * day, now)).toBe('2 years ago');
    expect(relativeTime(now + 2 * day, now)).toBe('in 2 days');
    expect(relativeTime(undefined, now)).toBe('unknown date');
  });

  it('formats short marker dates', () => {
    const d = new Date(2026, 2, 3, 12).getTime();
    expect(shortDate(d, new Date(2026, 5, 1).getTime())).toBe('Mar 3');
    expect(shortDate(d, new Date(2027, 5, 1).getTime())).toBe("Mar '26");
    expect(shortDate(undefined, now)).toBe('');
  });
});
