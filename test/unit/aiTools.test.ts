import { describe, expect, it } from 'vitest';
import {
  MAX_JOIN_HOPS,
  SCHEMA_TOOL_NAMES,
  describeEntity,
  findEntity,
  joinPath,
  joinPathSql,
  runSchemaTool,
  schemaOverview,
  searchSchema,
  suggestEntities,
  toolInvocationMessage,
} from '../../src/core/aiTools';
import type { Entity, SchemaModel } from '../../src/core/model';
import { column } from '../../src/core/parser';
import { modelOf, shopModel } from './aiFixtures';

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

describe('findEntity', () => {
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

  it('returns undefined for unknown or empty names', () => {
    expect(findEntity(shop, 'invoices')).toBeUndefined();
    expect(findEntity(shop, '   ')).toBeUndefined();
  });

  it('prefers a defined table over an external placeholder and the default schema', () => {
    const e = (id: string, extra: Partial<Entity> = {}): Entity => ({
      id, name: 'users', kind: 'table', modelNames: [], columns: [], indexes: [], sources: ['sql'], files: [], ...extra,
    });
    const m = { entities: [e('auth.users', { schema: 'auth', external: true }), e('crm.users', { schema: 'crm' }), e('users')] };
    expect(findEntity(m, 'users')?.id).toBe('users');
    expect(findEntity({ entities: m.entities.slice(0, 2) }, 'users')?.id).toBe('crm.users');
  });
});

describe('searchSchema', () => {
  it('ranks exact table names, then columns, prefixes and substrings', () => {
    const hits = searchSchema(shop, 'orders');
    expect(hits[0]).toMatchObject({ kind: 'table', entityId: 'orders', label: 'orders' });
    expect(hits[0].source).toEqual({ file: 'db/schema.sql', line: 9 });
    const email = searchSchema(shop, 'email');
    expect(email[0]).toMatchObject({ kind: 'column', label: 'customers.email', detail: 'varchar(255) NOT NULL UNIQUE' });
    const id = searchSchema(shop, 'customer');
    expect(id.map((h) => h.label).slice(0, 2)).toEqual(['customers', 'orders.customer_id']);
    expect(id[1].detail).toBe('integer NOT NULL FK -> customers.id');
  });

  it('matches multi-word queries and comments', () => {
    expect(searchSchema(shop, 'order items')[0].label).toBe('order_items');
    expect(searchSchema(shop, 'buy things').map((h) => h.label)).toEqual(['customers']);
  });

  it('limits the result and ignores empty queries', () => {
    expect(searchSchema(shop, 'id', 3)).toHaveLength(3);
    expect(searchSchema(shop, '  ')).toEqual([]);
  });

  it('suggests close names', () => {
    expect(suggestEntities(shop, 'customer_profiles').map((e) => e.id)).toContain('customers');
    expect(suggestEntities(shop, 'zzz')).toEqual([]);
  });
});

describe('describeEntity', () => {
  it('lists columns, relations as join conditions, location and provenance', () => {
    const text = describeEntity(shop, findEntity(shop, 'orders')!);
    expect(text).toContain('TABLE orders\n');
    expect(text).toContain('References (this table holds the foreign key):\n  orders.customer_id = customers.id -- many-to-one, FK, ON DELETE CASCADE');
    expect(text).toContain('Referenced by:\n  order_items.order_id = orders.id -- many-to-one, FK');
    expect(text).toContain('Technologies: SQL.');
    expect(text).toContain('Database: PostgreSQL.');
    expect(text).toContain('Defined in: db/schema.sql:10');
    expect(text).toContain('How DBNext derived it: Declared · high confidence | Declared in SQL.');
  });

  it('explains uncertain columns', () => {
    const m = modelOf({
      'app/models/post.rb': 'class Post < ApplicationRecord\n  belongs_to :author, class_name: "User"\nend\n',
      'app/models/user.rb': 'class User < ApplicationRecord\nend\n',
    });
    const text = describeEntity(m, findEntity(m, 'posts')!);
    expect(text).toMatch(/Column author_id: Implied column/);
    expect(text).toContain('References (this table holds the foreign key):\n  posts.author_id -> users -- many-to-one, ORM association; referenced columns unknown');
  });
});

