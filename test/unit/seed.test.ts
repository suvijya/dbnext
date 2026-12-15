import { describe, expect, it } from 'vitest';
import { qualifiedName } from '../../src/core/format';
import type { Column, Entity, EnumDef, Relation, SchemaModel } from '../../src/core/model';
import { column } from '../../src/core/parser';
import {
  INTERACTIVE_SEED_LIMITS,
  estimateSeed,
  generateSeed,
  maxSeedRowsPerTable,
  quoteIdent,
  sqlString,
  writeSeed,
  type SeedOptions,
} from '../../src/core/seed';
import { CYCLES_SQL, PRISMA, RAILS, modelOf } from './seed-fixtures';
import { fromSql } from './sqlFixtures';

type Rows = Record<string, Record<string, unknown>[]>;

function entity(id: string, columns: Column[], extra: Partial<Entity> = {}): Entity {
  return { id, name: id, kind: 'table', modelNames: [], columns, indexes: [], sources: ['sql'], files: ['schema.sql'], ...extra };
}

function relation(from: string, fromColumns: string[], to: string, toColumns: string[], extra: Partial<Relation> = {}): Relation {
  return { id: `${from}.${fromColumns.join(',')}>${to}`, from, fromColumns, to, toColumns, cardinality: 'many-to-one', kind: 'foreign-key', optional: false, sources: ['sql'], ...extra };
}

function model(entities: Entity[], relations: Relation[] = [], enums: EnumDef[] = []): SchemaModel {
  return {
    version: 1,
    generatedAt: '',
    workspaceName: 'test',
    entities,
    relations,
    enums,
    engines: [],
    sources: [],
    warnings: [],
    stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
  };
}

const id = (name = 'id', type = 'integer') => column(name, type, { primaryKey: true, nullable: false });
const json = (m: SchemaModel, options: SeedOptions = {}): Rows => JSON.parse(generateSeed(m, { ...options, format: 'json' }).text) as Rows;
const fold = (v: unknown) => (typeof v === 'string' ? v.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() : JSON.stringify(v));

/** Every non-null foreign key value (each element for list keys) exists among the parent's rows. */
function expectReferentialIntegrity(m: SchemaModel, data: Rows): void {
  let checked = 0;
  for (const r of m.relations) {
    if (r.cardinality === 'many-to-many') continue;
    const child = m.entities.find((e) => e.id === r.from)!;
    const parent = m.entities.find((e) => e.id === r.to)!;
    const rows = data[qualifiedName(child)];
    const parents = data[qualifiedName(parent)];
    if (!rows || !parents) continue;
    const keys = new Set(parents.map((p) => JSON.stringify(r.toColumns.map((c) => p[c]))));
    for (const row of rows) {
      const value = r.fromColumns.map((c) => row[c]);
      if (value.some((v) => v === null)) continue;
      const tuples = Array.isArray(value[0]) && value.length === 1 ? (value[0] as unknown[]).map((v) => [v]) : [value];
      for (const t of tuples) {
        expect(keys.has(JSON.stringify(t)), `${child.name}.${r.fromColumns} = ${JSON.stringify(t)} -> ${parent.name}`).toBe(true);
        checked++;
      }
    }
  }
  expect(checked).toBeGreaterThan(0);
}

/** Primary keys, unique columns and unique indexes hold (case/accent-insensitively). */
function expectUniqueKeys(m: SchemaModel, data: Rows): void {
  for (const e of m.entities) {
    const rows = data[qualifiedName(e)];
    if (!rows?.length) continue;
    const sets = [e.columns.filter((c) => c.primaryKey).map((c) => c.name), ...e.columns.filter((c) => c.unique).map((c) => [c.name]), ...e.indexes.filter((i) => i.unique).map((i) => i.columns)];
    for (const cols of sets.filter((s) => s.length)) {
      const seen = new Set<string>();
      for (const row of rows) {
        const values = cols.map((c) => row[c]);
        if (values.some((v) => v === null || v === undefined)) continue; // NULL, or a computed column left out
        const key = values.map(fold).join('|');
        expect(seen.has(key), `${e.name}(${cols}) duplicate ${key}`).toBe(false);
        seen.add(key);
      }
    }
  }
}

function expectNotNull(m: SchemaModel, data: Rows): void {
  for (const e of m.entities) {
    for (const row of data[qualifiedName(e)] ?? []) {
      for (const c of e.columns) if (!c.nullable && c.name in row) expect(row[c.name], `${e.name}.${c.name}`).not.toBeNull();
    }
  }
}

