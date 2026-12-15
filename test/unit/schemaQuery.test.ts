import { describe, expect, it } from 'vitest';
import { impactOf } from '../../src/core/joinPath';
import type { Entity } from '../../src/core/model';
import {
  DEFAULT_MAX_JOINS,
  cleanTableName,
  codegenTargetOf,
  columnBrief,
  dialectOf,
  findEntity,
  generateCodeFor,
  generateDdlFor,
  generateSeedFor,
  generatedText,
  impactText,
  joinClause,
  joinPlanText,
  lintFindings,
  lintText,
  listTables,
  lookupEntity,
  matchScore,
  nameKey,
  overviewOf,
  parseDialect,
  planJoins,
  relationsAround,
  searchSchema,
  suggestEntities,
  tableDetails,
} from '../../src/core/schemaQuery';
import { withTableNote, emptyNotes } from '../../src/core/notes';
import { modelOf, shopModel } from './aiFixtures';
import { modelFrom, shopModel as mcpShopModel } from './mcp-fixture';

/** customers, orders, order_items, products, tags, product_tags (join table), audit_log. */
const shop = shopModel();

const PRISMA = `
model User {
  id    Int    @id @default(autoincrement())
  email String @unique
  posts Post[]
  @@map("app_users")
}
model Post {
  id       Int    @id
  title    String
  author   User   @relation(fields: [authorId], references: [id])
  authorId Int
  tags     Tag[]
}
model Tag {
  id    Int    @id
  name  String
  posts Post[]
}
`;
const blog = modelOf({ 'prisma/schema.prisma': PRISMA });

describe('name matching', () => {
  it('normalizes case, separators and plurals', () => {
    expect(nameKey('OrderItems')).toBe('orderitem');
    expect(nameKey('order_items')).toBe(nameKey('orderItem'));
    expect(matchScore('users', 'users')).toBe(100);
    expect(matchScore('User', 'users')).toBe(95);
    expect(matchScore('order', 'order_items')).toBeGreaterThan(matchScore('order', 'reorder_log'));
    expect(matchScore('prodcts', 'products')).toBeGreaterThan(40);
    expect(matchScore('authorId', 'id')).toBeLessThan(30);
    expect(matchScore('xyz', 'users')).toBe(0);
  });

  it('cleans quotes, brackets and "table" words', () => {
    expect(cleanTableName('the "Users" table')).toBe('Users');
    expect(cleanTableName('[dbo].[orders]')).toBe('dbo.orders');
    expect(cleanTableName('  ')).toBe('');
  });
});

describe('lookupEntity / findEntity', () => {
  it('resolves tables by id, qualified name, model name and variants', () => {
    const m = mcpShopModel();
    expect(lookupEntity(m, 'orders').entity?.id).toBe('orders');
    expect(lookupEntity(m, 'Order').entity?.id).toBe('orders');
    expect(lookupEntity(m, 'OrderItem').entity?.id).toBe('order_items');
    expect(lookupEntity(m, 'audit.events').entity?.id).toBe('audit.events');
    expect(lookupEntity(m, '"events"').entity?.id).toBe('audit.events');
    expect(lookupEntity(m, 'public.users').entity?.id).toBe('users');
    expect(lookupEntity(m, 'nope')).toEqual({ candidates: [] });
  });

  it('finds by id, name, qualified name and ORM model name, case-insensitively', () => {
    expect(findEntity(shop, 'orders')?.id).toBe('orders');
    expect(findEntity(shop, 'ORDERS')?.id).toBe('orders');
    expect(findEntity(blog, 'User')?.id).toBe('app_users');
    expect(findEntity(blog, 'app_users')?.id).toBe('app_users');
    const billing = modelOf({ 'schema.sql': 'CREATE TABLE billing.invoices (id int PRIMARY KEY);' });
    expect(findEntity(billing, 'billing.invoices')?.id).toBe('billing.invoices');
    expect(findEntity(billing, 'invoices')?.id).toBe('billing.invoices');
  });

  it('accepts singular, plural and case variants', () => {
    expect(findEntity(shop, 'Order')?.id).toBe('orders');
    expect(findEntity(shop, 'OrderItem')?.id).toBe('order_items');
    expect(findEntity(shop, 'orderItems')?.id).toBe('order_items');
    expect(findEntity(shop, 'order item')?.id).toBe('order_items');
    expect(findEntity(blog, 'users')?.id).toBe('app_users');
    expect(findEntity(blog, 'posts')?.id).toBe('post');
  });

  it('ignores quotes and "table" words', () => {
    expect(findEntity(shop, 'the customers table')?.id).toBe('customers');
    expect(findEntity(shop, '`customers`')?.id).toBe('customers');
    expect(findEntity(shop, '"Customers"')?.id).toBe('customers');
  });

  it('returns nothing for unknown or empty names', () => {
    expect(findEntity(shop, 'invoices')).toBeUndefined();
    expect(findEntity(shop, '   ')).toBeUndefined();
  });

  it('prefers a defined table over an external placeholder and the default schema, else reports the ambiguity', () => {
    const e = (id: string, extra: Partial<Entity> = {}): Entity => ({
      id, name: 'users', kind: 'table', modelNames: [], columns: [], indexes: [], sources: ['sql'], files: [], ...extra,
    });
    const m = { entities: [e('auth.users', { schema: 'auth', external: true }), e('crm.users', { schema: 'crm' }), e('users')] };
    expect(findEntity(m, 'users')?.id).toBe('users');
    expect(findEntity({ entities: m.entities.slice(0, 2) }, 'users')?.id).toBe('crm.users');
    const two = { entities: [e('crm.users', { schema: 'crm' }), e('hr.users', { schema: 'hr' })] };
    expect(lookupEntity(two, 'users')).toEqual({ candidates: two.entities });
    expect(findEntity(two, 'users')?.id).toBe('crm.users');
  });
});

