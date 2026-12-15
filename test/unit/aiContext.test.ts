import { describe, expect, it } from 'vitest';
import {
  buildSchemaContext,
  centralEntities,
  entityRef,
  questionTerms,
  renderEntity,
  scoreEntities,
  selectEntities,
  sqlDialect,
  sqlIdent,
  stem,
} from '../../src/core/aiContext';
import type { SchemaModel } from '../../src/core/model';
import { emptyNotes, withColumnNote, withTableNote } from '../../src/core/notes';
import { modelOf, shopModel } from './aiFixtures';

const shop = shopModel();

function entity(model: SchemaModel, id: string) {
  const e = model.entities.find((x) => x.id === id);
  if (!e) throw new Error(`no entity ${id}`);
  return e;
}

describe('stem', () => {
  it('makes singular, plural and verb forms meet', () => {
    expect(stem('orders')).toBe(stem('order'));
    expect(stem('ordered')).toBe(stem('order'));
    expect(stem('ordering')).toBe(stem('order'));
    expect(stem('shipping')).toBe(stem('ship'));
    expect(stem('shipped')).toBe(stem('ships'));
    expect(stem('categories')).toBe(stem('category'));
    expect(stem('purchases')).toBe(stem('purchased'));
    expect(stem('billing')).toBe(stem('bills'));
    expect(stem('people')).toBe(stem('person'));
    expect(stem('statuses')).toBe(stem('status'));
    expect(stem('Addresses')).toBe(stem('address'));
  });

  it('leaves short words and words with digits alone', () => {
    expect(stem('id')).toBe('id');
    expect(stem('v2s')).toBe('v2s');
    expect(stem('need')).not.toBe('ne');
  });
});

describe('questionTerms', () => {
  it('splits identifiers and drops grammar and generic schema words', () => {
    const q = questionTerms('Show the id of orderItems in the order_items table for each Customer');
    expect(q.terms).toEqual([stem('order'), stem('items'), stem('customer')]);
    expect(q.sequence).toContain(stem('table'));
    expect(q.sequence).not.toContain('the');
  });

  it('returns nothing for an empty or stop-word-only question', () => {
    expect(questionTerms('').terms).toEqual([]);
    expect(questionTerms('what is the id of this?').terms).toEqual([]);
  });
});