describe('generateSeed: determinism', () => {
  const m = modelOf({ 'db/schema.sql': CYCLES_SQL });

  it('gives the same text for the same seed and different text for another', () => {
    for (const format of ['sql', 'json'] as const) {
      const a = generateSeed(m, { seed: 5, rows: 20, format }).text;
      expect(generateSeed(m, { seed: 5, rows: 20, format }).text).toBe(a);
      expect(generateSeed(m, { seed: 6, rows: 20, format }).text).not.toBe(a);
    }
  });

  it('keeps other columns stable when a column is added', () => {
    const base = model([entity('people', [id(), column('email', 'varchar(100)', { nullable: false }), column('city', 'text')])]);
    const more = model([entity('people', [id(), column('email', 'varchar(100)', { nullable: false }), column('nickname', 'text'), column('city', 'text')])]);
    const a = json(base, { rows: 15 }).people;
    const b = json(more, { rows: 15 }).people;
    expect(b.map((r) => r.city)).toEqual(a.map((r) => r.city));
  });

  it('uses a fixed reference date unless told otherwise', () => {
    const m2 = model([entity('events', [id(), column('created_at', 'timestamp', { nullable: false })])]);
    const dates = json(m2, { rows: 50 }).events.map((r) => Date.parse(`${r.created_at as string}Z`));
    expect(Math.max(...dates)).toBeLessThanOrEqual(Date.UTC(2026, 0, 1));
    expect(Math.min(...dates)).toBeGreaterThanOrEqual(Date.UTC(2024, 0, 1));
    const later = json(m2, { rows: 50, now: new Date(Date.UTC(2030, 5, 1)) }).events.map((r) => Date.parse(`${r.created_at as string}Z`));
    expect(Math.min(...later)).toBeGreaterThan(Date.UTC(2028, 0, 1));
  });
});

describe('generateSeed: referential integrity and keys', () => {
  const cycles = modelOf({ 'db/schema.sql': CYCLES_SQL });

  it('produces valid foreign keys, unique keys and NOT NULL values for real parser output', () => {
    for (const seed of [1, 2, 3]) {
      const data = json(cycles, { rows: 60, seed });
      expectReferentialIntegrity(cycles, data);
      expectUniqueKeys(cycles, data);
      expectNotNull(cycles, data);
    }
  });

  it('inserts in dependency order and breaks a nullable cycle with UPDATEs', () => {
    const seed = generateSeed(cycles, { rows: 10, dialect: 'postgresql' });
    const order = seed.tables.map((t) => t.name);
    for (const [parent, child] of [['warehouses', 'bins'], ['bins', 'stock_items'], ['departments', 'employees'], ['employees', 'employee_badges'], ['tags', 'book_tags']]) {
      expect(order.indexOf(parent), `${parent} before ${child}`).toBeLessThan(order.indexOf(child));
    }
    const insert = seed.text.slice(seed.text.indexOf('INSERT INTO departments'), seed.text.indexOf('-- employees'));
    expect(insert).not.toMatch(/, \d+\),?\n/); // manager_id is NULL at insert time…
    expect(seed.text).toMatch(/UPDATE departments SET manager_id = \d+ WHERE id = \d+;/); // …and set afterwards
    expect(seed.text.indexOf('UPDATE departments')).toBeGreaterThan(seed.text.indexOf('INSERT INTO employees'));
    // JSON carries the final values.
    const data = json(cycles, { rows: 10 });
    expect(data.departments.filter((d) => d.manager_id !== null).length).toBeGreaterThan(5);
  });

  it('reports a NOT NULL cycle and defers checks where the dialect can', () => {
    const text = (dialect: 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver') => generateSeed(cycles, { rows: 5, dialect });
    expect(text('sqlite').text).toContain('PRAGMA defer_foreign_keys = ON;');
    expect(text('postgresql').text).toContain('SET CONSTRAINTS ALL DEFERRED;');
    const mysql = text('mysql').text;
    expect(mysql.indexOf('SET FOREIGN_KEY_CHECKS = 0;')).toBeLessThan(mysql.indexOf('INSERT INTO'));
    expect(mysql.indexOf('SET FOREIGN_KEY_CHECKS = 1;')).toBeLessThan(mysql.indexOf('COMMIT;'));
    const sqlserver = text('sqlserver');
    expect(sqlserver.text).not.toMatch(/^(SET FOREIGN_KEY_CHECKS|PRAGMA defer|SET CONSTRAINTS)/m);
    expect(sqlserver.warnings.join('\n')).toMatch(/books\.author_id -> authors.*SQL Server cannot defer/);
  });

  it('numbers integer keys from 1 and copies composite keys from parent rows', () => {
    const data = json(cycles, { rows: 25 });
    expect(data.warehouses.map((w) => w.id)).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    const bins = new Set(data.bins.map((b) => `${b.warehouse_id}/${b.bin_no}`));
    expect(bins.size).toBe(25);
    for (const s of data.stock_items) expect(bins.has(`${s.warehouse_id}/${s.bin_no}`)).toBe(true);
  });

  it('gives join tables unique pairs, capped at the number of possible pairs', () => {
    const seed = generateSeed(cycles, { rows: { '*': 4, tags: 3, book_tags: 50 }, format: 'json' });
    const pairs = (JSON.parse(seed.text) as Rows).book_tags.map((r) => `${r.book_id}-${r.tag_id}`);
    expect(pairs).toHaveLength(12);
    expect(new Set(pairs).size).toBe(12);
    expect(seed.warnings.join('\n')).toMatch(/book_tags: generated 12 of 50 rows \(every combination of books × tags is used\)/);
  });

  it('keeps one-to-one keys distinct (shared primary key)', () => {
    const seed = generateSeed(cycles, { rows: { '*': 6, employee_badges: 9 }, format: 'json' });
    const badges = (JSON.parse(seed.text) as Rows).employee_badges.map((b) => b.employee_id);
    expect(badges).toHaveLength(6);
    expect(new Set(badges).size).toBe(6);
  });

  it('points self references at earlier rows only', () => {
    const tree = model([entity('nodes', [id(), column('parent_id', 'integer'), column('name', 'text', { nullable: false })])], [relation('nodes', ['parent_id'], 'nodes', ['id'], { optional: true })]);
    const rows = json(tree, { rows: 80 }).nodes;
    expect(rows[0].parent_id).toBeNull();
    expect(rows.filter((r) => r.parent_id !== null).length).toBeGreaterThan(30);
    for (const r of rows) if (r.parent_id !== null) expect(r.parent_id as number).toBeLessThan(r.id as number);
    // NOT NULL self reference: the first row points at itself, the others at earlier rows.
    const strict = model([entity('nodes', [id(), column('parent_id', 'integer', { nullable: false })])], [relation('nodes', ['parent_id'], 'nodes', ['id'])]);
    const s = json(strict, { rows: 10 }).nodes;
    expect(s[0].parent_id).toBe(1);
    for (const r of s.slice(1)) expect(r.parent_id as number).toBeLessThan(r.id as number);
  });

  it('draws references with a skewed distribution and leaves optional ones NULL sometimes', () => {
    const m2 = model(
      [entity('users', [id()]), entity('posts', [id(), column('author_id', 'integer', { nullable: false }), column('editor_id', 'integer')])],
      [relation('posts', ['author_id'], 'users', ['id']), relation('posts', ['editor_id'], 'users', ['id'], { optional: true })],
    );
    const posts = json(m2, { rows: { users: 100, posts: 1000 } }).posts;
    const counts = new Map<unknown, number>();
    for (const p of posts) counts.set(p.author_id, (counts.get(p.author_id) ?? 0) + 1);
    const top = Math.max(...counts.values());
    expect(top).toBeGreaterThan(30); // uniform would give ~10 per user
    const nulls = posts.filter((p) => p.editor_id === null).length;
    expect(nulls).toBeGreaterThan(80);
    expect(nulls).toBeLessThan(250);
    expect(posts.every((p) => p.author_id !== null)).toBe(true);
  });

  it('generates uuid, string and list keys', () => {
    const m2 = model(
      [
        entity('accounts', [id('id', 'uuid'), column('name', 'text', { nullable: false })]),
        entity('countries', [id('code', 'char(2)'), column('name', 'text', { nullable: false })]),
        entity('teams', [id('id', 'uuid'), column('account_id', 'uuid', { nullable: false }), column('country_code', 'char(2)'), column('member_ids', 'uuid[]')]),
      ],
      [relation('teams', ['account_id'], 'accounts', ['id']), relation('teams', ['country_code'], 'countries', ['code'], { optional: true }), relation('teams', ['member_ids'], 'accounts', ['id'], { optional: true })],
    );
    const data = json(m2, { rows: 40 });
    for (const a of data.accounts) expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(data.countries.map((c) => c.code)).size).toBe(40);
    for (const c of data.countries) expect(c.code).toMatch(/^[A-Z]{2}$/);
    expect(data.teams.some((t) => Array.isArray(t.member_ids) && (t.member_ids as unknown[]).length > 1)).toBe(true);
    expectReferentialIntegrity(m2, data);
  });
});

