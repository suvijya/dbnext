import { describe, expect, it } from 'vitest';
import type { Column, Entity, Relation, SchemaModel } from '../../src/core/model';
import {
  alternativePaths,
  connectTables,
  defaultDialect,
  deleteAction,
  describeStep,
  findJoinPath,
  impactOf,
  quoteIdentifier,
  toSelectSql,
  type JoinTree,
} from '../../src/core/joinPath';

// ── Fixture builders ─────────────────────────────────────────────────────────────────────────

const col = (name: string, extra: Partial<Column> = {}): Column => ({ name, type: 'int', nullable: false, primaryKey: false, unique: false, ...extra });
const pk = (name = 'id') => col(name, { primaryKey: true });
const fk = (name: string, entity: string, extra: Partial<Column> = {}): Column => col(name, { references: { entity, column: 'id' }, ...extra });

const ent = (id: string, columns: Column[], extra: Partial<Entity> = {}): Entity => ({
  id,
  name: id,
  kind: 'table',
  modelNames: [],
  columns,
  indexes: [],
  sources: ['sql'],
  files: ['schema.sql'],
  ...extra,
});

const rel = (id: string, from: string, fromColumns: string[], to: string, extra: Partial<Relation> = {}): Relation => ({
  id,
  from,
  fromColumns,
  to,
  toColumns: ['id'],
  cardinality: 'many-to-one',
  kind: 'foreign-key',
  optional: false,
  sources: ['sql'],
  ...extra,
});

type Model = Pick<SchemaModel, 'entities' | 'relations'>;

/** A 12-table shop: the main fixture. */
const shop: Model = {
  entities: [
    ent('users', [pk(), col('email', { type: 'text' }), col('name', { type: 'text' }), col('created_at')]),
    ent('addresses', [pk(), fk('user_id', 'users'), col('city', { type: 'text' })]),
    ent('orders', [pk(), fk('user_id', 'users'), fk('billing_address_id', 'addresses', { nullable: true }), fk('shipping_address_id', 'addresses', { nullable: true }), col('status'), col('total')]),
    ent('order_items', [pk(), fk('order_id', 'orders'), fk('product_id', 'products'), col('quantity')]),
    ent('products', [pk(), col('name'), col('sku'), fk('category_id', 'categories', { nullable: true })]),
    ent('categories', [pk(), col('name'), fk('parent_id', 'categories', { nullable: true })]),
    ent('product_tags', [fk('product_id', 'products', { primaryKey: true }), fk('tag_id', 'tags', { primaryKey: true })], { joinTable: true }),
    ent('tags', [pk(), col('label')]),
    ent('reviews', [pk(), fk('user_id', 'users'), col('product_id', { references: { entity: 'products', column: 'id', inferred: true } }), col('rating')]),
    ent('payments', [pk(), fk('order_id', 'orders'), col('amount')]),
    ent('shipments', [pk(), col('order_id'), col('tracking_code')]),
    ent('audit_logs', [pk(), fk('actor_id', 'users', { nullable: true }), col('action')]),
  ],
  relations: [
    rel('addr_user', 'addresses', ['user_id'], 'users', { onDelete: 'CASCADE' }),
    rel('order_user', 'orders', ['user_id'], 'users', { onDelete: 'RESTRICT' }),
    rel('order_bill', 'orders', ['billing_address_id'], 'addresses', { optional: true, onDelete: 'SET NULL' }),
    rel('order_ship', 'orders', ['shipping_address_id'], 'addresses', { optional: true, onDelete: 'SET NULL' }),
    rel('item_order', 'order_items', ['order_id'], 'orders', { onDelete: 'CASCADE' }),
    rel('item_product', 'order_items', ['product_id'], 'products', { onDelete: 'RESTRICT' }),
    rel('product_cat', 'products', ['category_id'], 'categories', { optional: true, onDelete: 'SET NULL' }),
    rel('cat_parent', 'categories', ['parent_id'], 'categories', { optional: true, onDelete: 'CASCADE' }),
    rel('pt_product', 'product_tags', ['product_id'], 'products', { onDelete: 'CASCADE' }),
    rel('pt_tag', 'product_tags', ['tag_id'], 'tags', { onDelete: 'CASCADE' }),
    rel('product_tags_m2m', 'products', ['id'], 'tags', { cardinality: 'many-to-many', through: 'product_tags', throughName: 'product_tags', optional: true }),
    rel('review_user', 'reviews', ['user_id'], 'users', { onDelete: 'CASCADE' }),
    rel('review_product', 'reviews', ['product_id'], 'products', { kind: 'inferred' }),
    rel('payment_order', 'payments', ['order_id'], 'orders', { onDelete: 'NO ACTION' }),
    rel('shipment_order', 'shipments', ['order_id'], 'orders', { kind: 'orm' }),
    rel('audit_user', 'audit_logs', ['actor_id'], 'users', { optional: true, onDelete: 'SET NULL' }),
  ],
};

