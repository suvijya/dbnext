import { describe, expect, it } from 'vitest';
import { MCP_RESOURCES, MCP_TOOLS, callTool, findTool, listResources, mcpInstructions, readResource, type McpToolContext, type McpToolResult } from '../../src/core/mcpTools';
import type { SchemaModel } from '../../src/core/model';
import { emptyNotes, withColumnNote, withTableNote } from '../../src/core/notes';
import { searchSchema } from '../../src/core/schemaQuery';
import { SHOP_SQL, modelFrom, schemaErrors, shopModel } from './mcp-fixture';

const notes = withColumnNote(withTableNote(emptyNotes(), 'orders', 'Never delete rows; archive them.'), 'users', 'email', 'Lower-cased on write.');

function ctx(model: SchemaModel = shopModel(), extra: Partial<McpToolContext> = {}): McpToolContext {
  return { model, notes, ...extra };
}

/** Calls a tool and checks the result against the tool's outputSchema, as MCP clients do. */
async function call(name: string, args: Record<string, unknown> = {}, context = ctx()): Promise<McpToolResult & { text: string; data: Record<string, unknown> }> {
  const result = await callTool(context, name, args);
  const schema = findTool(name)?.outputSchema;
  if (schema && !result.isError) expect(schemaErrors(schema, result.structuredContent)).toEqual([]);
  return { ...result, text: result.content.map((c) => c.text).join('\n'), data: result.structuredContent ?? {} };
}

describe('MCP tool definitions', () => {
  it('declares unique tools with object schemas and descriptions', () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual([
      'schema_overview',
      'list_tables',
      'describe_table',
      'search_schema',
      'get_relations',
      'find_join_path',
      'delete_impact',
      'lint_schema',
      'get_diagram',
      'generate_code',
      'generate_ddl',
      'generate_seed',
      'rescan',
    ]);
    for (const t of MCP_TOOLS) {
      expect(t.inputSchema.type).toBe('object');
      if (t.outputSchema) expect(t.outputSchema.type).toBe('object');
      expect(t.description.length).toBeGreaterThan(60);
      expect(t.annotations.readOnlyHint).toBe(true);
      // draft-04 validators reject an empty `required` list
      expect((t.inputSchema.required as unknown[] | undefined)?.length ?? 1).toBeGreaterThan(0);
    }
  });
});

describe('MCP instructions', () => {
  it('point agents at the join, impact and lint tools', () => {
    const text = mcpInstructions('shop');
    for (const tool of ['find_join_path', 'delete_impact', 'lint_schema', 'generate_code', 'generate_ddl', 'generate_seed']) expect(text).toContain(tool);
  });
});