describe('generateSeed: values', () => {
  const rails = modelOf({
    'db/schema.rb': `ActiveRecord::Schema[7.1].define(version: 1) do
  create_table "users", force: :cascade do |t|
    t.string "email", null: false
    t.string "first_name", null: false
    t.string "last_name", null: false
    t.string "phone"
    t.string "encrypted_password", null: false
    t.string "api_token"
    t.inet "last_sign_in_ip"
    t.date "birth_date"
    t.boolean "is_active", null: false
    t.boolean "is_admin", null: false
    t.string "avatar_url"
    t.string "favorite_color", limit: 7
    t.datetime "deleted_at"
    t.timestamps
    t.index ["email"], unique: true
  end
  create_table "products", force: :cascade do |t|
    t.string "name", limit: 30, null: false
    t.string "title", null: false
    t.string "slug", null: false
    t.decimal "price", precision: 6, scale: 2, null: false
    t.integer "price_cents", null: false
    t.integer "quantity", null: false
    t.integer "rating"
    t.string "status", default: "active", null: false
    t.text "description"
    t.text "body"
    t.jsonb "settings", null: false
    t.index ["slug"], unique: true
  end
end
`,
  });
  const data = json(rails, { rows: 300, seed: 4 });

  it('derives contact data from reserved, fictional ranges', () => {
    for (const u of data.users) {
      expect(u.email).toMatch(/^[a-z0-9._]+@example\.(com|org|net)$/);
      if (u.phone !== null) expect(u.phone).toMatch(/^\+1-\d{3}-555-01\d\d$/);
      if (u.last_sign_in_ip !== null) expect(u.last_sign_in_ip).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d{1,3}$/);
      expect(u.encrypted_password).toBe('not-a-real-password-hash');
      if (u.api_token !== null) expect(u.api_token).toMatch(/^fake_token_[0-9a-f]+$/);
      if (u.avatar_url !== null) expect(u.avatar_url).toMatch(/^https:\/\/example\.com\/avatars\/\d+\.(png|jpg)$/);
      if (u.favorite_color !== null) expect(u.favorite_color).toMatch(/^#[0-9a-f]{6}$/);
    }
    // E-mails follow the row's own name.
    const u = data.users[0];
    const local = (u.email as string).split('@')[0];
    expect(local.startsWith((u.first_name as string).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/ø/g, 'o').slice(0, 2))).toBe(true);
    expectUniqueKeys(rails, data);
  });

  it('keeps timestamps plausible', () => {
    const now = Date.UTC(2026, 0, 1);
    for (const u of data.users) {
      const created = Date.parse(`${u.created_at as string}Z`);
      const updated = Date.parse(`${u.updated_at as string}Z`);
      expect(created).toBeLessThanOrEqual(updated);
      expect(updated).toBeLessThanOrEqual(now);
      expect(created).toBeGreaterThanOrEqual(now - 2 * 366 * 86_400_000);
      if (u.deleted_at !== null) expect(Date.parse(`${u.deleted_at as string}Z`)).toBeGreaterThanOrEqual(created);
      if (u.birth_date !== null) {
        const age = (now - Date.parse(`${u.birth_date as string}T00:00:00Z`)) / (365.25 * 86_400_000);
        expect(age).toBeGreaterThan(17);
        expect(age).toBeLessThan(80);
      }
    }
    const deleted = data.users.filter((u) => u.deleted_at !== null).length;
    expect(deleted).toBeLessThan(60); // mostly NULL
    const active = data.users.filter((u) => u.is_active).length;
    const admins = data.users.filter((u) => u.is_admin).length;
    expect(active).toBeGreaterThan(200);
    expect(admins).toBeLessThan(70);
  });

  it('respects numeric scale/precision, string limits and derives slugs from titles', () => {
    for (const p of data.products) {
      expect(String(p.price)).toMatch(/^\d{1,4}(\.\d{1,2})?$/);
      expect(Number.isInteger(p.price_cents)).toBe(true);
      expect(p.quantity as number).toBeGreaterThanOrEqual(1);
      expect(p.quantity as number).toBeLessThanOrEqual(10);
      if (p.rating !== null) expect([1, 2, 3, 4, 5]).toContain(p.rating);
      expect((p.name as string).length).toBeLessThanOrEqual(30);
      expect(['active', 'pending', 'inactive', 'archived']).toContain(p.status);
      expect(p.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(typeof p.settings).toBe('object');
    }
    const p = data.products[0];
    expect(p.slug).toBe((p.title as string).toLowerCase().replace(/ /g, '-'));
    expect(data.products.some((x) => typeof x.body === 'string' && (x.body as string).includes('\n\n'))).toBe(true);
    expect(data.products.every((x) => x.description === null || !(x.description as string).includes('\n'))).toBe(true);
  });

  it('respects varchar limits even for unique values', () => {
    const m2 = model([entity('codes', [id(), column('code', 'varchar(5)', { nullable: false, unique: true }), column('label', 'varchar(3)'), column('email', 'varchar(24)', { nullable: false, unique: true })])]);
    const rows = json(m2, { rows: 500 }).codes;
    expect(rows).toHaveLength(500);
    for (const r of rows) {
      expect((r.code as string).length).toBeLessThanOrEqual(5);
      if (r.label !== null) expect((r.label as string).length).toBeLessThanOrEqual(3);
      expect((r.email as string).length).toBeLessThanOrEqual(24);
    }
    expectUniqueKeys(m2, { codes: rows });
  });

  it('uses declared enum values, inline enum lists and the column default', () => {
    const m2 = model(
      [entity('tickets', [id(), column('mood', 'mood', { nullable: false, enumRef: 'mood' }), column('state', "enum('new','in progress','done')", { nullable: false })])],
      [],
      [{ id: 'mood', name: 'mood', values: ["it's fine", 'back\\slash', 'Zoë'], sources: ['sql'] }],
    );
    const rows = json(m2, { rows: 200 }).tickets;
    expect(new Set(rows.map((r) => r.mood))).toEqual(new Set(["it's fine", 'back\\slash', 'Zoë']));
    expect(new Set(rows.map((r) => r.state))).toEqual(new Set(['new', 'in progress', 'done']));
    const mysql = generateSeed(m2, { rows: 50, dialect: 'mysql' }).text;
    expect(mysql).toContain("'it''s fine'");
    expect(mysql).toContain("'back\\\\slash'");
    const pg = generateSeed(m2, { rows: 50, dialect: 'postgresql' }).text;
    expect(pg).toContain("'back\\slash'");
    expect(pg).toContain("'Zoë'");
  });

  it('skips computed columns and enforces NOT NULL', () => {
    const cycles = modelOf({ 'db/schema.sql': CYCLES_SQL });
    const seed = generateSeed(cycles, { rows: 5, dialect: 'postgresql' });
    expect(seed.text).not.toMatch(/INSERT INTO employees \([^)]*full_name/);
    expect(seed.warnings).toContain('employees: computed column full_name left to the database.');
    const data = json(cycles, { rows: 30 });
    expect('full_name' in data.employees[0]).toBe(false);
    expectNotNull(cycles, data);
  });
});