const name = (id: string) => id;

// ── Paths ────────────────────────────────────────────────────────────────────────────────────

describe('findJoinPath', () => {
  it('finds the cheapest chain of foreign keys and records each step direction and columns', () => {
    const p = findJoinPath(shop, 'orders', 'categories')!;
    expect(p.tables).toEqual(['orders', 'order_items', 'products', 'categories']);
    expect(p.weight).toBe(6);
    expect(p.steps.map((s) => [s.from, s.to, s.direction, s.fromColumns, s.toColumns, s.relationId])).toEqual([
      ['orders', 'order_items', 'backward', ['id'], ['order_id'], 'item_order'],
      ['order_items', 'products', 'forward', ['product_id'], ['id'], 'item_product'],
      ['products', 'categories', 'forward', ['category_id'], ['id'], 'product_cat'],
    ]);
    expect(p.steps[2].optional).toBe(true);
    expect(describeStep(p.steps[0], name)).toBe('order_items.order_id -> orders.id');
  });

  it('returns a trivial path for the same table and undefined for unknown ids', () => {
    expect(findJoinPath(shop, 'users', 'users')).toEqual({ tables: ['users'], steps: [], weight: 0 });
    expect(findJoinPath(shop, 'users', 'nope')).toBeUndefined();
  });

  it('prefers two declared foreign keys over one inferred relation, but not three', () => {
    const m: Model = {
      entities: ['a', 'b', 'c', 'd', 'x'].map((id) => ent(id, [pk(), col(`${id}_ref`)])),
      relations: [
        rel('a_c_inferred', 'a', ['a_ref'], 'c', { kind: 'inferred' }),
        rel('a_b', 'a', ['a_ref'], 'b'),
        rel('b_c', 'b', ['b_ref'], 'c'),
        rel('a_x_inferred', 'a', ['a_ref'], 'x', { kind: 'inferred' }),
        rel('a_d', 'a', ['a_ref'], 'd'),
        rel('d_b2', 'd', ['d_ref'], 'b', { id: 'd_b2' }),
      ],
    };
    expect(findJoinPath(m, 'a', 'c')!.tables).toEqual(['a', 'b', 'c']);
    m.relations.push(rel('b_x', 'b', ['b_ref'], 'c'), rel('c_x', 'c', ['c_ref'], 'x'));
    // a -> b -> c -> x costs 6 > 5 for the inferred a -> x.
    expect(findJoinPath(m, 'a', 'x')!.steps.map((s) => s.relationId)).toEqual(['a_x_inferred']);
  });

  it('breaks weight ties with fewer joins', () => {
    const m: Model = {
      entities: ['a', 'b', 'c'].map((id) => ent(id, [pk(), col('ref')])),
      relations: [rel('a_b', 'a', ['ref'], 'b'), rel('b_c_orm', 'b', ['ref'], 'c', { kind: 'orm' }), rel('a_c_inferred', 'a', ['ref'], 'c', { kind: 'inferred' })],
    };
    // a -> b -> c: 2 + 3 = 5 in two joins; a -> c inferred: 5 in one join.
    expect(findJoinPath(m, 'a', 'c')!.tables).toEqual(['a', 'c']);
  });

  it('honours excludeKinds and avoid', () => {
    const p = findJoinPath(shop, 'reviews', 'products', { excludeKinds: ['inferred'] })!;
    expect(p.tables).toEqual(['reviews', 'users', 'orders', 'order_items', 'products']);
    expect(findJoinPath(shop, 'orders', 'products', { avoid: ['order_items'] })!.tables).toEqual(['orders', 'users', 'reviews', 'products']);
  });

  it('never routes through external placeholders, but they can be endpoints', () => {
    const m: Model = {
      entities: [ent('posts', [pk(), fk('author_id', 'auth_user')]), ent('comments', [pk(), fk('author_id', 'auth_user')]), ent('auth_user', [pk()], { external: true })],
      relations: [rel('p', 'posts', ['author_id'], 'auth_user'), rel('c', 'comments', ['author_id'], 'auth_user')],
    };
    expect(findJoinPath(m, 'posts', 'comments')).toBeUndefined();
    expect(findJoinPath(m, 'posts', 'auth_user')!.tables).toEqual(['posts', 'auth_user']);
    expect(findJoinPath(m, 'auth_user', 'comments')!.tables).toEqual(['auth_user', 'comments']);
  });

  it('returns undefined for tables that are not connected', () => {
    const m: Model = { entities: [...shop.entities, ent('island', [pk()])], relations: shop.relations };
    expect(findJoinPath(m, 'users', 'island')).toBeUndefined();
    expect(alternativePaths(m, 'users', 'island')).toEqual([]);
  });
});