describe('relevance', () => {
  it('matches multi-word table names written in any case style, longer names first', () => {
    for (const q of ['order items', 'OrderItem', 'orderItems', 'order_items', 'the Order Items']) {
      const scored = scoreEntities(shop, q);
      expect(scored[0].id, q).toBe('order_items');
      expect(scored.findIndex((s) => s.id === 'orders')).toBeGreaterThan(0);
    }
  });

  it('matches singular and plural forms of table names', () => {
    expect(selectEntities(shop, 'customer').matched[0]).toBe('customers');
    expect(selectEntities(shop, 'Customers').matched[0]).toBe('customers');
    expect(selectEntities(shop, 'which tags exist?').matched[0]).toBe('tags');
  });

  it('matches ORM model names that differ from the table name', () => {
    const m = modelOf({
      'prisma/schema.prisma': `
model Account {
  id    Int    @id
  email String
  @@map("app_users")
}
model Invoice {
  id        Int     @id
  accountId Int
  account   Account @relation(fields: [accountId], references: [id])
}
`,
    });
    expect(selectEntities(m, 'accounts with unpaid invoices').matched.slice(0, 2).sort()).toEqual(['app_users', 'invoice']);
  });

  it('matches columns, enum values and comments, and remembers the matched columns', () => {
    const byColumn = selectEntities(shop, 'products by sku');
    expect(byColumn.matched[0]).toBe('products');
    expect(byColumn.columns.get('products')).toEqual(['sku']);

    const byEnum = selectEntities(shop, 'anything cancelled?');
    expect(byEnum.matched).toEqual(['orders']);
    expect(byEnum.columns.get('orders')).toEqual(['status']);

    expect(selectEntities(shop, 'people who buy').matched).toEqual(['customers']);
  });

  it('adds neighbours after the matches; a join table between two matches outranks an ordinary neighbour', () => {
    const m = modelOf({
      'schema.sql': `
CREATE TABLE users (id int PRIMARY KEY, name text);
CREATE TABLE teams (id int PRIMARY KEY, title text);
CREATE TABLE memberships (user_id int NOT NULL REFERENCES users(id), team_id int NOT NULL REFERENCES teams(id), PRIMARY KEY (user_id, team_id));
CREATE TABLE sessions (id int PRIMARY KEY, user_id int REFERENCES users(id));
CREATE TABLE unrelated (id int PRIMARY KEY);
`,
    });
    const s = selectEntities(m, 'users and teams');
    // Foreign key columns named after a matched table (`user_id`) are weak direct matches.
    expect(s.matched.slice(0, 2).sort()).toEqual(['teams', 'users']);
    expect(s.ids.slice(0, 2).sort()).toEqual(['teams', 'users']);
    expect(s.ids[2]).toBe('memberships');
    expect(s.ids[3]).toBe('sessions');
    expect(s.ids).not.toContain('unrelated');
  });

  it('falls back to the most connected tables when nothing matches', () => {
    const s = selectEntities(shop, 'hello there');
    expect(s.matched).toEqual([]);
    expect(s.ids).toEqual(centralEntities(shop));
    expect(s.ids[0]).toBe('products');
    expect(s.ids).toHaveLength(shop.entities.length);
  });

  it('is deterministic: ties are broken by name', () => {
    const a = scoreEntities(shop, 'orders products tags customers');
    const b = scoreEntities({ ...shop, entities: [...shop.entities].reverse(), relations: [...shop.relations].reverse() }, 'orders products tags customers');
    expect(b.map((x) => x.id)).toEqual(a.map((x) => x.id));
    expect(buildSchemaContext(shop, 'orders').text).toBe(buildSchemaContext(shop, 'orders').text);
  });
});

describe('sqlDialect', () => {
  it('uses the detected relational engine', () => {
    expect(sqlDialect(shop)).toMatchObject({ engine: 'postgresql', label: 'PostgreSQL', relational: true, others: [] });
  });

  it('prefers the relational engine and lists the others', () => {
    const m: SchemaModel = {
      ...shop,
      engines: [
        { id: 'mongodb', label: 'MongoDB', category: 'document', evidence: [] },
        { id: 'mysql', label: 'MySQL', category: 'relational', evidence: [] },
      ],
      entities: shop.entities.map((e) => ({ ...e, engine: undefined })),
    };
    expect(sqlDialect(m)).toMatchObject({ engine: 'mysql', label: 'MySQL', relational: true, others: ['MongoDB'] });
  });

  it('follows the engine of the given entities when there are several', () => {
    const m: SchemaModel = {
      ...shop,
      engines: [
        { id: 'postgresql', label: 'PostgreSQL', category: 'relational', evidence: [] },
        { id: 'sqlite', label: 'SQLite', category: 'relational', evidence: [] },
      ],
      entities: shop.entities.map((e) => ({ ...e, engine: e.id === 'audit_log' ? 'sqlite' : 'postgresql' })),
    };
    expect(sqlDialect(m).label).toBe('PostgreSQL');
    expect(sqlDialect(m, ['audit_log']).label).toBe('SQLite');
  });

  it('reports document stores and unknown engines', () => {
    const mongo: SchemaModel = { ...shop, engines: [{ id: 'mongodb', label: 'MongoDB', category: 'document', evidence: [] }], entities: [] };
    expect(sqlDialect(mongo)).toMatchObject({ engine: 'mongodb', relational: false });
    expect(sqlDialect({ entities: [], engines: [] })).toEqual({ label: 'standard SQL', relational: true, others: [] });
  });
});

