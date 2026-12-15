/**
 * Executes generated SQLite seed scripts in an in-memory database (node:sqlite) with foreign keys
 * enforced, against schemas produced by the real parsers. Skipped when node:sqlite is unavailable
 * (Node < 22.5).
 */
import { describe, expect, it } from 'vitest';
import { logicalType, sqlType } from '../../src/core/logicalType';
import type { SchemaModel } from '../../src/core/model';
import { generateSeed, sqlString, type SeedOptions } from '../../src/core/seed';
import { toDdl } from '../../src/core/sqlgen';
import { CYCLES_SQL, PRISMA, RAILS, modelOf } from './seed-fixtures';
import { fromSql } from './sqlFixtures';

type Sqlite = typeof import('node:sqlite');
const sqlite: Sqlite | undefined = await import('node:sqlite').catch(() => undefined);

const q = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Minimal CREATE TABLE statements for the seeded tables (the real DDL generator lives elsewhere):
 * every many-to-one / one-to-one relation between seeded tables becomes an enforced FOREIGN KEY,
 * including ORM and inferred ones, which is stricter than most real databases.
 */
function sqliteDdl(model: SchemaModel, ids: ReadonlySet<string>): string {
  const out: string[] = [];
  for (const e of model.entities) {
    if (!ids.has(e.id)) continue;
    const pk = e.columns.filter((c) => c.primaryKey);
    const lines = e.columns.map((c) => {
      const lt = logicalType(c, { model, sources: e.sources, engine: e.engine });
      const intPk = pk.length === 1 && c.primaryKey && ['smallint', 'integer', 'bigint'].includes(lt.kind);
      const type = intPk ? 'INTEGER PRIMARY KEY' : sqlType(lt, 'sqlite');
      return `  ${q(c.name)} ${type}${c.nullable ? '' : ' NOT NULL'}${c.unique && !c.primaryKey ? ' UNIQUE' : ''}`;
    });
    const single = pk.length === 1 && lines.some((l) => l.includes('INTEGER PRIMARY KEY'));
    if (pk.length && !single) lines.push(`  PRIMARY KEY (${pk.map((c) => q(c.name)).join(', ')})`);
    for (const r of model.relations) {
      if (r.from !== e.id || r.cardinality === 'many-to-many' || !ids.has(r.to) || !r.fromColumns.length) continue;
      const parent = model.entities.find((x) => x.id === r.to)!;
      const to = r.toColumns.length ? r.toColumns : parent.columns.filter((c) => c.primaryKey).map((c) => c.name);
      lines.push(`  FOREIGN KEY (${r.fromColumns.map(q).join(', ')}) REFERENCES ${q(parent.name)} (${to.map(q).join(', ')})`);
    }
    out.push(`CREATE TABLE ${q(e.name)} (\n${lines.join(',\n')}\n);`);
    e.indexes.forEach((ix, i) => {
      if (ix.unique) out.push(`CREATE UNIQUE INDEX ${q(`ux_${e.name}_${i}`)} ON ${q(e.name)} (${ix.columns.map(q).join(', ')});`);
    });
  }
  return out.join('\n');
}