describe('many-to-many expansion', () => {
  it('walks through the join table using its own foreign keys (no duplicate m2m edge)', () => {
    const p = findJoinPath(shop, 'products', 'tags')!;
    expect(p.tables).toEqual(['products', 'product_tags', 'tags']);
    expect(p.steps.map((s) => s.relationId)).toEqual(['pt_product', 'pt_tag']);
    expect(alternativePaths(shop, 'products', 'tags', 5)).toHaveLength(1);
  });

  it('synthesises the legs of a join table that has no relations of its own (Prisma implicit m2m)', () => {
    const m: Model = {
      entities: [
        ent('Post', [pk(), col('title')], { modelNames: ['Post'] }),
        ent('Category', [pk(), col('name')], { modelNames: ['Category'] }),
        ent('_CategoryToPost', [col('A'), col('B')], { joinTable: true }),
      ],
      relations: [rel('m2m', 'Post', [], 'Category', { cardinality: 'many-to-many', through: '_CategoryToPost', throughName: '_CategoryToPost', kind: 'orm', toColumns: [] })],
    };
    const p = findJoinPath(m, 'Post', 'Category')!;
    expect(p.tables).toEqual(['Post', '_CategoryToPost', 'Category']);
    expect(p.steps.map((s) => [s.fromColumns, s.toColumns, s.manyToMany, s.guessed])).toEqual([
      [['id'], ['B'], 'm2m', undefined],
      [['A'], ['id'], 'm2m', undefined],
    ]);
    const sql = toSelectSql(p, m, { dialect: 'postgresql', limit: 0 });
    expect(sql).toContain('  -- _CategoryToPost.B -> Post.id (ORM association, many-to-many)\n  JOIN "_CategoryToPost" AS ctp ON ctp."B" = p.id');
    expect(sql).toContain('JOIN "Category" AS c ON c.id = ctp."A";');
  });

  it('keeps a many-to-many without a join table entity as one step and joins through the declared table name', () => {
    const m: Model = {
      entities: [ent('students', [pk(), col('name')]), ent('courses', [pk(), col('title')])],
      relations: [rel('enrol', 'students', [], 'courses', { cardinality: 'many-to-many', throughName: 'enrollments', kind: 'orm', toColumns: [] })],
    };
    const p = findJoinPath(m, 'courses', 'students')!;
    expect(p.tables).toEqual(['courses', 'students']);
    expect(p.steps[0].hiddenJoinTable).toEqual({ name: 'enrollments', fromColumns: ['course_id'], toColumns: ['student_id'] });
    expect(toSelectSql(p, m, { dialect: 'sqlite', limit: 0 })).toBe(
      [
        '-- courses -> students',
        '-- Generated by DBNext from the schema in your code: review the join conditions before running.',
        'SELECT',
        '  c.id AS course_id,',
        '  c.title,',
        '  s.id AS student_id,',
        '  s.name',
        'FROM courses AS c',
        '  -- courses <-> students via enrollments (ORM association, many-to-many, join table not in the model, columns guessed)',
        '  JOIN enrollments AS e ON e.course_id = c.id',
        '  JOIN students AS s ON s.id = e.student_id;',
      ].join('\n'),
    );
  });
});