describe('generateSeed: selection and rows', () => {
  const cycles = modelOf({ 'db/schema.sql': CYCLES_SQL });

  it('seeds a subset plus the parents its NOT NULL keys need', () => {
    const seed = generateSeed(cycles, { entityIds: ['stock_items'], rows: 3, format: 'json' });
    expect(seed.tables.map((t) => t.name).sort()).toEqual(['authors', 'bins', 'books', 'stock_items', 'warehouses']);
    expect(seed.warnings.join('\n')).toMatch(/Also seeded required parent tables: .*bins \(needed by stock_items\.warehouse_id, bin_no\)/);
    expectReferentialIntegrity(cycles, JSON.parse(seed.text) as Rows);
  });

  it('takes per-table row counts by id or name with a * default', () => {
    const seed = generateSeed(cycles, { rows: { '*': 2, EMPLOYEES: 7, tags: 0 } });
    const rows = Object.fromEntries(seed.tables.map((t) => [t.name, t.rows]));
    expect(rows.employees).toBe(7);
    expect(rows.warehouses).toBe(2);
    expect(rows.tags).toBe(0);
    expect(rows.book_tags).toBe(0);
    expect(seed.warnings.join('\n')).toMatch(/book_tags: generated 0 of 2 rows/);
  });

  it('skips views, external tables and (in SQL) collections with a note; JSON includes collections', () => {
    const m2 = model(
      [
        entity('users', [id('_id', 'ObjectId'), column('name', 'String', { nullable: false })], { kind: 'collection', sources: ['mongoose'] }),
        entity('posts', [id('_id', 'ObjectId'), column('author', 'ObjectId', { nullable: false }), column('tags', '[String]')], { kind: 'collection', sources: ['mongoose'] }),
        entity('auth_users', [id()], { external: true }),
        entity('recent', [column('id', 'integer')], { kind: 'view' }),
      ],
      [relation('posts', ['author'], 'users', ['_id'], { kind: 'orm', sources: ['mongoose'] })],
    );
    const sql = generateSeed(m2, { rows: 3, dialect: 'postgresql' });
    expect(sql.tables).toEqual([]);
    expect(sql.warnings.join('\n')).toMatch(/Skipped 1 view \(recent\)/);
    expect(sql.warnings.join('\n')).toMatch(/1 external table not defined in this workspace \(auth_users\)/);
    expect(sql.warnings.join('\n')).toMatch(/2 document collections \(users, posts\): use the JSON format/);
    const data = json(m2, { rows: 5 });
    expect(data.users).toHaveLength(5);
    for (const u of data.users) expect(u._id).toMatch(/^[0-9a-f]{24}$/);
    expectReferentialIntegrity(m2, data);
  });
});