describe('MCP tools', () => {
  it('schema_overview summarizes engines, counts and hot spots', async () => {
    const r = await call('schema_overview');
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('"shop": 5 tables');
    expect(r.text).toContain('PostgreSQL');
    expect(r.text).toMatch(/Most connected: orders 2|Most connected: (order_items|users|products) /);
    expect(r.data.counts).toMatchObject({ tables: 5, enums: 1 });
    expect((r.data.schemas as { name: string }[]).map((s) => s.name)).toEqual(['(default)', 'audit']);
    expect((r.data.relationKinds as Record<string, number>).inferred).toBe(1);
  });

  it('schema_overview explains an empty project', async () => {
    const r = await call('schema_overview', {}, ctx(modelFrom({})));
    expect(r.text).toContain('No database schema found');
  });

  it('list_tables filters and paginates', async () => {
    const all = await call('list_tables');
    expect((all.data.tables as { name: string }[]).map((t) => t.name)).toEqual(['audit.events', 'order_items', 'orders', 'products', 'users']);
    expect(all.text).toContain('orders · 4 cols · 2 rels · SQL · db/schema.sql:3');

    const filtered = await call('list_tables', { filter: 'Order' });
    expect((filtered.data.tables as { name: string }[]).map((t) => t.name)).toEqual(['order_items', 'orders']);
    expect(((await call('list_tables', { filter: 'user*' })).data.tables as { name: string }[]).map((t) => t.name)).toEqual(['users']);
    expect(((await call('list_tables', { schema: 'audit' })).data.tables as { name: string }[]).map((t) => t.name)).toEqual(['audit.events']);
    expect((await call('list_tables', { schema: 'public' })).data.total).toBe(4);
    expect((await call('list_tables', { source: 'SQL' })).data.total).toBe(5);

    const page = await call('list_tables', { limit: 2, offset: 1 });
    expect(page.data).toMatchObject({ total: 5, offset: 1, nextOffset: 3 });
    expect(page.text).toContain('2-3 of 5; more with offset=3');

    const bad = await call('list_tables', { source: 'cobol' });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain('Sources in this project: sql');
    expect((await call('list_tables', { limit: 'many' })).isError).toBe(true);
  });

  it('describe_table gives columns, enums, relations, provenance, location and notes', async () => {
    const r = await call('describe_table', { table: 'Order' });
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('orders [table] · SQL · PostgreSQL · db/schema.sql:3');
    expect(r.text).toContain('Note: Never delete rows; archive them.');
    expect(r.text).toContain('Comment: Customer orders');
    expect(r.text).toContain("status order_status NOT NULL DEFAULT 'pending' enum order_status(pending|paid|shipped)");
    expect(r.text).toContain('user_id -> users.id  n:1 FK ON DELETE CASCADE');
    expect(r.text).toContain('order_items.order_id -> id  n:1 FK ON DELETE CASCADE');
    expect(r.text).toContain('Indexes: idx_orders_user(user_id)');
    expect(r.data).toMatchObject({ id: 'orders', file: 'db/schema.sql', line: 3, note: 'Never delete rows; archive them.' });
    const columns = r.data.columns as { name: string; enum?: { values: string[] }; references?: { table: string } }[];
    expect(columns.find((c) => c.name === 'status')?.enum?.values).toEqual(['pending', 'paid', 'shipped']);
    expect(columns.find((c) => c.name === 'user_id')?.references?.table).toBe('users');
    expect((r.data.provenance as { derivation: string }).derivation).toBe('declared');
    expect((r.data.relationsIn as { from: string; onDelete?: string }[])[0]).toMatchObject({ from: 'order_items', onDelete: 'CASCADE' });

    const users = await call('describe_table', { table: 'users' });
    expect(users.text).toContain('email varchar(255) NOT NULL UNIQUE -- note: Lower-cased on write.');
    expect(users.text).toContain('audit.events.user_id -> id  n:1 inferred optional');

    const missing = await call('describe_table', { table: 'user' + 'z' });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('Did you mean: users?');
    expect((await call('describe_table', {})).text).toBe('"table" is required.');
  });

  it('search_schema tolerates case, plurals, typos and table.column queries', async () => {
    const first = async (query: string, extra: Record<string, unknown> = {}) => ((await call('search_schema', { query, ...extra })).data.matches as { kind: string; name: string; table?: string }[])[0];
    expect(await first('orderItem')).toMatchObject({ kind: 'table', name: 'order_items' });
    expect(await first('users.email')).toMatchObject({ kind: 'column', name: 'email', table: 'users' });
    expect(await first('fullName')).toMatchObject({ kind: 'column', name: 'full_name', table: 'users' });
    expect(await first('prodcts')).toMatchObject({ kind: 'table', name: 'products' });
    expect(await first('OrderStatus')).toMatchObject({ kind: 'enum', name: 'order_status' });
    expect(await first('shipped')).toMatchObject({ kind: 'enum value', name: 'shipped', table: 'order_status' });
    expect(await first('order', { kinds: ['column'] })).toMatchObject({ kind: 'column', name: 'order_id' });

    const r = await call('search_schema', { query: 'user', limit: 3 });
    expect(r.text.split('\n')[0]).toMatch(/^\d+ matches for "user", best 3:$/);
    expect(r.text).toContain('table users (3 cols) · db/schema.sql:2');
    expect(searchSchema(shopModel(), 'zzzz')).toEqual([]);
    expect((await call('search_schema', { query: 'x', kinds: ['rows'] })).isError).toBe(true);
  });

  it('get_relations walks the neighbourhood', async () => {
    const r = await call('get_relations', { table: 'users' });
    expect(r.data.mode).toBe('neighbourhood');
    expect((r.data.tables as { name: string }[]).map((t) => t.name)).toEqual(['users', 'audit.events', 'orders']);
    expect(r.text).toContain('orders.user_id -> users.id  n:1 FK ON DELETE CASCADE');
    expect(r.text).toContain('(1 inferred)');

    const declared = await call('get_relations', { table: 'users', include_inferred: false });
    expect((declared.data.relations as unknown[]).length).toBe(1);

    const deep = await call('get_relations', { table: 'users', depth: 3 });
    expect((deep.data.tables as { name: string; distance: number }[]).find((t) => t.name === 'products')?.distance).toBe(3);
    expect(deep.text).toContain('[3] order_items.product_id -> products.id');
  });

  it('get_relations finds join paths with a SQL JOIN chain', async () => {
    const r = await call('get_relations', { table: 'users', to: 'products' });
    expect(r.data).toMatchObject({ mode: 'path', hops: 3 });
    const path = (r.data.paths as { tables: string[]; join?: string }[])[0];
    expect(path.tables).toEqual(['users', 'orders', 'order_items', 'products']);
    expect(path.join).toBe('FROM users JOIN orders ON orders.user_id = users.id JOIN order_items ON order_items.order_id = orders.id JOIN products ON products.id = order_items.product_id');
    expect(r.text).toContain('users -> products: 3 joins, cheapest first');
    expect(r.text).toContain('orders.user_id -> users.id (foreign key)');

    const none = await call('get_relations', { table: 'audit.events', to: 'orders', include_inferred: false });
    expect(none.text).toContain('No connection between audit.events and orders');
    expect((await call('get_relations', { table: 'users', to: 'users' })).isError).toBe(true);
  });

  it('find_join_path returns the chain, alternatives and SQL in the project dialect', async () => {
    const r = await call('find_join_path', { tables: ['User', 'products'] });
    expect(r.isError).toBeUndefined();
    expect(r.data).toMatchObject({ tables: ['users', 'products'], dialect: 'postgresql', connected: true, unreachable: [] });
    const [best] = r.data.paths as { tables: string[]; joins: number; steps: { join: string; on: string }[]; join: string }[];
    expect(best.tables).toEqual(['users', 'orders', 'order_items', 'products']);
    expect(best.steps.map((s) => s.on)).toEqual(['orders.user_id -> users.id', 'order_items.order_id -> orders.id', 'order_items.product_id -> products.id']);
    expect(best.join).toBe('FROM users JOIN orders ON orders.user_id = users.id JOIN order_items ON order_items.order_id = orders.id JOIN products ON products.id = order_items.product_id');
    expect(r.data.sql).toContain('JOIN products AS p ON p.id = oi.product_id');
    expect(r.text).toContain('SQL (PostgreSQL):');

    // Same paths as get_relations with `to`
    const rel = await call('get_relations', { table: 'users', to: 'products' });
    expect((rel.data.paths as { tables: string[] }[]).map((p) => p.tables)).toEqual((r.data.paths as { tables: string[] }[]).map((p) => p.tables));

    const mssql = await call('find_join_path', { tables: ['users', 'orders'], dialect: 'mssql' });
    expect(mssql.data.dialect).toBe('sqlserver');
    expect(mssql.data.sql).toContain('SELECT TOP (100)');
    expect(mssql.text).toContain('SQL (SQL Server):');

    const three = await call('find_join_path', { tables: ['users', 'products', 'order_items'] });
    expect((three.data.paths as { tables: string[] }[])).toHaveLength(1);
    expect(three.text).toContain('Joining users, products, order_items: 3 joins across 4 tables');

    const none = await call('find_join_path', { tables: ['audit.events', 'products'], include_inferred: false });
    expect(none.data).toMatchObject({ connected: false, paths: [], unreachable: ['products'] });
    expect(none.text).toContain('Do not invent a join');

    expect((await call('find_join_path', { tables: ['users'] })).isError).toBe(true);
    expect((await call('find_join_path', { tables: ['users', 'Users'] })).isError).toBe(true);
    expect((await call('find_join_path', { tables: ['users', 'orders'], dialect: 'cobol' })).text).toContain('"dialect" must be one of');
  });

  it('delete_impact lists cascades layer by layer', async () => {
    const r = await call('delete_impact', { table: 'users' });
    expect(r.isError).toBeUndefined();
    expect(r.data).toMatchObject({ table: 'users', total: 3, truncated: false });
    expect((r.data.counts as Record<string, number>).cascade).toBe(2);
    const layers = r.data.layers as { distance: number; tables: { name: string; effect: string; via: { onDelete: string }[] }[] }[];
    expect(layers[0].tables.find((t) => t.name === 'orders')).toMatchObject({ effect: 'cascade', via: [{ onDelete: 'CASCADE', file: 'db/schema.sql', line: 3 }] });
    expect(layers[1].tables.map((t) => t.name)).toEqual(['order_items']);
    expect(r.text).toContain('Deleting a row in users');
    expect(r.text).toContain('orders: Deleted (cascade) via orders.user_id -> users.id ON DELETE CASCADE');
    expect(r.text).toContain('audit.events: No ON DELETE declared via audit.events.user_id -> users.id ON DELETE not declared (inferred)');

    const capped = await call('delete_impact', { table: 'users', max_tables: 1 });
    expect(capped.data.truncated).toBe(true);
    expect(capped.text).toContain('… 2 more dependent tables not listed.');
    expect((await call('delete_impact', { table: 'products' })).data.total).toBe(1);
  });

  it('lint_schema reports Schema Doctor findings, filtered by table, severity and rule', async () => {
    const model = modelFrom({
      'db/schema.sql': `${SHOP_SQL}CREATE TABLE logs (message text);\nCREATE TABLE payments (id serial PRIMARY KEY, order_id bigint REFERENCES orders(id), amount float NOT NULL);\n`,
    });
    const lint = (args: Record<string, unknown> = {}, extra: Partial<McpToolContext> = {}) => call('lint_schema', args, ctx(model, extra));
    const rules = (r: { data: Record<string, unknown> }) => (r.data.findings as { rule: string }[]).map((f) => f.rule);

    const all = await lint();
    expect(all.isError).toBeUndefined();
    expect(all.data).toMatchObject({ total: 3, counts: { error: 0, warning: 2, info: 1 }, truncated: false });
    expect(rules(all)).toEqual(['no-primary-key', 'money-float', 'fk-not-indexed']);
    expect(all.text.split('\n')[0]).toBe('Schema Doctor: 0 errors, 2 warnings, 1 info.');
    expect(all.text).toContain('warning no-primary-key: Table logs has no primary key. · db/schema.sql:9');
    expect(all.text).toContain('  Fix: Add an index on (order_id)');
    expect((all.data.findings as Record<string, unknown>[])[1]).toMatchObject({ table: 'payments', column: 'amount', file: 'db/schema.sql', line: 10 });

    // A table's findings include the foreign keys pointing at it.
    const orders = await lint({ table: 'Order' });
    expect(orders.data.table).toBe('orders');
    expect(rules(orders)).toEqual(['fk-not-indexed']);
    expect(orders.text.split('\n')[0]).toBe('Schema Doctor for orders: 0 errors, 0 warnings, 1 info.');

    expect(rules(await lint({ min_severity: 'warning' }))).toEqual(['no-primary-key', 'money-float']);
    expect(rules(await lint({ rules: ['money-float'] }))).toEqual(['money-float']);
    expect(rules(await lint({}, { lintRules: { 'fk-not-indexed': 'off' } }))).toEqual(['no-primary-key', 'money-float']);
    // Asking for a rule turns it back on.
    expect(rules(await lint({ rules: ['fk-not-indexed'] }, { lintRules: { 'fk-not-indexed': 'off' } }))).toEqual(['fk-not-indexed']);

    const one = await lint({ limit: 1 });
    expect(one.data).toMatchObject({ total: 3, truncated: true });
    expect(one.text).toContain('… 2 more not listed');
    expect((await call('lint_schema')).text).toBe('Schema Doctor: no problems.');
    expect((await lint({ rules: ['no-such-rule'] })).text).toContain('Unknown rule "no-such-rule"');
    expect((await lint({ min_severity: 'fatal' })).isError).toBe(true);
  });

  it('get_diagram draws a subset with neighbours, as Mermaid or DBML', async () => {
    const mermaid = await call('get_diagram', { tables: ['orders'] });
    expect(mermaid.text).toContain('Mermaid ER diagram of 3 tables: orders + neighbours to depth 1');
    expect(mermaid.text).toContain('```mermaid\nerDiagram');
    expect(mermaid.text).toContain('order_items }o--|| orders');
    expect(mermaid.text).not.toContain('products {');

    const dbml = await call('get_diagram', { tables: 'orders', depth: 0, format: 'dbml' });
    expect(dbml.text).toContain('Table orders');
    expect(dbml.text).not.toContain('Table users');

    expect((await call('get_diagram')).text).toContain('all 5 tables');
    const big = modelFrom({ 'big.sql': Array.from({ length: 61 }, (_, i) => `CREATE TABLE t${i} (id int PRIMARY KEY);`).join('\n') });
    const refused = await call('get_diagram', {}, ctx(big));
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('pass "tables"');
  });

  it('generate_code translates the schema into another technology, optionally for some tables', async () => {
    const r = await call('generate_code', { target: 'prisma', tables: ['Order'] });
    expect(r.isError).toBeUndefined();
    expect(r.text.split('\n')[0]).toBe('Prisma (schema.prisma) for 1 table:');
    expect(r.text).toContain('```prisma\n');
    expect(r.text).toContain('model Order {');
    expect(r.text).toContain('@@map("orders")');
    expect(r.text).not.toContain('model User {');
    expect((await call('generate_code', { target: 'Drizzle ORM' })).text).toMatch(/^Drizzle ORM \(schema\.ts\) for 5 tables:\n```typescript\n/);
    expect((await call('generate_code', { target: 'cobol' })).text).toContain('Unknown "target" "cobol". Targets: prisma, drizzle');
    expect((await call('generate_code', { target: 'zod', tables: ['nope'] })).isError).toBe(true);
    expect((await call('generate_code', { target: 'zod' }, ctx(modelFrom({})))).text).toContain('nothing to generate from');
  });

  it('generate_ddl writes CREATE statements in the requested or project dialect', async () => {
    const pg = await call('generate_ddl', { tables: ['users', 'orders'] });
    expect(pg.text.split('\n')[0]).toBe('PostgreSQL DDL for 2 tables (generated from the scanned schema: review before running):');
    expect(pg.text).toContain('CREATE TABLE orders (');
    expect(pg.text).not.toContain('CREATE TABLE products');
    const mssql = await call('generate_ddl', { dialect: 'mssql', tables: 'users' });
    expect(mssql.text).toContain('SQL Server DDL for 1 table');
    expect(mssql.text).toContain('IDENTITY');
    expect((await call('generate_ddl', { if_not_exists: true, tables: ['users'] })).text).toContain('CREATE TABLE IF NOT EXISTS users');
    expect((await call('generate_ddl', { dialect: 'oracle' })).isError).toBe(true);
  });

  it('generate_seed returns a few valid rows per table as SQL or JSON', async () => {
    const sql = await call('generate_seed', { tables: ['orders'], rows: 2 });
    expect(sql.text.split('\n')[0]).toBe('Seed data for 2 tables, 4 rows (PostgreSQL INSERT statements):');
    expect(sql.text).toContain('INSERT INTO users');
    expect(sql.text).toContain('INSERT INTO orders');
    expect(sql.text).toBe((await call('generate_seed', { tables: ['orders'], rows: 2 })).text);
    expect((await call('generate_seed', { tables: ['orders'], rows: 2, seed: 7 })).text).not.toBe(sql.text);
    const json = await call('generate_seed', { tables: ['orders'], rows: 1, format: 'json' });
    expect(json.text).toContain('Note: Also seeded a required parent table: users');
    expect(JSON.parse(json.text.slice(json.text.indexOf('```json\n') + 8, json.text.lastIndexOf('\n```')))).toMatchObject({ users: [{ id: 1 }], orders: [{ user_id: 1 }] });
    // Clamped to 20 rows per table, like every other numeric argument.
    expect((await call('generate_seed', { tables: ['users'], rows: 500 })).text.split('\n')[0]).toBe('Seed data for 1 table, 20 rows (PostgreSQL INSERT statements):');
    expect((await call('generate_seed', { rows: 'many' })).isError).toBe(true);
    expect((await call('generate_seed', { dialect: 'sqlite', rows: 1 })).text).toContain('(SQLite INSERT statements)');
  });

  it('cuts generated output at about 40 KB and says so', async () => {
    const big = modelFrom({ 'big.sql': Array.from({ length: 120 }, (_, i) => `CREATE TABLE t${i} (${Array.from({ length: 30 }, (_, c) => `c${c} varchar(200) NOT NULL DEFAULT 'x'`).join(', ')});`).join('\n') });
    const r = await call('generate_ddl', {}, ctx(big));
    expect(r.text.length).toBeLessThan(41_000);
    expect(r.text).toMatch(/\n```\nTruncated: \d+ more characters not shown \(limit 40 KB\)\. Ask for fewer tables to get the rest\.$/);
  });

  it('rescan reports what changed', async () => {
    const after = modelFrom({ 'db/schema.sql': `${SHOP_SQL}CREATE TABLE coupons (id int PRIMARY KEY, code text);\n` });
    const r = await call('rescan', {}, ctx(shopModel(), { rescan: () => after }));
    expect(r.data).toMatchObject({ changed: true, added: ['coupons'], removed: [], modified: [] });
    expect(r.text).toContain('1 table added');
    const same = await call('rescan', {}, ctx(shopModel(), { rescan: async () => shopModel() }));
    expect(same.data.changed).toBe(false);
    expect((await call('rescan')).isError).toBe(true);
  });

  it('turns unexpected failures into isError results', async () => {
    const broken = { ...shopModel(), entities: null } as unknown as SchemaModel;
    const r = await callTool({ model: broken }, 'list_tables', {});
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/^Internal error:/);
  });
});