describe('rendering', () => {
  it('quotes identifiers only when needed', () => {
    expect(sqlIdent('users')).toBe('users');
    expect(sqlIdent('order items')).toBe('"order items"');
    expect(sqlIdent('we"ird')).toBe('"we""ird"');
    expect(entityRef({ name: 'invoices', schema: 'billing' })).toBe('billing.invoices');
  });

  it('renders keys, nullability, defaults, enum values, indexes and the definition site', () => {
    const text = renderEntity(shop, entity(shop, 'orders'));
    expect(text).toBe(
      [
        'TABLE orders',
        '  -- defined in db/schema.sql:10',
        '  id serial PK GENERATED',
        '  customer_id integer NOT NULL FK -> customers.id',
        "  status order_status NOT NULL DEFAULT 'pending' ENUM('pending', 'paid', 'shipped', 'cancelled')",
        '  placed_at timestamptz NOT NULL',
        '  total numeric(10,2) NOT NULL',
        '  INDEX idx_orders_placed (placed_at)',
      ].join('\n'),
    );
    expect(renderEntity(shop, entity(shop, 'customers'), { locations: false })).toContain('TABLE customers\n  -- People who buy things\n');
  });

  it('renders compactly with key and kept columns only', () => {
    const text = renderEntity(shop, entity(shop, 'orders'), {}, 'compact', ['total']);
    expect(text).toContain('customer_id integer NOT NULL FK -> customers.id');
    expect(text).toContain('total numeric(10,2) NOT NULL');
    expect(text).not.toContain('placed_at');
    expect(text).toContain('-- … 2 more columns not shown');
    expect(text).not.toContain('INDEX');
  });

  it('includes user notes and marks inferred relations', () => {
    const m = modelOf({ 'schema.sql': 'CREATE TABLE users (id int PRIMARY KEY);\nCREATE TABLE posts (id int PRIMARY KEY, user_id int);' });
    const notes = withColumnNote(withTableNote(emptyNotes(), 'posts', 'Blog posts'), 'posts', 'user_id', 'author');
    const ctx = buildSchemaContext(m, 'posts', { notes });
    expect(ctx.text).toContain('-- note: Blog posts');
    expect(ctx.text).toMatch(/user_id int FK -> users\.id \(inferred\) -- note: author/);
    expect(ctx.text).toContain('posts.user_id = users.id -- many-to-one, inferred from naming, not declared');
  });
});