describe('generateSeed: SQL rendering', () => {
  const cycles = modelOf({ 'db/schema.sql': CYCLES_SQL });

  it('writes a header, a transaction and batched INSERTs', () => {
    const seed = generateSeed(cycles, { rows: 250, seed: 42, dialect: 'postgresql', batchSize: 100 });
    const text = seed.text;
    expect(text).toMatch(/^-- Seed data for fixture, generated by DBNext/);
    expect(text).toContain('For local development only');
    expect(text).toContain('Dialect: PostgreSQL | seed: 42 | reference date: 2026-01-01');
    expect(text).toMatch(/-- Rows: .*employees 250/s);
    expect(text).toContain('BEGIN;');
    expect(text.trimEnd().endsWith('COMMIT;')).toBe(true);
    expect(text.match(/INSERT INTO warehouses /g)).toHaveLength(3); // 100 + 100 + 50
    expect(text).toContain('"order"');
  });

  it('handles identity columns per dialect', () => {
    const pg = generateSeed(cycles, { rows: 3, dialect: 'postgresql' }).text;
    expect(pg).toMatch(/INSERT INTO employees \([^)]*\) OVERRIDING SYSTEM VALUE VALUES/);
    expect(pg).toContain("SELECT setval(pg_get_serial_sequence('employees', 'id'), (SELECT MAX(id) FROM employees));");
    expect(pg).not.toMatch(/INSERT INTO warehouses \([^)]*\) OVERRIDING/);

    const sqlserver = generateSeed(cycles, { rows: 3, dialect: 'sqlserver', batchSize: 5000 }).text;
    const on = sqlserver.indexOf('SET IDENTITY_INSERT employees ON;');
    expect(on).toBeGreaterThan(0);
    expect(sqlserver.indexOf('INSERT INTO employees')).toBeGreaterThan(on);
    expect(sqlserver.indexOf('SET IDENTITY_INSERT employees OFF;')).toBeGreaterThan(sqlserver.indexOf('INSERT INTO employees'));
    expect(sqlserver).not.toContain('SET IDENTITY_INSERT warehouses');
    expect(sqlserver).toContain('BEGIN TRANSACTION;');
    expect(sqlserver).toContain('[order]');

    const mysql = generateSeed(cycles, { rows: 3, dialect: 'mysql' }).text;
    expect(mysql.indexOf('ALTER TABLE employees AUTO_INCREMENT = 4;')).toBeGreaterThan(mysql.indexOf('COMMIT;'));
    expect(mysql).toContain('START TRANSACTION;');
    expect(mysql).toContain('`order`');
  });

  it('caps SQL Server batches at 1000 rows per VALUES list', () => {
    const m2 = model([entity('things', [id(), column('name', 'text')])]);
    const text = generateSeed(m2, { rows: 2500, dialect: 'sqlserver', batchSize: 5000 }).text;
    expect(text.match(/INSERT INTO things /g)).toHaveLength(3);
  });

  it('renders literals per dialect', () => {
    const m2 = model([
      entity('samples', [
        id(),
        column('flag', 'boolean', { nullable: false }),
        column('day', 'date', { nullable: false }),
        column('at', 'timestamptz', { nullable: false }),
        column('doc', 'jsonb', { nullable: false }),
        column('blob', 'bytea', { nullable: false }),
        column('ref', 'uuid', { nullable: false }),
        column('labels', 'text[]', { nullable: false }),
      ]),
    ]);
    const row = (dialect: 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver') => {
      const text = generateSeed(m2, { rows: 1, dialect }).text;
      return text.slice(text.indexOf('  (1, ')).split('\n')[0];
    };
    expect(row('postgresql')).toMatch(/^ {2}\(1, (TRUE|FALSE), '\d{4}-\d\d-\d\d', '\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\+00', '[{[].*', '\\x[0-9a-f]+', '[0-9a-f-]{36}', '\{.*\}'\);$/);
    expect(row('mysql')).toMatch(/^ {2}\(1, (TRUE|FALSE), '\d{4}-\d\d-\d\d', '\d{4}-\d\d-\d\d \d\d:\d\d:\d\d', '.*', X'[0-9a-f]+', '[0-9a-f-]{36}', '\[.*\]'\);$/);
    expect(row('sqlite')).toMatch(/^ {2}\(1, [01], '\d{4}-\d\d-\d\d', '\d{4}-\d\d-\d\d \d\d:\d\d:\d\d', '.*', X'[0-9a-f]+', '[0-9a-f-]{36}', '\[.*\]'\);$/);
    expect(row('sqlserver')).toMatch(/^ {2}\(1, [01], '\d{4}-\d\d-\d\d', '\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00', N'.*', 0x[0-9a-f]+, N'[0-9a-f-]{36}', N'\[.*\]'\);$/);
  });
});