describe('searchSchema', () => {
  it('ranks exact table names, then columns, prefixes and substrings', () => {
    const hits = searchSchema(shop, 'orders');
    expect(hits[0]).toMatchObject({ kind: 'table', name: 'orders' });
    expect(hits[0].ref).toEqual({ file: 'db/schema.sql', line: 9 });
    const email = searchSchema(shop, 'email');
    expect(email[0]).toMatchObject({ kind: 'column', name: 'email', table: 'customers' });
    expect(columnBrief(shop, email[0].column!)).toBe('varchar(255) NOT NULL UNIQUE');
    const customer = searchSchema(shop, 'customer');
    expect(customer.slice(0, 2).map((h) => (h.column ? `${h.table}.${h.name}` : h.name))).toEqual(['customers', 'orders.customer_id']);
    expect(columnBrief(shop, customer[1].column!)).toBe('integer NOT NULL FK -> customers.id');
  });

  it('matches multi-word queries, typos, enums, comments and notes', () => {
    expect(searchSchema(shop, 'order items')[0].name).toBe('order_items');
    expect(searchSchema(shop, 'prodcts')[0].name).toBe('products');
    expect(searchSchema(shop, 'OrderStatus')[0]).toMatchObject({ kind: 'enum', name: 'order_status' });
    expect(searchSchema(shop, 'shipped')[0]).toMatchObject({ kind: 'enum value', name: 'shipped', table: 'order_status' });
    expect(searchSchema(shop, 'buy things').map((h) => h.name)).toEqual(['customers']);
    const notes = withTableNote(emptyNotes(), 'audit_log', 'Kept for compliance reviews');
    expect(searchSchema(shop, 'compliance', { notes }).map((h) => h.name)).toEqual(['audit_log']);
  });

  it('filters kinds and ignores empty queries', () => {
    expect(searchSchema(shop, 'order', { kinds: ['column'] }).every((h) => h.kind === 'column')).toBe(true);
    expect(searchSchema(shop, '  ')).toEqual([]);
    expect(searchSchema(shop, 'zzzz')).toEqual([]);
  });

  it('suggests close names', () => {
    expect(suggestEntities(shop, 'customer_profiles').map((e) => e.id)).toContain('customers');
    expect(suggestEntities(shop, 'customer_profile').map((e) => e.id)).toEqual(['customers', 'orders']);
    expect(suggestEntities(shop, 'zzz')).toEqual([]);
  });
});

describe('tables, overview and details', () => {
  it('lists tables by text, wildcard, schema and kind', () => {
    const m = mcpShopModel();
    expect(listTables(m, { text: 'Order' }).map((e) => e.id)).toEqual(['order_items', 'orders']);
    expect(listTables(m, { text: 'user*' }).map((e) => e.id)).toEqual(['users']);
    expect(listTables(m, { schema: 'audit' }).map((e) => e.id)).toEqual(['audit.events']);
    expect(listTables(m, { schema: 'public' })).toHaveLength(4);
    expect(listTables(m, { schema: '(default)' })).toHaveLength(4);
    expect(listTables(m, { kind: 'external' })).toEqual([]);
  });

  it('summarizes the schema and one table', () => {
    const o = overviewOf(shop, 3);
    expect(o.largest).toHaveLength(3);
    expect(o.relationKinds['foreign-key']).toBe(6);
    expect(o.entities.find((x) => x.entity.id === 'customers')).toMatchObject({ references: [], referencedBy: ['orders'], relations: 1 });
    const d = tableDetails(shop, findEntity(shop, 'orders')!);
    expect(d.columns.find((c) => c.column.name === 'status')?.enumDef?.values).toContain('paid');
    expect(d.outgoing.map((r) => r.to)).toEqual(['customers']);
    expect(d.incoming.map((r) => r.from)).toEqual(['order_items']);
  });

  it('walks the relations around a table', () => {
    const around = relationsAround(shop, 'customers', { depth: 2 });
    expect(around.tables).toEqual([
      { id: 'customers', distance: 0 },
      { id: 'orders', distance: 1 },
      { id: 'order_items', distance: 2 },
    ]);
    expect(around.relations.map((r) => r.distance)).toEqual([1, 2]);
  });
});

