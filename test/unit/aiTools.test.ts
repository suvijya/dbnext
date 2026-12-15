import { describe, expect, it } from 'vitest';
import { SCHEMA_TOOL_NAMES, describeEntity, runSchemaTool, schemaOverview, toolInvocationMessage } from '../../src/core/aiTools';
import type { Entity, SchemaModel } from '../../src/core/model';
import { column } from '../../src/core/parser';
import { findEntity } from '../../src/core/schemaQuery';
import { modelOf, shopModel } from './aiFixtures';

const shop = shopModel();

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
    expect(text.endsWith('Use dbnext_describeTable for exact columns and dbnext_findJoinPath or dbnext_findRelations for join conditions.')).toBe(true);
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
    expect(path).toContain('customers -> products: 3 joins, cheapest first');
    expect(path).toContain('order_items.product_id -> products.id (foreign key)');
    expect(path).toContain('JOIN products ON products.id = order_items.product_id');
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'orders', to: 'orders' })).toBe('orders and orders are the same table.');
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'customers', to: 'audit_log' })).toMatch(/Do not invent a join/);
    expect(runSchemaTool('dbnext_findRelations', shop, { table: 'nope' })).toMatch(/No table, collection or model named "nope"/);
  });

  it('describes every table an ambiguous name matches, and searches enums', () => {
    const m = modelOf({ 'schema.sql': 'CREATE TABLE crm.users (id int PRIMARY KEY);\nCREATE TABLE hr.users (id int PRIMARY KEY);' });
    const text = runSchemaTool('dbnext_describeTable', m, { table: 'users' });
    expect(text).toContain('"users" matches 2 entities; all are described.');
    expect(text).toContain('TABLE crm.users');
    expect(text).toContain('TABLE hr.users');
    expect(runSchemaTool('dbnext_findRelations', m, { table: 'users' })).toBe('"users" is ambiguous: crm.users, hr.users. Use the qualified name.');
    expect(runSchemaTool('dbnext_searchSchema', shop, { query: 'order_status' })).toContain('- order_status: enum (pending, paid, shipped, cancelled)');
  });

  it('plans joins with a ready query in the project dialect', () => {
    const text = runSchemaTool('dbnext_findJoinPath', shop, { tables: ['Customer', 'tags'] });
    expect(text).toContain('customers -> tags: 5 joins');
    expect(text).toContain('customers - orders - order_items - products - product_tags - tags');
    expect(text).toContain('SQL (PostgreSQL):');
    expect(text).toContain('JOIN tags AS');
    expect(runSchemaTool('dbnext_findJoinPath', shop, { from: 'customers', to: 'products', dialect: 'mssql' })).toContain('SELECT TOP (100)');
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: 'customers, products, tags' })).toContain('Joining customers, products, tags:');
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: ['customers', 'audit_log'] })).toMatch(/Do not invent a join/);
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: ['customers'] })).toMatch(/^Pass two or more tables/);
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: ['customers', 'Customer'] })).toMatch(/are the same table/);
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: ['customers', 'nope'] })).toMatch(/No table, collection or model named "nope"/);
    expect(runSchemaTool('dbnext_findJoinPath', shop, { tables: ['customers', 'orders'], dialect: 'cobol' })).toMatch(/^Unknown SQL dialect "cobol"/);
  });

  it('reports what deleting a row affects', () => {
    const text = runSchemaTool('dbnext_deleteImpact', shop, { table: 'customers' });
    expect(text).toContain('Deleting a row in customers');
    expect(text).toContain('orders: Deleted (cascade) via orders.customer_id -> customers.id ON DELETE CASCADE');
    expect(runSchemaTool('dbnext_deleteImpact', shop, {})).toMatch(/^Pass the table whose rows would be deleted/);
    expect(runSchemaTool('dbnext_deleteImpact', shop, { table: 'nope' })).toMatch(/No table, collection or model named "nope"/);
  });

  it('lists Schema Doctor findings with the configured rule levels', () => {
    const m = modelOf({ 'db/schema.sql': 'CREATE TABLE logs (message text);\nCREATE TABLE users (id int PRIMARY KEY);' });
    expect(runSchemaTool('dbnext_lintSchema', m, {})).toContain('warning no-primary-key: Table logs has no primary key. · db/schema.sql:1');
    expect(runSchemaTool('dbnext_lintSchema', m, { table: 'users' })).toBe('Schema Doctor for users: no problems.');
    expect(runSchemaTool('dbnext_lintSchema', m, { minSeverity: 'error' })).toBe('Schema Doctor: no problems.');
    expect(runSchemaTool('dbnext_lintSchema', m, {}, { lintRules: { 'no-primary-key': 'off' } })).not.toContain('no-primary-key');
    expect(runSchemaTool('dbnext_lintSchema', m, { minSeverity: 'fatal' })).toMatch(/must be error, warning or info/);
  });

  it('generates code, DDL and seed data from the schema', () => {
    const code = runSchemaTool('dbnext_generateCode', shop, { target: 'SQLAlchemy', tables: ['customers', 'orders'] });
    expect(code.split('\n')[0]).toBe('SQLAlchemy 2.0 (models.py) for 2 tables:');
    expect(code).toContain('```python\n');
    expect(code).toContain('__tablename__ = "orders"');
    expect(runSchemaTool('dbnext_generateCode', shop, {})).toMatch(/^Pass the technology in "target": one of prisma, drizzle/);
    expect(runSchemaTool('dbnext_generateCode', shop, { target: 'zod', tables: ['nope'] })).toMatch(/No table, collection or model named "nope"/);

    const ddl = runSchemaTool('dbnext_generateDdl', shop, { dialect: 'sqlite', table: 'tags' });
    expect(ddl.split('\n')[0]).toBe('SQLite DDL for 1 table (generated from the scanned schema: review before running):');
    expect(ddl).toContain('CREATE TABLE tags (');
    expect(runSchemaTool('dbnext_generateDdl', shop, { dialect: 'db2' })).toMatch(/^Unknown SQL dialect "db2"/);

    const seed = runSchemaTool('dbnext_generateSeed', shop, { tables: ['orders'], rows: 50 });
    expect(seed.split('\n')[0]).toBe('Seed data for 2 tables, 40 rows (PostgreSQL INSERT statements):');
    expect(runSchemaTool('dbnext_generateSeed', shop, { tables: ['tags'], format: 'json' })).toContain('Seed data for 1 table, 5 rows (JSON fixtures):');

    // The generation tools get the 40 KB limit, not the 16 000 character context budget.
    const many = modelOf({ 'big.sql': Array.from({ length: 60 }, (_, i) => `CREATE TABLE t${i} (id int PRIMARY KEY, ${Array.from({ length: 20 }, (_, c) => `c${c} text`).join(', ')});`).join('\n') });
    const all = runSchemaTool('dbnext_generateDdl', many, {});
    expect(all.length).toBeGreaterThan(16_000);
    expect(all.length).toBeLessThanOrEqual(41_000);
    expect(runSchemaTool('dbnext_generateDdl', many, {}, { budget: 2_000 })).toMatch(/Truncated: \d+ more characters/);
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
    expect(toolInvocationMessage('dbnext_findJoinPath', { tables: ['a', 'b'] })).toBe('Finding how to join a, b');
    expect(toolInvocationMessage('dbnext_deleteImpact', { table: 'a' })).toBe('Checking what deleting a row of a affects');
    expect(toolInvocationMessage('dbnext_lintSchema', {})).toBe('Checking the schema for design problems');
    expect(toolInvocationMessage('dbnext_generateCode', { target: 'prisma' })).toBe('Generating Prisma from the database schema');
  });
});