describe('sqlString / quoteIdent', () => {
  it('escapes quotes, backslashes and newlines per dialect', () => {
    expect(sqlString("O'Brien", 'postgresql')).toBe("'O''Brien'");
    expect(sqlString('C:\\path', 'postgresql')).toBe("'C:\\path'");
    expect(sqlString("a\\b\n'c'", 'postgresql')).toBe("E'a\\\\b\\n''c'''");
    expect(sqlString("O'Brien", 'mysql')).toBe("'O''Brien'");
    expect(sqlString('C:\\path', 'mysql')).toBe("'C:\\\\path'");
    expect(sqlString('a\nb\tc', 'mysql')).toBe("'a\\nb\\tc'");
    expect(sqlString('a\n\nb', 'sqlite')).toBe("'a' || char(10) || char(10) || 'b'");
    expect(sqlString('\nx', 'sqlite')).toBe("'' || char(10) || 'x'");
    expect(sqlString("it's\r\n", 'sqlserver')).toBe("N'it''s' + NCHAR(13) + NCHAR(10)");
    expect(sqlString('Zoë Müller', 'sqlserver')).toBe("N'Zoë Müller'");
    expect(sqlString('bell\u0007', 'postgresql')).toBe("'bell'");
  });

  it('quotes identifiers only when needed', () => {
    expect(quoteIdent('users', 'postgresql')).toBe('users');
    expect(quoteIdent('User', 'postgresql')).toBe('"User"');
    expect(quoteIdent('Users', 'postgresql')).toBe('"Users"');
    expect(quoteIdent('order', 'postgresql')).toBe('"order"');
    expect(quoteIdent('order', 'mysql')).toBe('`order`');
    expect(quoteIdent('order', 'sqlserver')).toBe('[order]');
    expect(quoteIdent('my table', 'sqlite')).toBe('"my table"');
    expect(quoteIdent('we"ird', 'postgresql')).toBe('"we""ird"');
    expect(quoteIdent('a]b', 'sqlserver')).toBe('[a]]b]');
    expect(quoteIdent('User', 'mysql')).toBe('User');
    expect(quoteIdent('Category', 'mysql')).toBe('Category');
  });
});

describe('generateSeed: robustness', () => {
  /** Small deterministic generator of odd models: unknown types, dangling references, cycles, views. */
  function randomModel(next: () => number): SchemaModel {
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)];
    const types = ['integer', 'bigint', 'varchar(3)', 'text', 'char(2)', 'uuid', 'boolean', 'date', 'timestamptz', 'numeric(3,3)', 'jsonb', 'bytea', 'text[]', "enum('a','b')", 'geometry', '', 'Int', 'tinyint(1)', 'interval', 'ObjectId'];
    const names = ['id', 'email', 'name', 'slug', 'status', 'created_at', 'updated_at', 'price', 'user_id', 'parent_id', 'code', 'phone', 'is_active', 'order', 'tags', 'position'];
    const entities: Entity[] = [];
    const n = 1 + Math.floor(next() * 6);
    for (let i = 0; i < n; i++) {
      const cols: Column[] = next() < 0.85 ? [id('id', pick(['integer', 'uuid', 'varchar(10)', 'char(2)']))] : [];
      for (const name of names) if (next() < 0.3 && name !== 'id') cols.push(column(name, pick(types), { nullable: next() < 0.5, unique: next() < 0.2, generated: next() < 0.1 }));
      const kind = next() < 0.1 ? 'view' : next() < 0.1 ? 'collection' : 'table';
      entities.push(entity(`t${i}`, cols, { kind, external: next() < 0.05 }));
    }
    const relations: Relation[] = [];
    for (let k = 0; k < n * 2; k++) {
      const from = pick(entities);
      const to = pick(entities);
      if (!from.columns.length || !to.columns.length) continue;
      const fc = pick(from.columns);
      relations.push(relation(from.id, [next() < 0.05 ? 'missing' : fc.name], to.id, next() < 0.1 ? [] : [to.columns[0].name], { cardinality: pick(['many-to-one', 'one-to-one', 'many-to-many'] as const), kind: pick(['foreign-key', 'orm', 'inferred'] as const), optional: fc.nullable }));
    }
    return model(entities, relations);
  }

  it('never throws and keeps keys unique and NOT NULL columns filled on odd models', () => {
    let s = 2024;
    const next = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 300; i++) {
      const m = randomModel(next);
      for (const dialect of ['postgresql', 'mysql', 'sqlite', 'sqlserver'] as const) expect(() => generateSeed(m, { rows: 12, dialect, seed: i })).not.toThrow();
      const result = generateSeed(m, { rows: 12, format: 'json', seed: i });
      const data = JSON.parse(result.text) as Rows;
      // Unsatisfiable models (e.g. a NOT NULL cycle through a shared primary key) are reported instead.
      if (!result.warnings.some((w) => /repeat\.$/.test(w))) expectUniqueKeys(m, data);
      if (!result.warnings.some((w) => w.includes('stay empty'))) expectNotNull(m, data);
    }
  });
});