describe('join plans', () => {
  it('finds the cheapest chain and renders it as FROM / JOIN clauses', () => {
    const plan = planJoins(shop, ['customers', 'tags']);
    expect(plan.joins[0].tables).toEqual(['customers', 'orders', 'order_items', 'products', 'product_tags', 'tags']);
    expect(joinClause(plan.joins[0], shop, 'postgresql')).toEqual([
      'FROM customers',
      'JOIN orders ON orders.customer_id = customers.id',
      'JOIN order_items ON order_items.order_id = orders.id',
      'JOIN products ON products.id = order_items.product_id',
      'JOIN product_tags ON product_tags.product_id = products.id',
      'JOIN tags ON tags.id = product_tags.tag_id',
    ]);
    // Reserved words are quoted the dialect's way.
    const reserved = modelOf({ 'schema.sql': 'CREATE TABLE "user" (id int PRIMARY KEY);\nCREATE TABLE "order" (id int PRIMARY KEY, user_id int REFERENCES "user"(id));' });
    const join = planJoins(reserved, ['user', 'order']).joins[0];
    expect(joinClause(join, reserved, 'sqlserver')).toEqual(['FROM [user]', 'JOIN [order] ON [order].user_id = [user].id']);
    expect(joinClause(join, reserved, 'mysql')[1]).toBe('JOIN `order` ON `order`.user_id = user.id');
  });

  it('respects the join limit and reports unconnected tables', () => {
    expect(planJoins(shop, ['customers', 'tags'], { maxJoins: 4 })).toEqual({ tables: ['customers', 'tags'], joins: [], unreachable: ['tags'] });
    expect(planJoins(shop, ['customers', 'audit_log']).joins).toEqual([]);
    expect(planJoins(shop, ['orders', 'orders']).joins).toEqual([]);
    expect(DEFAULT_MAX_JOINS).toBeGreaterThanOrEqual(5);
  });

  it('joins three or more tables with one tree', () => {
    const plan = planJoins(shop, ['customers', 'products', 'tags']);
    expect(plan.joins).toHaveLength(1);
    expect(new Set(plan.joins[0].tables)).toEqual(new Set(['customers', 'orders', 'order_items', 'products', 'product_tags', 'tags']));
    expect(planJoins(shop, ['customers', 'products', 'audit_log']).unreachable).toEqual(['audit_log']);
  });

  it('goes through a many-to-many join table that is not in the model', () => {
    const plan = planJoins(blog, ['app_users', 'tag']);
    expect(plan.joins[0].tables).toEqual(['app_users', 'post', 'tag']);
    const sql = joinClause(plan.joins[0], blog, 'postgresql').join('\n');
    expect(sql).toContain('JOIN "Post" ON "Post"."authorId" = app_users.id');
    expect(sql).toContain('_PostToTag');
  });

  it('describes plans for models, flagging inferred relations', () => {
    const text = joinPlanText(shop, planJoins(shop, ['customers', 'products']), { dialect: 'postgresql' });
    expect(text).toContain('customers -> products: 3 joins, cheapest first');
    expect(text).toContain('orders.customer_id -> customers.id (foreign key)');
    expect(text).toContain('FROM customers JOIN orders ON orders.customer_id = customers.id');
    expect(joinPlanText(shop, planJoins(shop, ['customers', 'audit_log']), { dialect: 'postgresql' })).toMatch(/Do not invent a join/);
    const select = joinPlanText(shop, planJoins(shop, ['customers', 'orders']), { dialect: 'mysql', select: true });
    expect(select).toContain('SQL (MySQL):');
    expect(select).toContain('LIMIT 100;');
    const m = modelOf({ 'schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int);' });
    expect(joinPlanText(m, planJoins(m, ['posts', 'users']), { dialect: 'postgresql' })).toContain('inferred from column naming, not declared: verify them');
  });

  it('parses dialect names and picks the dialect of the tables', () => {
    expect(['pg', 'Postgres', 'MariaDB', 'mssql', 'SQL Server', 'sqlite3', 'oracle'].map(parseDialect)).toEqual(['postgresql', 'postgresql', 'mysql', 'sqlserver', 'sqlserver', 'sqlite', undefined]);
    expect(dialectOf(shop, ['customers'])).toBe('postgresql');
    expect(dialectOf(modelOf({ 'schema.sql': 'CREATE TABLE t (id int);' }))).toBe('postgresql');
  });
});