describe('MCP resources', () => {
  it('lists the static resources and one per table', () => {
    const { resources, nextCursor } = listResources(shopModel());
    expect(nextCursor).toBeUndefined();
    expect(resources.slice(0, 3)).toEqual(MCP_RESOURCES);
    expect(resources.map((r) => r.uri)).toContain('dbnext://tables/audit.events');
    const many = modelFrom({ 'big.sql': Array.from({ length: 250 }, (_, i) => `CREATE TABLE t${i} (id int PRIMARY KEY);`).join('\n') });
    const first = listResources(many);
    expect(first.resources).toHaveLength(200);
    expect(listResources(many, first.nextCursor).resources).toHaveLength(53);
    expect(() => listResources(many, 'x')).toThrow();
  });

  it('reads the schema in every format and single tables', () => {
    const c = ctx();
    expect(JSON.parse(readResource(c, 'dbnext://schema.json')!.text).entities).toHaveLength(5);
    expect(readResource(c, 'dbnext://schema.mermaid')!.text).toMatch(/^erDiagram/);
    expect(readResource(c, 'dbnext://schema.dbml')!.text).toContain('Table users');
    expect(readResource(c, 'dbnext://tables/audit.events')!.text).toContain('audit.events [table]');
    expect(readResource(c, 'dbnext://tables/Order')!.text).toContain('Note: Never delete rows');
    expect(readResource(c, 'dbnext://tables/missing')).toBeUndefined();
    expect(readResource(c, 'dbnext://tables/%E0%A4%A')).toBeUndefined();
    expect(readResource(c, 'file:///etc/passwd')).toBeUndefined();
  });
});