describe('generateSeed: identifiers', () => {
  const insertLine = (text: string) => text.split('\n').find((l) => l.startsWith('INSERT INTO'))!;

  it('quotes every keyword the DDL generator quotes', () => {
    const m = fromSql('CREATE TABLE prices (id int PRIMARY KEY, `open` int, `close` int, `rank` int, `lead` int, `condition` int, `long` int, `release` int, `function` int);');
    expect(insertLine(generateSeed(m, { rows: 1, dialect: 'mysql' }).text)).toBe(
      'INSERT INTO prices (id, open, close, `rank`, `lead`, `condition`, `long`, `release`, `function`) VALUES',
    );
    expect(insertLine(generateSeed(m, { rows: 1, dialect: 'sqlserver' }).text)).toBe('INSERT INTO prices (id, [open], [close], rank, lead, condition, long, release, [function]) VALUES');
  });

  it('quotes PostgreSQL mixed-case names as the DDL creates them', () => {
    const m = fromSql('CREATE TABLE "Users" ("Id" serial PRIMARY KEY, "Email" text NOT NULL UNIQUE, "createdAt" timestamp);');
    const text = generateSeed(m, { rows: 1, dialect: 'postgresql' }).text;
    expect(insertLine(text)).toBe('INSERT INTO "Users" ("Id", "Email", "createdAt") OVERRIDING SYSTEM VALUE VALUES');
    expect(text).toContain(`SELECT setval(pg_get_serial_sequence('"Users"', 'Id'), (SELECT MAX("Id") FROM "Users"));`);
  });
});