describe('alternativePaths', () => {
  it('lists the k cheapest simple paths, best first', () => {
    const ps = alternativePaths(shop, 'users', 'products', 3);
    expect(ps.map((p) => p.tables)).toEqual([
      ['users', 'orders', 'order_items', 'products'],
      ['users', 'reviews', 'products'],
      ['users', 'addresses', 'orders', 'order_items', 'products'],
    ]);
    expect(ps.map((p) => p.weight)).toEqual([6, 7, 8]);
    for (const p of ps) expect(new Set(p.tables).size).toBe(p.tables.length);
  });

  it('treats parallel relations between the same tables as different paths', () => {
    const ps = alternativePaths(shop, 'orders', 'addresses', 3);
    expect(ps.map((p) => p.steps.map((s) => s.relationId))).toEqual([['order_bill'], ['order_ship'], ['order_user', 'addr_user']]);
  });

  it('returns fewer paths when fewer exist', () => {
    expect(alternativePaths(shop, 'tags', 'product_tags', 3)).toHaveLength(1);
  });
});

// ── Trees ────────────────────────────────────────────────────────────────────────────────────

function assertJoinOrder(t: JoinTree): void {
  const seen = new Set([t.tables[0]]);
  for (const s of t.steps) {
    expect(seen.has(s.from)).toBe(true);
    expect(seen.has(s.to)).toBe(false);
    seen.add(s.to);
  }
  expect([...seen]).toEqual(t.tables);
}

describe('connectTables', () => {
  it('connects three tables with a small tree in a valid join order', () => {
    const t = connectTables(shop, ['users', 'categories', 'tags'])!;
    assertJoinOrder(t);
    expect(t.unreachable).toEqual([]);
    expect(new Set(t.tables)).toEqual(new Set(['users', 'orders', 'order_items', 'products', 'categories', 'product_tags', 'tags']));
    expect(t.steps).toHaveLength(6);
  });

  it('reports tables that cannot be connected and still joins the rest', () => {
    const m: Model = { entities: [...shop.entities, ent('island', [pk()])], relations: shop.relations };
    const t = connectTables(m, ['island', 'orders', 'payments'])!;
    expect(t.tables).toEqual(['orders', 'payments']);
    expect(t.unreachable).toEqual(['island']);
    expect(toSelectSql(t, m, { dialect: 'postgresql' })).toContain('-- Not connected by any relation (left out): island');
  });

  it('handles one table and unknown ids', () => {
    expect(connectTables(shop, ['users'])).toMatchObject({ tables: ['users'], steps: [], unreachable: [] });
    expect(connectTables(shop, ['nope'])).toBeUndefined();
  });
});

// ── SQL ──────────────────────────────────────────────────────────────────────────────────────

