/** Shared fixtures for the MCP tests: a small SQL shop schema built through the real parsers and resolver, and a tiny JSON Schema checker. */
import type { EngineHint, FileResult, SchemaModel } from '../../src/core/model';
import { buildModel } from '../../src/core/resolve';
import { parseFile } from '../../src/core/scan';
import { registry } from '../../src/parsers';

export const SHOP_SQL = `CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped');
CREATE TABLE users (id serial PRIMARY KEY, email varchar(255) NOT NULL UNIQUE, full_name text);
CREATE TABLE orders (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, status order_status NOT NULL DEFAULT 'pending', created_at timestamptz DEFAULT now());
CREATE TABLE products (id serial PRIMARY KEY, sku varchar(32) NOT NULL UNIQUE, name text NOT NULL);
CREATE TABLE order_items (order_id int NOT NULL REFERENCES orders(id) ON DELETE CASCADE, product_id int NOT NULL REFERENCES products(id), quantity int NOT NULL DEFAULT 1, PRIMARY KEY (order_id, product_id));
CREATE TABLE audit.events (id bigserial PRIMARY KEY, user_id int, payload jsonb);
CREATE INDEX idx_orders_user ON orders(user_id);
COMMENT ON TABLE orders IS 'Customer orders';
`;

export function modelFrom(files: Record<string, string>, workspaceName = 'shop'): SchemaModel {
  const results: FileResult[] = [];
  const engineHints: { file: string; hint: EngineHint }[] = [];
  for (const [path, text] of Object.entries(files)) {
    const o = parseFile({ path, text }, registry);
    results.push(...o.results);
    for (const hint of o.hints) engineHints.push({ file: path, hint });
  }
  const stats = { filesFound: results.length, filesRead: results.length, filesParsed: results.length, durationMs: 1, truncated: false };
  return buildModel({ workspaceName, results, engineHints, inferRelations: true, now: new Date('2026-01-01T00:00:00Z'), stats });
}

export function shopModel(): SchemaModel {
  return modelFrom({ 'db/schema.sql': SHOP_SQL });
}

type Schema = Readonly<Record<string, unknown>>;

/**
 * Checks `value` against the subset of JSON Schema the MCP tools use (type, properties, required,
 * items, enum). Returns the list of violations, empty when valid. Mirrors what MCP clients do with
 * `outputSchema`: a mismatch makes them reject the tool result.
 */
export function schemaErrors(schema: Schema, value: unknown, path = '$'): string[] {
  const errors: string[] = [];
  const type = schema.type as string | undefined;
  const typeOk =
    type === undefined ||
    (type === 'object' && !!value && typeof value === 'object' && !Array.isArray(value)) ||
    (type === 'array' && Array.isArray(value)) ||
    (type === 'string' && typeof value === 'string') ||
    (type === 'integer' && Number.isInteger(value)) ||
    (type === 'number' && typeof value === 'number') ||
    (type === 'boolean' && typeof value === 'boolean');
  if (!typeOk) return [`${path}: expected ${type}, got ${JSON.stringify(value)?.slice(0, 60)}`];
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) errors.push(`${path}: ${JSON.stringify(value)} not in enum`);
  if (type === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) if (!(key in obj)) errors.push(`${path}.${key}: missing`);
    const props = (schema.properties ?? {}) as Record<string, Schema>;
    for (const [key, v] of Object.entries(obj)) {
      if (props[key]) errors.push(...schemaErrors(props[key], v, `${path}.${key}`));
      else errors.push(`${path}.${key}: not declared in the schema`);
    }
  }
  if (type === 'array' && schema.items) (value as unknown[]).forEach((v, i) => errors.push(...schemaErrors(schema.items as Schema, v, `${path}[${i}]`)));
  return errors;
}