describe('generateSeed: values fit their columns', () => {
  const json = (sql: string, options: SeedOptions = {}) => {
    const result = generateSeed(fromSql(sql), { format: 'json', ...options });
    return { data: JSON.parse(result.text) as Rows, warnings: result.warnings };
  };
  const column = (rows: Record<string, unknown>[], name: string) => rows.map((r) => r[name]);

  it('keeps unique integers inside the range of their type', () => {
    const { data } = json('CREATE TABLE t (id int PRIMARY KEY, s smallint NOT NULL UNIQUE, i int NOT NULL UNIQUE, u int unsigned UNIQUE);', { rows: 1000 });
    expect(data.t).toHaveLength(1000);
    for (const [name, lo, hi] of [['s', -32768, 32767], ['i', -2147483648, 2147483647], ['u', 0, 2147483647]] as const) {
      const values = column(data.t, name).filter((v) => v !== null) as number[];
      expect(new Set(values).size, name).toBe(values.length);
      for (const v of values) {
        expect(Number.isInteger(v), name).toBe(true);
        expect(v, name).toBeGreaterThanOrEqual(lo);
        expect(v, name).toBeLessThanOrEqual(hi);
      }
    }
  });

  it('caps a table whose unique column has fewer values than rows asked for, with a note', () => {
    const { data, warnings } = json('CREATE TABLE t (id int PRIMARY KEY, code tinyint NOT NULL UNIQUE, flag boolean NOT NULL UNIQUE);', { rows: 50, dialect: 'mysql' });
    expect(data.t).toHaveLength(2);
    expect(warnings).toContain('t: 2 rows instead of 50: flag (boolean, unique) has only 2 possible values.');
    const tiny = json('CREATE TABLE t (id int PRIMARY KEY, code tinyint NOT NULL UNIQUE);', { rows: 500, dialect: 'mysql' });
    expect(tiny.data.t).toHaveLength(128);
    expect(tiny.warnings).toContain('t: 128 rows instead of 500: code (tinyint, unique) has only 128 possible values.');
    expect(new Set(column(tiny.data.t, 'code')).size).toBe(128);
    for (const v of column(tiny.data.t, 'code') as number[]) expect(v >= 0 && v <= 127).toBe(true);
  });

  it('keeps unique dates, times and decimals valid', () => {
    const { data } = json('CREATE TABLE t (id int PRIMARY KEY, d date NOT NULL UNIQUE, tm time UNIQUE, price decimal(3,2) NOT NULL UNIQUE);', { rows: 1000 });
    expect(data.t).toHaveLength(1000);
    const days = column(data.t, 'd') as string[];
    expect(new Set(days).size).toBe(1000);
    for (const d of days) {
      expect(d).toMatch(/^\d{4}-\d\d-\d\d$/);
      expect(Number.isNaN(Date.parse(d))).toBe(false);
      expect(d >= '1900-01-01' && d <= '2099-12-31').toBe(true);
    }
    for (const t of column(data.t, 'tm').filter((v) => v !== null) as string[]) expect(t).toMatch(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/);
    const prices = column(data.t, 'price') as string[];
    expect(new Set(prices).size).toBe(1000);
    for (const p of prices) expect(Math.abs(Number(p))).toBeLessThanOrEqual(9.99);
  });

  it('never cuts an e-mail, URL or host name into a real domain', () => {
    const reserved = /(?:^|\.)(?:example\.(?:com|org|net)|test|example|invalid)$/;
    for (let width = 1; width <= 40; width++) {
      for (const nullable of [true, false]) {
        const n = nullable ? '' : ' NOT NULL';
        const { data } = json(`CREATE TABLE contacts (id int PRIMARY KEY, email varchar(${width})${n} UNIQUE, website varchar(${width})${n}, hostname varchar(${width})${n} UNIQUE);`, { rows: 30 });
        for (const row of data.contacts) {
          for (const name of ['email', 'website', 'hostname'] as const) {
            const v = row[name];
            if (v === null) continue;
            expect(typeof v === 'string' && v.length <= width, `${name} ${String(v)} in varchar(${width})`).toBe(true);
            const s = v as string;
            const host = name === 'email' ? (s.includes('@') ? s.slice(s.lastIndexOf('@') + 1) : undefined) : name === 'website' ? /^[a-z]+:\/\/([^/]*)/.exec(s)?.[1] : s.includes('.') ? s : undefined;
            if (host !== undefined) expect(host, `${name} ${s} in varchar(${width})`).toMatch(reserved);
          }
        }
      }
    }
  });

  it('recognises network columns before e-mail and address ones', () => {
    const { data } = json(
      'CREATE TABLE visits (id int PRIMARY KEY, ip_address inet, ipv6 text, mac_address macaddr, device_mac text, email_address text, address_line text, ip_country char(2), website_address text);',
      { rows: 20 },
    );
    for (const name of ['ip_address', 'mac_address', 'email_address', 'address_line', 'ip_country']) expect(data.visits.some((r) => r[name] !== null), name).toBe(true);
    for (const row of data.visits) {
      if (row.ip_address !== null) expect(row.ip_address).toMatch(/^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
      if (row.ipv6 !== null) expect(row.ipv6).toMatch(/^2001:db8::[0-9a-f]+$/);
      if (row.mac_address !== null) expect(row.mac_address).toMatch(/^00:00:5e:00:53:[0-9a-f]{2}$/);
      if (row.device_mac !== null) expect(row.device_mac).toMatch(/^00:00:5e:00:53:[0-9a-f]{2}$/);
      if (row.email_address !== null) expect(row.email_address).toMatch(/@example\.(com|org|net)$/);
      if (row.address_line !== null) expect(row.address_line).toMatch(/^\d+ \w+/);
      if (row.ip_country !== null) expect(row.ip_country).toMatch(/^[A-Z]{2}$/);
      if (row.website_address !== null) expect(row.website_address).toMatch(/^https:\/\/example\.com\//);
    }
  });
});

describe('generateSeed: size', () => {
  const models = [modelOf({ 'db/schema.rb': RAILS }), modelOf({ 'prisma/schema.prisma': PRISMA }), modelOf({ 'db/schema.sql': CYCLES_SQL })];

  it('streams the same text it returns', () => {
    for (const m of models) {
      for (const format of ['sql', 'json'] as const) {
        const lines: string[] = [];
        const options = { rows: 25, format, seed: 7 };
        const streamed = writeSeed(m, options, (line) => lines.push(line));
        const whole = generateSeed(m, options);
        expect(`${lines.join('\n')}\n`).toBe(whole.text);
        expect(streamed.tables).toEqual(whole.tables);
        if (format === 'json') expect(whole.text).toBe(`${JSON.stringify(JSON.parse(whole.text), null, 2)}\n`);
      }
    }
  });

  it('estimates the size before generating, and caps what the editor generates', () => {
    for (const m of models) {
      const estimate = estimateSeed(m, { rows: 200 });
      const result = generateSeed(m, { rows: 200 });
      expect(estimate.tables).toBe(result.tables.length);
      expect(estimate.rows).toBeGreaterThanOrEqual(result.tables.reduce((n, t) => n + t.rows, 0));
      // within a small factor of the real size, erring on the large side
      expect(estimate.bytes).toBeGreaterThan(result.text.length * 0.7);
      expect(estimate.bytes).toBeLessThan(result.text.length * 4);

      const max = maxSeedRowsPerTable(m);
      expect(max).toBeGreaterThan(0);
      const at = estimateSeed(m, { rows: max });
      expect(at.rows).toBeLessThanOrEqual(INTERACTIVE_SEED_LIMITS.rows);
      expect(at.bytes).toBeLessThanOrEqual(INTERACTIVE_SEED_LIMITS.bytes);
      expect(estimateSeed(m, { rows: max + 1 }).rows > INTERACTIVE_SEED_LIMITS.rows || estimateSeed(m, { rows: max + 1 }).bytes > INTERACTIVE_SEED_LIMITS.bytes).toBe(true);
    }
  });
});
