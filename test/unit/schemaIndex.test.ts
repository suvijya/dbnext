import { describe, expect, it } from 'vitest';
import type { SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { resolveIdentifier, SchemaIndex, statementTables } from '../../src/core/schemaIndex';
import { sqlCompletions } from '../../src/core/sqlCompletion';
import { identifierAt, statementAt, tableRefs } from '../../src/core/sqlContext';
import { registry } from '../../src/parsers';

/** Builds a model the way the scanner does, from in-memory files. */
function modelOf(files: Record<string, string>): SchemaModel {
  const results = Object.entries(files).flatMap(([path, text]) => parseFile({ path, text }, registry).results);
  return buildModel({
    workspaceName: 'test',
    results,
    stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
    now: new Date(0),
  });
}

const SCHEMA = `CREATE TABLE orgs (
  id serial PRIMARY KEY,
  name text NOT NULL
);

CREATE TABLE users (
  id serial PRIMARY KEY,
  email varchar(255) NOT NULL UNIQUE,
  org_id int REFERENCES orgs (id),
  status text
);

CREATE TABLE orders (
  id serial PRIMARY KEY,
  user_id int NOT NULL REFERENCES users (id),
  total numeric(10, 2),
  status text
);

CREATE SCHEMA auth;
CREATE TABLE auth.sessions (
  id uuid PRIMARY KEY,
  user_id int REFERENCES users (id)
);
`;

const MIGRATION = `ALTER TABLE users ADD COLUMN nickname text;
`;

const model = modelOf({ 'db/schema.sql': SCHEMA, 'db/migrations/002_nick.sql': MIGRATION });
const index = new SchemaIndex(model);

function cursor(s: string) {
  const offset = s.indexOf('|');
  return { text: s.slice(0, offset) + s.slice(offset + 1), offset };
}

/** `table` or `table.column` the identifier under `|` resolves to. */
function resolve(s: string, strict = false): string | undefined {
  const { text, offset } = cursor(s);
  const st = statementAt(text, offset);
  const ident = identifierAt(st.tokens, offset);
  if (!ident) return undefined;
  const r = resolveIdentifier(index, st.tokens, tableRefs(st.tokens), ident, strict);
  return r ? (r.column ? `${r.entity.id}.${r.column.name}` : r.entity.id) : undefined;
}

describe('SchemaIndex', () => {
  it('finds tables case-insensitively, by qualified name and through default schemas', () => {
    expect(index.findTable(['USERS'])?.id).toBe('users');
    expect(index.findTable(['auth', 'sessions'])?.id).toBe('auth.sessions');
    expect(index.findTable(['sessions'])?.id).toBe('auth.sessions');
    expect(index.findTable(['public', 'users'])?.id).toBe('users');
    expect(index.findTable(['auth', 'users'])).toBeUndefined(); // known schema without that table
    expect(index.findTable(['mydb', 'users'])?.id).toBe('users'); // unknown qualifier (MySQL database)
    expect(index.findTable([])).toBeUndefined();
  });

  it('prefers the exact spelling, then the default schema, among same-named tables', () => {
    const m = modelOf({ 'a.sql': 'CREATE TABLE audit.users (id int);\nCREATE TABLE users (id int);\n' });
    expect(new SchemaIndex(m).findTable(['users'])?.id).toBe('users');
  });

  it('lists the definition sites of a file, one per table, in line order', () => {
    const sites = index.sitesInFile('db/schema.sql').map((s) => [s.entity.id, s.line]);
    expect(sites).toEqual([
      ['orgs', 0],
      ['users', 5],
      ['orders', 12],
      ['auth.sessions', 20],
    ]);
    expect(index.sitesInFile('db/migrations/002_nick.sql').map((s) => [s.entity.id, s.line])).toEqual([['users', 0]]);
    expect(index.sitesInFile('nope.sql')).toEqual([]);
  });

  it('knows schemas and their tables', () => {
    expect(index.isSchema('AUTH')).toBe(true);
    expect(index.isSchema('public')).toBe(true);
    expect(index.isSchema('billing')).toBe(false);
    expect(index.tablesInSchema('auth').map((e) => e.id)).toEqual(['auth.sessions']);
    expect(index.tablesInSchema('public').map((e) => e.id)).toEqual(['orders', 'orgs', 'users']);
  });

  it('collects the distinct tables of a statement', () => {
    const st = statementAt('SELECT * FROM users u JOIN orders o ON true JOIN users x ON true JOIN nope ON true', 0);
    expect(statementTables(index, tableRefs(st.tokens)).map((t) => `${t.entity.id}:${t.ref.alias}`)).toEqual(['users:u', 'orders:o']);
  });
});

describe('resolveIdentifier (SQL files)', () => {
  it('resolves tables in FROM / JOIN and their aliases', () => {
    expect(resolve('SELECT * FROM us|ers u')).toBe('users');
    expect(resolve('SELECT * FROM users u JOIN orders |o ON true')).toBe('orders');
    expect(resolve('SELECT * FROM auth.sess|ions')).toBe('auth.sessions');
    expect(resolve('SELECT * FROM "USERS"|')).toBe('users');
  });

  it('resolves alias.column and table.column', () => {
    expect(resolve('SELECT u.em|ail FROM users u')).toBe('users.email');
    expect(resolve('SELECT o.total, u.id FROM users AS u JOIN orders o ON o.user_id| = u.id')).toBe('orders.user_id');
    expect(resolve('SELECT users.st|atus FROM users')).toBe('users.status');
    expect(resolve('SELECT auth.sessions.user_id| FROM auth.sessions')).toBe('auth.sessions.user_id');
    expect(resolve('SELECT |u.email FROM users u')).toBe('users');
  });

  it('resolves bare columns against the statement tables, the enclosing reference first', () => {
    expect(resolve('SELECT tot|al FROM orders')).toBe('orders.total');
    expect(resolve('SELECT stat|us FROM orders o JOIN users u ON true')).toBe('orders.status');
    expect(resolve('CREATE TABLE x (user_id int REFERENCES users (i|d))')).toBe('users.id');
    expect(resolve('INSERT INTO users (em|ail) VALUES (1)')).toBe('users.email');
  });

  it('resolves table names outside FROM in SQL files', () => {
    expect(resolve('-- x\nCOMMENT ON COLUMN us|ers.email IS ...')).toBe('users');
    expect(resolve('SELECT auth.sess|ions.id')).toBe('auth.sessions');
  });

  it('returns nothing for unknown names and unknown columns', () => {
    expect(resolve('SELECT * FROM nothing|')).toBeUndefined();
    expect(resolve('SELECT u.nope| FROM users u')).toBeUndefined();
    expect(resolve('SELECT 1 |')).toBeUndefined();
  });
});

describe('resolveIdentifier (strict, SQL in string literals)', () => {
  it('resolves names introduced by FROM / JOIN / INTO / UPDATE and their aliases', () => {
    expect(resolve('SELECT * FROM us|ers WHERE id = $1', true)).toBe('users');
    expect(resolve('UPDATE orders| SET total = 0', true)).toBe('orders');
    expect(resolve('SELECT u.em|ail FROM users u', true)).toBe('users.email');
    expect(resolve('SELECT users.em|ail FROM users', true)).toBe('users.email');
  });

  it('ignores names the statement does not introduce', () => {
    expect(resolve('users|', true)).toBeUndefined();
    expect(resolve('Hello users|, welcome', true)).toBeUndefined();
    expect(resolve('SELECT ema|il FROM users', true)).toBeUndefined();
    expect(resolve('user.em|ail', true)).toBeUndefined();
    expect(resolve('SELECT orders.total| FROM users', true)).toBeUndefined();
  });
});

describe('sqlCompletions', () => {
  const labels = (s: string) => {
    const { text, offset } = cursor(s);
    return sqlCompletions(index, text, offset)?.map((c) => (c.description ? `${c.label} (${c.description})` : c.label));
  };
  const inserts = (s: string) => {
    const { text, offset } = cursor(s);
    return sqlCompletions(index, text, offset)?.map((c) => c.insertText);
  };

  it('completes table names after FROM with their qualified names', () => {
    expect(labels('SELECT * FROM |')).toEqual(['orders', 'orgs', 'users', 'auth.sessions']);
    expect(inserts('SELECT * FROM |')).toContain('auth.sessions');
  });

  it('completes columns after alias. and table.', () => {
    expect(labels('SELECT u.| FROM users u')).toEqual(['id', 'email', 'org_id', 'status']);
    expect(labels('SELECT orders.| FROM orders')).toEqual(['id', 'user_id', 'total', 'status']);
  });

  it('completes the tables of a schema after schema.', () => {
    expect(labels('SELECT * FROM auth.|')).toEqual(['sessions']);
    expect(inserts('SELECT * FROM auth.|')).toEqual(['sessions']);
  });

  it('completes bare columns of every statement table, qualifying shared names', () => {
    expect(labels('SELECT | FROM orgs')).toEqual(['id', 'name']);
    const both = cursor('SELECT | FROM users u JOIN orders o ON o.user_id = u.id');
    const list = sqlCompletions(index, both.text, both.offset)!;
    expect(list.find((c) => c.label === 'email')).toMatchObject({ insertText: 'email', description: 'users' });
    expect(list.find((c) => c.label === 'total')).toMatchObject({ insertText: 'total', description: 'orders' });
    expect(list.filter((c) => c.label === 'status').map((c) => c.insertText)).toEqual(['u.status', 'o.status']);
    // Columns keep their table order and table position.
    expect(list.map((c) => c.sortText)).toEqual([...list.map((c) => c.sortText)].sort());
  });

  it('completes the columns of INSERT INTO t (…)', () => {
    expect(labels('INSERT INTO orgs (|')).toEqual(['id', 'name']);
  });

  it('offers nothing when the statement has no known table or the context does not fit', () => {
    expect(labels('SELECT | FROM unknown_table')).toBeUndefined();
    expect(labels('SELECT * FROM users |')).toBeUndefined();
    expect(labels('SELECT x.| FROM users u')).toBeUndefined();
  });

  it('describes candidates with kind, size and technology', () => {
    const { text, offset } = cursor('SELECT * FROM |');
    const users = sqlCompletions(index, text, offset)!.find((c) => c.label === 'users')!;
    expect(users.detail).toBe('table · 4 columns · SQL');
    const cols = cursor('SELECT u.| FROM users u');
    const email = sqlCompletions(index, cols.text, cols.offset)!.find((c) => c.label === 'email')!;
    expect(email.detail).toBe('varchar(255) UK');
  });
});
