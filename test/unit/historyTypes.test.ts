import { describe, expect, it } from 'vitest';
import { diffSchemas } from '../../src/core/diff';
import { changeCounts, compactModel, firstLine } from '../../src/core/historyTypes';
import type { Column, Entity, Relation, SchemaModel } from '../../src/core/model';

const col = (name: string, extra: Partial<Column> = {}): Column => ({ name, type: 'int', nullable: false, primaryKey: false, unique: false, ...extra });
const ent = (id: string, columns: Column[], extra: Partial<Entity> = {}): Entity => ({ id, name: id, kind: 'table', modelNames: [], columns, indexes: [], sources: ['sql'], files: ['a.sql'], ...extra });
const rel = (from: string, to: string, extra: Partial<Relation> = {}): Relation => ({
  id: `${from}>${to}`,
  from,
  fromColumns: [`${to}_id`],
  to,
  toColumns: ['id'],
  cardinality: 'many-to-one',
  kind: 'foreign-key',
  optional: false,
  sources: ['sql'],
  ...extra,
});
const model = (entities: Entity[], relations: Relation[] = []): SchemaModel => ({
  version: 1,
  generatedAt: '',
  workspaceName: 'w',
  entities,
  relations,
  enums: [],
  engines: [],
  sources: [],
  warnings: [{ message: 'x' }],
  stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
});

describe('changeCounts', () => {
  it('sums tables, columns, relations and enums per kind', () => {
    const before = model([ent('users', [col('id'), col('legacy'), col('email', { type: 'varchar(100)' })]), ent('old', [col('id')])]);
    const after = model([ent('users', [col('id'), col('avatar'), col('email', { type: 'varchar(255)' })]), ent('posts', [col('id'), col('users_id')])], [rel('posts', 'users')]);
    const c = changeCounts(diffSchemas(before, after));
    // + posts, + avatar, + relation · − old, − legacy · ~ users (the table) and ~ email (the column), like the diff summary
    expect(c).toEqual({ added: 3, removed: 2, changed: 2, total: 7 });
  });

  it('is zero for an empty diff', () => {
    expect(changeCounts(diffSchemas(model([]), model([])))).toEqual({ added: 0, removed: 0, changed: 0, total: 0 });
  });
});

describe('firstLine', () => {
  it('keeps the subject line only, trimmed and capped', () => {
    expect(firstLine('  Add invoices  \n\nLong body')).toBe('Add invoices');
    expect(firstLine('a\r\nb')).toBe('a');
    expect(firstLine('')).toBe('');
    expect(firstLine('x'.repeat(300), 10)).toBe(`${'x'.repeat(9)}…`);
  });
});

describe('compactModel', () => {
  it('drops warnings and provenance but keeps the schema', () => {
    const prov = { derivation: 'declared' as const, confidence: 'high' as const, refs: [], notes: ['n'] };
    const m = model([ent('users', [col('id', { provenance: prov })], { provenance: prov })], [rel('users', 'users', { provenance: prov })]);
    const c = compactModel(m);
    expect(c.warnings).toEqual([]);
    expect(c.entities[0]).not.toHaveProperty('provenance');
    expect(c.entities[0].columns[0]).not.toHaveProperty('provenance');
    expect(c.relations[0]).not.toHaveProperty('provenance');
    expect(c.entities[0].columns[0].name).toBe('id');
    expect(m.entities[0].provenance).toBe(prov); // the input is not modified
  });
});