describe('generated code, DDL and seed data', () => {
  it('finds code generation targets by id or label', () => {
    expect(['prisma', 'Drizzle ORM', 'sqlalchemy', 'SQLAlchemy 2.0', 'TypeScript', 'zod', 'Pydantic v2', 'type'].map((v) => codegenTargetOf(v)?.id)).toEqual([
      'prisma',
      'drizzle',
      'sqlalchemy',
      'sqlalchemy',
      'typescript',
      'zod',
      'pydantic',
      'typeorm',
    ]);
    expect(codegenTargetOf('cobol')).toBeUndefined();
    expect(codegenTargetOf(42)).toBeUndefined();
  });

  it('bounds the output at a line end and reports what was cut', () => {
    const full = generateDdlFor(shop, 'postgresql');
    expect(full.omitted).toBe(0);
    const cut = generateDdlFor(shop, 'postgresql', {}, 400);
    expect(cut.text.length).toBeLessThanOrEqual(400);
    expect(full.text.startsWith(cut.text)).toBe(true);
    expect(full.text[cut.text.length]).toBe('\n');
    expect(cut.omitted).toBe(full.text.length - cut.text.length);
    const text = generatedText(cut);
    expect(text).toMatch(/^PostgreSQL DDL for 7 tables \(generated from the scanned schema: review before running\):\n```sql\n/);
    expect(text).toMatch(/\n```\nTruncated: \d+ more characters not shown/);
  });

  it('caps seed rows for the AI surfaces and keeps code fences intact', () => {
    expect(generateSeedFor(shop, { ids: ['tags'], rows: 500 }).title).toBe('Seed data for 1 table, 20 rows (PostgreSQL INSERT statements)');
    expect(generateSeedFor(shop, { ids: ['tags'] }).title).toBe('Seed data for 1 table, 5 rows (PostgreSQL INSERT statements)');
    expect(generateCodeFor(shop, codegenTargetOf('zod')!, ['tags']).title).toBe('Zod schemas (db-schemas.ts) for 1 table');
    const text = generatedText({ title: 'X', language: 'md', text: 'a ``` b', omitted: 0, warnings: ['w'] });
    expect(text).toBe('X:\nNote: w\n````md\na ``` b\n````');
  });
});

describe('delete impact and lint text', () => {
  it('renders the blast radius layer by layer', () => {
    const text = impactText(shop, impactOf(shop, 'customers'));
    expect(text.split('\n')[0]).toContain('Deleting a row in customers');
    expect(text).toContain('Referencing customers directly (1):\n  orders: Deleted (cascade) via orders.customer_id -> customers.id ON DELETE CASCADE');
    expect(text).toContain('2 steps away (1):\n  order_items: No ON DELETE declared via order_items.order_id -> orders.id ON DELETE not declared');
    expect(impactText(shop, impactOf(shop, 'customers'), 1)).toContain('… 1 more dependent table not listed.');
  });

  it('filters and renders Schema Doctor findings', () => {
    const m = modelFrom({ 'db/schema.sql': 'CREATE TABLE logs (message text);\nCREATE TABLE users (id int PRIMARY KEY, balance float);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int REFERENCES users(id));' });
    const all = lintFindings(m);
    expect(all.map((f) => f.severity)).toEqual([...all.map((f) => f.severity)].sort((a, b) => ['error', 'warning', 'info'].indexOf(a) - ['error', 'warning', 'info'].indexOf(b)));
    expect(lintFindings(m, { entityId: 'logs' }).map((f) => f.rule)).toEqual(['no-primary-key']);
    expect(lintFindings(m, { entityId: 'users' }).map((f) => f.rule)).toContain('fk-not-indexed');
    expect(lintFindings(m, { minSeverity: 'error' }).every((f) => f.severity === 'error')).toBe(true);
    expect(lintFindings(m, { rules: { 'no-primary-key': 'off' } }).some((f) => f.rule === 'no-primary-key')).toBe(false);
    const text = lintText(lintFindings(m, { entityId: 'logs' }), { scope: 'logs' });
    expect(text).toBe(
      'Schema Doctor for logs: 0 errors, 1 warning, 0 infos.\nwarning no-primary-key: Table logs has no primary key. · db/schema.sql:1\n  Fix: Add a primary key (a surrogate id or the natural key): without one, rows cannot be updated or deleted reliably and logical replication and most ORMs fail.',
    );
    expect(lintText([])).toBe('Schema Doctor: no problems.');
  });
});