describe('joinPath', () => {
  it('finds the shortest chain of joins and renders it as SQL', () => {
    const path = joinPath(shop, 'customers', 'tags')!;
    expect(path.map((s) => s.to)).toEqual(['orders', 'order_items', 'products', 'product_tags', 'tags']);
    expect(joinPathSql(shop, 'customers', path)).toBe(
      [
        'FROM customers',
        'JOIN orders ON orders.customer_id = customers.id',
        'JOIN order_items ON order_items.order_id = orders.id',
        'JOIN products ON order_items.product_id = products.id',
        'JOIN product_tags ON product_tags.product_id = products.id',
        'JOIN tags ON product_tags.tag_id = tags.id',
      ].join('\n'),
    );
  });

  it('respects the hop limit and returns undefined when unconnected', () => {
    expect(joinPath(shop, 'customers', 'tags', 4)).toBeUndefined();
    expect(joinPath(shop, 'customers', 'audit_log')).toBeUndefined();
    expect(joinPath(shop, 'orders', 'orders')).toEqual([]);
    expect(MAX_JOIN_HOPS).toBeGreaterThanOrEqual(5);
  });

  it('uses a many-to-many relation only when its join table is not in the model', () => {
    const path = joinPath(blog, 'app_users', 'tag')!;
    expect(path.map((s) => s.to)).toEqual(['post', 'tag']);
    const sql = joinPathSql(blog, 'app_users', path);
    expect(sql).toContain('JOIN Post ON Post.authorId = app_users.id');
    expect(sql).toContain('-- Post <-> Tag is many-to-many via _PostToTag that is not in the scanned schema');
  });
});

describe('schemaOverview', () => {
  it('lists engines, sources, entities with their relations, and enums', () => {
    const text = schemaOverview(shop);
    expect(text).toContain('Schema of shop: 7 tables · 6 relations · 1 enum.');
    expect(text).toContain('Databases: PostgreSQL. Write SQL for PostgreSQL.');
    expect(text).toContain('- customers, 4 cols; <- orders -- People who buy things');
    expect(text).toContain('- order_items, 4 cols; -> orders, products');
    expect(text).toContain('- product_tags [join table], 2 cols; -> products, tags');
    expect(text).toContain("Enums: order_status(pending, paid, shipped, cancelled)");
  });

  it('stays within its budget on large schemas', () => {
    const entities: Entity[] = Array.from({ length: 500 }, (_, i) => ({
      id: `t${String(i).padStart(3, '0')}`, name: `t${String(i).padStart(3, '0')}`, kind: 'table', modelNames: [],
      columns: [column('id', 'int', { primaryKey: true })], indexes: [], sources: ['sql'], files: ['a.sql'],
    }));
    const big: SchemaModel = { ...shop, entities, relations: [], enums: [] };
    const text = schemaOverview(big, 2_000);
    expect(text.length).toBeLessThanOrEqual(2_000);
    expect(text).toMatch(/… and \d+ more \(search them with dbnext_searchSchema\)\./);
    expect(text.endsWith('Use dbnext_describeTable for exact columns and dbnext_findRelations for join conditions.')).toBe(true);
  });
});