describe('toSelectSql', () => {
  const path = findJoinPath(shop, 'orders', 'categories')!;

  it('writes PostgreSQL with aliases, descriptive columns, LEFT JOIN on a nullable key and one comment per join', () => {
    expect(toSelectSql(path, shop, { dialect: 'postgresql' })).toBe(
      [
        '-- orders -> order_items -> products -> categories',
        '-- Generated by DBNext from the schema in your code: review the join conditions before running.',
        'SELECT',
        '  o.id AS order_id,',
        '  o.status,',
        '  o.total,',
        '  oi.id AS order_item_id,',
        '  oi.quantity,',
        '  p.id AS product_id,',
        '  p.name AS product_name,',
        '  p.sku,',
        '  c.id AS category_id,',
        '  c.name AS category_name',
        'FROM orders AS o',
        '  -- order_items.order_id -> orders.id (foreign key)',
        '  JOIN order_items AS oi ON oi.order_id = o.id',
        '  -- order_items.product_id -> products.id (foreign key)',
        '  JOIN products AS p ON p.id = oi.product_id',
        '  -- products.category_id -> categories.id (foreign key, optional)',
        '  LEFT JOIN categories AS c ON c.id = p.category_id',
        'LIMIT 100;',
      ].join('\n'),
    );
  });

  it('writes SQL Server with TOP and MySQL / SQLite with LIMIT', () => {
    const ss = toSelectSql(path, shop, { dialect: 'sqlserver', limit: 25 });
    expect(ss.split('\n')[2]).toBe('SELECT TOP (25)');
    expect(ss.endsWith('LEFT JOIN categories AS c ON c.id = p.category_id;')).toBe(true);
    expect(toSelectSql(path, shop, { dialect: 'mysql' }).endsWith('\nLIMIT 100;')).toBe(true);
    expect(toSelectSql(path, shop, { dialect: 'sqlite', limit: 0 }).endsWith('c.id = p.category_id;')).toBe(true);
  });

  it('marks inferred relations and keeps LEFT JOIN below a LEFT JOIN', () => {
    const m: Model = {
      entities: [ent('invoices', [pk(), col('customer_id', { nullable: true })]), ent('customers', [pk(), col('name'), fk('region_id', 'regions')]), ent('regions', [pk(), col('code')])],
      relations: [rel('inv_cust', 'invoices', ['customer_id'], 'customers', { kind: 'inferred', optional: true }), rel('cust_region', 'customers', ['region_id'], 'regions')],
    };
    const sql = toSelectSql(findJoinPath(m, 'invoices', 'regions')!, m, { dialect: 'postgresql' });
    expect(sql).toContain('  -- invoices.customer_id -> customers.id (inferred, optional)\n  LEFT JOIN customers AS c ON c.id = i.customer_id');
    expect(sql).toContain('  LEFT JOIN regions AS r ON r.id = c.region_id');
  });

  it('joins composite keys with AND', () => {
    const m: Model = {
      entities: [
        ent('customers', [pk('tenant_id'), pk('id'), col('name')]),
        ent('invoices', [pk(), col('tenant_id'), col('customer_id'), col('total')]),
      ],
      relations: [rel('inv_cust', 'invoices', ['tenant_id', 'customer_id'], 'customers', { toColumns: ['tenant_id', 'id'] })],
    };
    const p = findJoinPath(m, 'customers', 'invoices')!;
    expect(describeStep(p.steps[0], name)).toBe('invoices.(tenant_id, customer_id) -> customers.(tenant_id, id)');
    expect(toSelectSql(p, m, { dialect: 'mysql', limit: 0 })).toContain(
      '  JOIN invoices AS i ON i.tenant_id = c.tenant_id\n    AND i.customer_id = c.id;',
    );
  });

  it('quotes identifiers only when the dialect needs it', () => {
    expect(quoteIdentifier('users', 'postgresql')).toBe('users');
    expect(quoteIdentifier('order', 'postgresql')).toBe('"order"');
    expect(quoteIdentifier('user', 'postgresql')).toBe('"user"');
    expect(quoteIdentifier('UserAccount', 'postgresql')).toBe('"UserAccount"');
    expect(quoteIdentifier('UserAccount', 'mysql')).toBe('UserAccount');
    expect(quoteIdentifier('order', 'mysql')).toBe('`order`');
    expect(quoteIdentifier('user', 'mysql')).toBe('user');
    expect(quoteIdentifier('key', 'mysql')).toBe('`key`');
    expect(quoteIdentifier('order', 'sqlserver')).toBe('[order]');
    expect(quoteIdentifier('user', 'sqlserver')).toBe('[user]');
    expect(quoteIdentifier('user', 'sqlite')).toBe('user');
    expect(quoteIdentifier('my table', 'sqlite')).toBe('"my table"');
    expect(quoteIdentifier('a"b', 'postgresql')).toBe('"a""b"');
    expect(quoteIdentifier('a`b', 'mysql')).toBe('`a``b`');
    expect(quoteIdentifier('a]b', 'sqlserver')).toBe('[a]]b]');
  });

  it('quotes reserved and mixed-case table / column names, qualifies schemas and keeps aliases unique', () => {
    const m: Model = {
      entities: [
        ent('order', [pk(), col('Status')]),
        ent('auth.UserAccount', [pk(), col('email')], { name: 'UserAccount', schema: 'auth' }),
        ent('categories', [pk(), col('name')]),
        ent('customers', [pk(), fk('order_id', 'order'), fk('category_id', 'categories'), fk('account_id', 'auth.UserAccount')]),
      ],
      relations: [
        rel('c_o', 'customers', ['order_id'], 'order'),
        rel('c_c', 'customers', ['category_id'], 'categories'),
        rel('c_a', 'customers', ['account_id'], 'auth.UserAccount'),
      ],
    };
    const t = connectTables(m, ['categories', 'customers', 'order', 'auth.UserAccount'])!;
    const pg = toSelectSql(t, m, { dialect: 'postgresql', limit: 0 });
    expect(pg).toContain('FROM categories AS c');
    expect(pg).toContain('JOIN customers AS cu ON cu.category_id = c.id');
    expect(pg).toContain('JOIN "order" AS o ON o.id = cu.order_id');
    expect(pg).toContain('JOIN auth."UserAccount" AS ua ON ua.id = cu.account_id');
    expect(pg).toContain('  o."Status",');
    const ss = toSelectSql(t, m, { dialect: 'sqlserver', limit: 0 });
    expect(ss).toContain('JOIN [order] AS o ON o.id = cu.order_id');
    expect(ss).toContain('JOIN auth.UserAccount AS ua');
    expect(ss).toContain('  o.Status,');
  });

  it('avoids reserved words as aliases', () => {
    const m: Model = {
      entities: [ent('order_notes', [pk()]), ent('item_sets', [pk(), fk('note_id', 'order_notes')])],
      relations: [rel('r', 'item_sets', ['note_id'], 'order_notes')],
    };
    const sql = toSelectSql(findJoinPath(m, 'order_notes', 'item_sets')!, m, { dialect: 'postgresql' });
    expect(sql).toContain('FROM order_notes AS o');
    expect(sql).toContain('JOIN item_sets AS i ON i.note_id = o.id');
  });

  it('selects alias.* for tables without known columns and keeps comments on one line', () => {
    const m: Model = {
      entities: [ent('a\nb', []), ent('c', [pk()])],
      relations: [rel('r', 'c', ['a_id'], 'a\nb', { toColumns: ['id'] })],
    };
    const sql = toSelectSql(findJoinPath(m, 'c', 'a\nb')!, m, { dialect: 'postgresql', limit: 0 });
    expect(sql).toContain('  ab.*');
    expect(sql).toContain('-- c -> a b');
    expect(sql).toContain('JOIN "a\nb" AS ab ON ab.id = c.a_id;');
  });
});