/** Creates the schema, runs the seed script and returns the database for assertions. */
function execute(model: SchemaModel, options: SeedOptions) {
  const seed = generateSeed(model, { ...options, dialect: 'sqlite', format: 'sql' });
  const db = new sqlite!.DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(sqliteDdl(model, new Set(seed.tables.map((t) => t.id))));
  db.exec(seed.text);
  const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${q(table)}`).get() as { n: number }).n;
  for (const t of seed.tables) {
    const name = model.entities.find((e) => e.id === t.id)!.name;
    expect(count(name), name).toBe(t.rows);
  }
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
  return { db, seed, count };
}

describe.skipIf(!sqlite)('seed data executed in SQLite', () => {
  it('loads a Rails schema.rb seed with every foreign key satisfied', () => {
    const model = modelOf({ 'db/schema.rb': RAILS });
    const { db, seed, count } = execute(model, { rows: 40, seed: 7 });
    expect(seed.tables.map((t) => t.name)).toEqual(['accounts', 'categories', 'tags', 'users', 'posts', 'comments', 'posts_tags']);
    expect(count('users')).toBe(40);
    // Self references only point at earlier rows; join rows are distinct pairs.
    const bad = db.prepare('SELECT COUNT(*) AS n FROM categories WHERE parent_id IS NOT NULL AND parent_id >= id').get() as { n: number };
    expect(bad.n).toBe(0);
    const pairs = db.prepare('SELECT COUNT(DISTINCT post_id || \'-\' || tag_id) AS n FROM posts_tags').get() as { n: number };
    expect(pairs.n).toBe(count('posts_tags'));
    const statuses = db.prepare('SELECT DISTINCT status FROM posts').all().map((r) => (r as { status: string }).status);
    expect(statuses.every((s) => ['draft', 'published', 'archived'].includes(s))).toBe(true);
  });

  it('loads a Prisma schema seed (one-to-one, composite key join model, cuid keys)', () => {
    const model = modelOf({ 'prisma/schema.prisma': PRISMA });
    const { db, count } = execute(model, { rows: { '*': 25, CategoriesOnPosts: 60 }, seed: 3 });
    expect(count('User')).toBe(25);
    expect(count('CategoriesOnPosts')).toBe(60);
    const profiles = db.prepare('SELECT COUNT(DISTINCT userId) AS n FROM Profile').get() as { n: number };
    expect(profiles.n).toBe(count('Profile'));
    const roles = db.prepare('SELECT DISTINCT role FROM "User"').all().map((r) => (r as { role: string }).role);
    expect(roles.every((r) => ['USER', 'ADMIN', 'MODERATOR'].includes(r))).toBe(true);
  });

  it('loads cycles, composite foreign keys and shared primary keys from plain DDL', () => {
    const model = modelOf({ 'db/schema.sql': CYCLES_SQL });
    const { db, seed, count } = execute(model, { rows: 30, seed: 11 });
    expect(seed.text).toContain('PRAGMA defer_foreign_keys = ON;');
    expect(seed.text).toMatch(/UPDATE departments SET manager_id = \d+ WHERE id = \d+;/);
    expect(seed.warnings.join('\n')).toMatch(/NOT NULL foreign keys form a cycle/);
    expect(seed.warnings.join('\n')).toMatch(/Skipped 1 view/);
    expect(count('employees')).toBe(30);
    // The UPDATEs ran: most departments have a manager now.
    const managed = db.prepare('SELECT COUNT(*) AS n FROM departments WHERE manager_id IS NOT NULL').get() as { n: number };
    expect(managed.n).toBeGreaterThan(15);
    const moods = db.prepare('SELECT DISTINCT current_mood AS m FROM employees').all().map((r) => (r as { m: string }).m);
    expect(moods.every((m) => ['happy', "it's fine", 'grumpy'].includes(m))).toBe(true);
  });

  it('round-trips string literals through SQLite', () => {
    const db = new sqlite!.DatabaseSync(':memory:');
    for (const s of ["O'Brien", "''", 'C:\\temp\\new', 'line 1\nline 2\r\n\tend', '\n', '', 'Zoë Søren Müller 日本 😀']) {
      expect((db.prepare(`SELECT ${sqlString(s, 'sqlite')} AS v`).get() as { v: string }).v).toBe(s);
    }
  });

  it('stays valid with many rows (batches, unique exhaustion, skewed references)', () => {
    const model = modelOf({ 'db/schema.sql': CYCLES_SQL, 'db/schema.rb': RAILS });
    const { seed } = execute(model, { rows: 450, seed: 99 });
    const total = seed.tables.reduce((n, t) => n + t.rows, 0);
    expect(total).toBeGreaterThan(5000);
  });

  it('loads into the tables toDdl creates (schema-qualified names, keywords, bounded types)', () => {
    // SQLite has no schemas: toDdl names the tables app_order and billing_order, and so must the seed.
    const model = fromSql(`
CREATE SCHEMA app; CREATE SCHEMA billing;
CREATE TABLE app."order" (id serial PRIMARY KEY, "returning" boolean NOT NULL, placed date NOT NULL UNIQUE, rank smallint UNIQUE, ip_address inet);
CREATE TABLE billing."order" (id serial PRIMARY KEY, order_id int NOT NULL REFERENCES app."order" (id), amount numeric(5,2) NOT NULL);
`);
    const db = new sqlite!.DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(toDdl(model, { dialect: 'sqlite' }));
    const seed = generateSeed(model, { rows: 300, dialect: 'sqlite' });
    db.exec(seed.text);
    expect(db.prepare('SELECT COUNT(*) AS n FROM app_order').get()).toEqual({ n: 300 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM billing_order').get()).toEqual({ n: 300 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    const range = db.prepare('SELECT MIN(rank) AS lo, MAX(rank) AS hi, MIN(placed) AS first, MAX(amount) AS top FROM app_order JOIN billing_order ON billing_order.order_id = app_order.id').get() as {
      lo: number;
      hi: number;
      first: string;
      top: number;
    };
    expect(range.lo).toBeGreaterThanOrEqual(-32768);
    expect(range.hi).toBeLessThanOrEqual(32767);
    expect(range.first >= '1900-01-01').toBe(true);
    expect(range.top).toBeLessThanOrEqual(999.99);
    db.close();
  });
});