describe('runSchemaTool', () => {
  it('explains a missing schema instead of failing', () => {
    expect(runSchemaTool('dbnext_schemaOverview', undefined, {}, { status: 'scanning' })).toMatch(/still scanning/);
    expect(runSchemaTool('dbnext_describeTable', { ...shop, entities: [] }, { tables: ['x'] }, { status: 'empty' })).toMatch(/found no database schema/);
    expect(runSchemaTool('dbnext_searchSchema', undefined, { query: 'x' }, { status: 'error' })).toMatch(/could not scan/);
  });

  it('overview returns the table list, or the relevant DDL for a question', () => {
    expect(runSchemaTool('dbnext_schemaOverview', shop, {})).toBe(schemaOverview(shop, 16_000));
    const text = runSchemaTool('dbnext_schemaOverview', shop, { question: 'revenue per customer' });
    expect(text).toContain('TABLE customers');
    expect(text).toContain('orders.customer_id = customers.id');
  });

  it('describes several tables and reports unknown ones with suggestions', () => {
    const text = runSchemaTool('dbnext_describeTable', shop, { tables: ['Order', 'customer_profile'] });
    expect(text).toContain('TABLE orders');
    expect(text).toContain('No table, collection or model named "customer_profile" exists in the schema DBNext found. Similar names: customers, orders.');
    expect(runSchemaTool('dbnext_describeTable', shop, { table: 'tags' })).toContain('TABLE tags');
    expect(runSchemaTool('dbnext_describeTable', shop, { tables: 'tags, products' })).toContain('TABLE products');
  });

  it('validates untrusted input', () => {
    for (const input of [undefined, null, 42, 'orders', [], { tables: [] }, { tables: [7] }]) {
      expect(runSchemaTool('dbnext_describeTable', shop, input)).toMatch(/Pass the table names/);
    }
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: '' })).toMatch(/Pass the text to search for/);
    expect(runSchemaTool('dbnext_findRelations', shop, {})).toMatch(/Pass the table/);
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: 'id', limit: 1e9 }).split('\n').length).toBeLessThanOrEqual(101);
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: 'id', limit: -5 }).split('\n')).toHaveLength(2);
  });

  it('searches', () => {
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: 'sku' })).toBe(
      '1 match for "sku" (table or table.column: details; defined in):\n- products.sku: varchar(32) NOT NULL UNIQUE; db/schema.sql:19',
    );
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: 'invoice' })).toMatch(/^Nothing in the schema matches "invoice"/);
  });

  it('finds relations and join paths', () => {
    const rels = runSchemaTool('dbnext_findRelations', shop, { table: 'orders' });
    expect(rels).toContain('Relations of orders:');
    expect(rels).toContain('orders.customer_id = customers.id');
    expect(rels).toContain('order_items.order_id = orders.id');
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'audit_log' })).toBe('audit_log has no known relations.');
    const path = runSchemaTool('dbnext_findRelations', shop, { table: 'Customer', to: 'Product' });
    expect(path).toContain('customers joins products in 3 steps:');
    expect(path).toContain('JOIN products ON order_items.product_id = products.id');
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'customers', to: 'audit_log' })).toMatch(/Do not invent a join/);
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'nope' })).toMatch(/No table, collection or model named "nope"/);
  });

  it('flags inferred relations in join paths', () => {
    const m = modelOf({ 'schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int);' });
    expect(runSchemaTool('dbnext_findRelations', m, { table: 'posts', to: 'users' })).toContain('inferred from column naming, not declared: verify them');
  });

  it('clips long results', () => {
    const text = runSchemaTool('dbnext_describeTable', shop, { tables: ['orders', 'customers', 'products'] }, { budget: 300 });
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text).toMatch(/… \(truncated; ask for fewer tables\)$/);
  });

  it('has an invocation message for every tool', () => {
    for (const name of SCHEMA_TOOL_NAMES) expect(toolInvocationMessage(name, {})).toBeTruthy();
    expect(toolInvocationMessage('dbnext_describeTable', { tables: ['a', 'b'] })).toBe('Describing a, b');
    expect(toolInvocationMessage('dbnext_findRelations', { table: 'a', to: 'b' })).toBe('Finding how a joins b');
    expect(toolInvocationMessage('dbnext_searchSchema', { query: 'mail' })).toBe('Searching the database schema for "mail"');
  });
});
