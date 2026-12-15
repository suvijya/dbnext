import { registry } from '../../src/parsers';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import type { SchemaModel } from '../../src/core/model';

/** Builds a model from source files with the real parsers and resolver (the shape the chat features see). */
export function modelOf(files: Record<string, string>, inferRelations = true): SchemaModel {
  const results = [];
  for (const [path, text] of Object.entries(files)) results.push(...parseFile({ path, text }, registry).results);
  return buildModel({
    workspaceName: 'shop',
    results,
    engineHints: [],
    warnings: [],
    inferRelations,
    now: new Date(0),
    stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false },
  });
}

/** A small shop: customers, orders, line items, products, a many-to-many tag join table, an enum. */
export const SHOP_SQL = `
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped', 'cancelled');
CREATE TABLE customers (
  id serial PRIMARY KEY,
  email varchar(255) NOT NULL UNIQUE,
  full_name text,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE customers IS 'People who buy things';
CREATE TABLE orders (
  id serial PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  status order_status NOT NULL DEFAULT 'pending',
  placed_at timestamptz NOT NULL,
  total numeric(10,2) NOT NULL
);
CREATE TABLE products (
  id serial PRIMARY KEY,
  sku varchar(32) NOT NULL UNIQUE,
  title text NOT NULL,
  price numeric(10,2) NOT NULL
);
CREATE TABLE order_items (
  id serial PRIMARY KEY,
  order_id integer NOT NULL REFERENCES orders(id),
  product_id integer NOT NULL REFERENCES products(id),
  quantity integer NOT NULL DEFAULT 1
);
CREATE TABLE tags (id serial PRIMARY KEY, label text NOT NULL);
CREATE TABLE product_tags (
  product_id integer NOT NULL REFERENCES products(id),
  tag_id integer NOT NULL REFERENCES tags(id),
  PRIMARY KEY (product_id, tag_id)
);
CREATE TABLE audit_log (id bigserial PRIMARY KEY, message text, logged_at timestamptz);
CREATE INDEX idx_orders_placed ON orders (placed_at);
`;

export const SHOP_COMPOSE = `
services:
  db:
    image: postgres:16
`;

export function shopModel(): SchemaModel {
  return modelOf({ 'db/schema.sql': SHOP_SQL, 'docker-compose.yml': SHOP_COMPOSE });
}