describe('defaultDialect', () => {
  const eng = (id: string) => ({ id, label: id, category: 'relational', evidence: [] }) as unknown as SchemaModel['engines'][number];
  it('follows the detected engines', () => {
    expect(defaultDialect({ engines: [], entities: [] })).toBe('postgresql');
    expect(defaultDialect({ engines: [eng('redis'), eng('mariadb')], entities: [] })).toBe('mysql');
    expect(defaultDialect({ engines: [eng('sqlserver')], entities: [] })).toBe('sqlserver');
    expect(defaultDialect({ engines: [], entities: [ent('x', [], { engine: 'sqlite' })] })).toBe('sqlite');
  });
});

// ── Impact ───────────────────────────────────────────────────────────────────────────────────

describe('deleteAction', () => {
  it('normalises ON DELETE spellings across SQL and ORMs', () => {
    const cases: [string | undefined, string][] = [
      ['CASCADE', 'cascade'],
      ['models.CASCADE', 'cascade'],
      [':delete_all', 'cascade'],
      ['destroy', 'cascade'],
      ['DeleteBehavior.ClientCascade', 'cascade'],
      ['SET NULL', 'set null'],
      ['SetNull', 'set null'],
      ['nullify', 'set null'],
      ['DeleteBehavior.ClientSetNull', 'set null'],
      ['set_default', 'set default'],
      ['RESTRICT', 'restrict'],
      ['models.PROTECT', 'restrict'],
      ['restrict_with_exception', 'restrict'],
      ['NO ACTION', 'no action'],
      ['NoAction', 'no action'],
      ['DO_NOTHING', 'no action'],
      [undefined, 'unknown'],
      ['weird', 'unknown'],
    ];
    for (const [input, out] of cases) expect([input, deleteAction(input)]).toEqual([input, out]);
  });
});