describe('buildSchemaContext', () => {
  it('renders a header, the relevant tables and their join conditions', () => {
    const ctx = buildSchemaContext(shop, 'total spent per customer');
    expect(ctx.matched[0]).toBe('customers');
    expect(ctx.entityIds[0]).toBe('customers');
    expect(ctx.text.startsWith('-- Schema of shop: 7 tables · 6 relations · 1 enum\n-- Database: PostgreSQL\n')).toBe(true);
    expect(ctx.text).toContain('-- Relations (join conditions; use only these to join):');
    expect(ctx.text).toContain('orders.customer_id = customers.id -- many-to-one, FK, ON DELETE CASCADE');
    expect(ctx.entityIds).not.toContain('tags');
    expect(buildSchemaContext(shop, 'products and tags').text).toContain(
      'products <-> tags via product_tags (join through its foreign keys) -- many-to-many, FK',
    );
  });

  it('only lists relations whose ends are all included', () => {
    const ctx = buildSchemaContext(shop, 'customers', { maxEntities: 2 });
    expect(ctx.entityIds).toEqual(['customers', 'orders']);
    expect(ctx.omitted).toBe(1); // order_items, a neighbour of orders (which has customer_id)
    const relSection = ctx.text.split('-- Relations')[1];
    expect(relSection.trim().split('\n').slice(1)).toEqual(['orders.customer_id = customers.id -- many-to-one, FK, ON DELETE CASCADE']);
  });

  it('puts focus entities first', () => {
    const ctx = buildSchemaContext(shop, 'customers', { focus: ['audit_log'] });
    expect(ctx.entityIds[0]).toBe('audit_log');
    expect(ctx.text.indexOf('TABLE audit_log')).toBeLessThan(ctx.text.indexOf('TABLE customers'));
  });

  it('hides definition sites when asked', () => {
    expect(buildSchemaContext(shop, 'orders', { locations: false }).text).not.toContain('defined in');
  });

  it('never exceeds the budget and never cuts a table in half', () => {
    const full = buildSchemaContext(shop, 'which customers ordered products tagged sale', { budget: 100_000 });
    const question = 'which customers ordered products tagged sale';
    const keep = selectEntities(shop, question).columns;
    for (let budget = 0; budget <= full.text.length + 50; budget += 23) {
      const ctx = buildSchemaContext(shop, question, { budget });
      expect(ctx.text.length).toBeLessThanOrEqual(budget);
      for (const id of ctx.entityIds) {
        const e = entity(shop, id);
        const block = ctx.compacted.includes(id) ? renderEntity(shop, e, {}, 'compact', keep.get(id) ?? []) : renderEntity(shop, e);
        expect(`${ctx.text}\n`, `budget ${budget}, ${id}`).toContain(`${block}\n`);
      }
      // Every TABLE header in the text belongs to an included entity.
      const headers = [...ctx.text.matchAll(/^TABLE (\S+)/gm)].map((m) => m[1]);
      expect(headers).toEqual(ctx.entityIds.map((id) => entity(shop, id).name));
      // Relation lines only mention included tables.
      for (const line of ctx.text.split('-- Relations')[1]?.split('\n').slice(1) ?? []) {
        const names = [...line.replace(/--.*$/, '').matchAll(/([a-z_]+)\./g)].map((m) => m[1]);
        for (const n of names) expect(ctx.entityIds).toContain(n);
      }
    }
  });

  it('compacts a table that does not fit before dropping it', () => {
    const full = buildSchemaContext(shop, 'orders', { maxEntities: 1, budget: 10_000 });
    const tight = buildSchemaContext(shop, 'orders', { maxEntities: 1, budget: full.text.length - 1 });
    expect(tight.entityIds).toEqual(['orders']);
    expect(tight.compacted).toEqual(['orders']);
    expect(tight.text).toContain('more columns not shown');
  });

  it('counts relevant tables left out', () => {
    const ctx = buildSchemaContext(shop, 'order items', { budget: 600 });
    expect(ctx.entityIds.length).toBeGreaterThan(0);
    expect(ctx.entityIds.length + ctx.omitted).toBe(selectEntities(shop, 'order items').ids.length);
  });

  it('returns no text when even the header does not fit', () => {
    const ctx = buildSchemaContext(shop, 'orders', { budget: 20 });
    expect(ctx).toEqual({ text: '', entityIds: [], matched: [], compacted: [], omitted: selectEntities(shop, 'orders').ids.length });
  });

  it('handles an empty schema', () => {
    const empty: SchemaModel = { ...shop, entities: [], relations: [], enums: [], engines: [] };
    const ctx = buildSchemaContext(empty, 'anything');
    expect(ctx.entityIds).toEqual([]);
    expect(ctx.matched).toEqual([]);
    expect(ctx.omitted).toBe(0);
    expect(ctx.text).toContain('Showing 0 of 0 entities');
    expect(ctx.text).not.toContain('-- Relations');
  });

  it('quotes names that need it and renders external placeholders and schemas', () => {
    const m = modelOf({
      'schema.sql': `
CREATE TABLE billing."Invoice Lines" (id int PRIMARY KEY, account_id int REFERENCES auth.accounts(id));
`,
    });
    const ctx = buildSchemaContext(m, 'invoice lines');
    expect(ctx.text).toContain('TABLE billing."Invoice Lines"');
    expect(ctx.text).toContain('external: referenced but not defined in the scanned files');
    expect(ctx.text).toContain('billing."Invoice Lines".account_id = auth.accounts.id');
  });
});