describe('impactOf', () => {
  it('layers dependents by distance and stops effects at rows that survive', () => {
    const im = impactOf(shop, 'users');
    expect(im.layers.map((l) => l.map((n) => `${n.id}:${n.effect}`))).toEqual([
      ['orders:blocked', 'addresses:cascade', 'reviews:cascade', 'audit_logs:set null'],
      ['order_items:indirect', 'payments:indirect', 'shipments:indirect'],
    ]);
    expect(im.counts).toEqual({ cascade: 2, 'set null': 1, 'set default': 0, blocked: 1, unknown: 0, indirect: 3 });
    expect(im.summary).toBe(
      'Deleting a row in users cascades to 2 tables, is blocked by 1 (RESTRICT), sets NULL in 1. 3 more tables reference it only through rows that survive.',
    );
    const orders = im.nodes.find((n) => n.id === 'orders')!;
    expect(orders.via.map((e) => [e.relationId, e.action])).toEqual([['order_user', 'restrict']]);
  });

  it('reports cascade, NO ACTION and undeclared actions', () => {
    const im = impactOf(shop, 'orders');
    expect(im.nodes.map((n) => `${n.id}:${n.effect}:${n.distance}`)).toEqual(['payments:blocked:1', 'order_items:cascade:1', 'shipments:unknown:1']);
    expect(im.summary).toBe('Deleting a row in orders cascades to 1 table, is blocked by 1 (NO ACTION), has no declared ON DELETE for 1.');
  });

  it('propagates through cascades into deeper layers and handles self references', () => {
    const im = impactOf(shop, 'categories');
    expect(im.selfReferences.map((e) => e.relationId)).toEqual(['cat_parent']);
    expect(im.nodes.map((n) => `${n.id}:${n.effect}`)).toEqual(['products:set null', 'order_items:indirect', 'product_tags:indirect', 'reviews:indirect']);
    expect(im.summary).toBe(
      'Deleting a row in categories sets NULL in 1. 3 more tables reference it only through rows that survive. categories.parent_id references categories itself (CASCADE).',
    );
    const cascade: Model = {
      entities: [ent('a', [pk()]), ent('b', [pk()]), ent('c', [pk()])],
      relations: [rel('b_a', 'b', ['a_id'], 'a', { onDelete: 'CASCADE' }), rel('c_b', 'c', ['b_id'], 'b', { onDelete: 'SET NULL' })],
    };
    expect(impactOf(cascade, 'a').nodes.map((n) => `${n.id}:${n.effect}:${n.distance}`)).toEqual(['b:cascade:1', 'c:set null:2']);
  });

  it('terminates on reference cycles and keeps every edge of the cycle', () => {
    const m: Model = {
      entities: [ent('a', [pk()]), ent('b', [pk()]), ent('c', [pk()])],
      relations: [
        rel('b_a', 'b', ['a_id'], 'a', { onDelete: 'CASCADE' }),
        rel('c_b', 'c', ['b_id'], 'b', { onDelete: 'CASCADE' }),
        rel('a_c', 'a', ['c_id'], 'c', { onDelete: 'CASCADE' }),
      ],
    };
    const im = impactOf(m, 'a');
    expect(im.nodes.map((n) => `${n.id}:${n.effect}:${n.distance}`)).toEqual(['b:cascade:1', 'c:cascade:2']);
    expect(im.edges.map((e) => e.relationId).sort()).toEqual(['a_c', 'b_a', 'c_b']);
    expect(im.summary).toBe('Deleting a row in a cascades to 2 tables.');
  });

  it('marks tables reached through an undeclared action as unknown and the blocking ones as blocked', () => {
    const m: Model = {
      entities: ['root', 'm', 'n', 'o', 'p'].map((id) => ent(id, [pk()])),
      relations: [
        rel('m_root', 'm', ['root_id'], 'root', { kind: 'orm' }),
        rel('n_m', 'n', ['m_id'], 'm', { onDelete: 'CASCADE' }),
        rel('o_root', 'o', ['root_id'], 'root', { onDelete: 'CASCADE' }),
        rel('p_o', 'p', ['o_id'], 'o', { onDelete: 'RESTRICT' }),
        rel('p_root', 'p', ['root_id'], 'root', { onDelete: 'NO ACTION' }),
      ],
    };
    const im = impactOf(m, 'root');
    expect(im.nodes.map((n) => `${n.id}:${n.effect}:${n.distance}`)).toEqual(['p:blocked:1', 'o:cascade:1', 'm:unknown:1', 'n:unknown:2']);
    expect(im.summary).toBe('Deleting a row in root cascades to 1 table, is blocked by 1 (RESTRICT / NO ACTION), has no declared ON DELETE for 2.');
  });

  it('expands many-to-many links through join tables without relations, and notes hidden ones', () => {
    const m: Model = {
      entities: [ent('posts', [pk()]), ent('tags', [pk()]), ent('_PostToTag', [col('A'), col('B')], { joinTable: true }), ent('users', [pk()])],
      relations: [
        rel('pt', 'posts', [], 'tags', { cardinality: 'many-to-many', through: '_PostToTag', kind: 'orm', onDelete: 'Cascade' }),
        rel('pu', 'posts', [], 'users', { cardinality: 'many-to-many', throughName: 'likes', kind: 'orm' }),
      ],
    };
    const im = impactOf(m, 'posts');
    expect(im.nodes.map((n) => `${n.id}:${n.effect}`)).toEqual(['_PostToTag:cascade']);
    expect(im.nodes[0].via[0].manyToMany).toBe('pt');
    expect(im.notes).toEqual(['Many-to-many with users via likes: its link rows live in a join table that is not in the model; most ORMs delete them with the row.']);
  });

  it('stays fast on a large random schema', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const n = 1500;
    const entities = Array.from({ length: n }, (_, i) => ent(`t${i}`, [pk(), col('name'), col('ref')]));
    const relations = Array.from({ length: 4500 }, (_, i) => {
      const a = Math.floor(rnd() * n);
      const b = Math.floor(rnd() ** 3 * n); // a few hubs referenced by many tables
      return rel(`r${i}`, `t${a}`, ['ref'], `t${b === a ? (b + 1) % n : b}`, { onDelete: ['CASCADE', 'SET NULL', 'RESTRICT', undefined][i % 4] });
    });
    const m: Model = { entities, relations };
    const t0 = Date.now();
    expect(alternativePaths(m, 't1', 't1200', 3).length).toBeGreaterThan(0);
    expect(connectTables(m, [0, 1000, 2000, 3000].map((i) => relations[i].from))!.unreachable).toEqual([]);
    const im = impactOf(m, 't0');
    expect(im.nodes.length).toBeGreaterThan(100);
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('explains when nothing references the table and handles unknown ids', () => {
    expect(impactOf(shop, 'tags').summary).toBe('Deleting a row in tags cascades to 1 table.');
    expect(impactOf(shop, 'payments').summary).toBe('Nothing references payments: deleting a row affects no other table.');
    expect(impactOf(shop, 'nope').nodes).toEqual([]);
  });
});
