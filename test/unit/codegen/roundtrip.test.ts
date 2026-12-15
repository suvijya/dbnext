import { describe, expect, it } from 'vitest';
import { generateCode, type CodegenTargetId } from '../../../src/core/codegen';
import type { SchemaModel } from '../../../src/core/model';
import { modelFrom, prismaModel, railsModel, sqlModel } from './fixtures';
import { defaultsFingerprint, fingerprint, fingerprintDiff, reparse, type Fingerprint } from './roundtrip';

/**
 * Generated code is parsed again by DBNext's parser for the target technology; the database it
 * describes (tables, columns, nullability, keys, foreign keys with actions, many-to-many join tables,
 * unique sets, enum values) must equal the original schema's.
 */
const FIXTURES: Record<string, () => SchemaModel> = { sql: sqlModel, rails: railsModel, prisma: prismaModel };

const PATHS: Partial<Record<CodegenTargetId, string>> = {
  prisma: 'prisma/schema.prisma',
  drizzle: 'src/db/schema.ts',
  sqlalchemy: 'app/models.py',
  django: 'shop/models.py',
  typeorm: 'src/entities.ts',
};

/** Differences each target cannot avoid; everything else must round-trip exactly. */
function knownLosses(target: CodegenTargetId, fp: Fingerprint): Fingerprint {
  const out = structuredClone(fp);
  if (target === 'prisma') {
    // Prisma lists cannot be optional (a TODO is generated).
    out.columns = out.columns.map((c) => c.replace(/(\[\])\?/, '$1'));
  }
  if (target === 'django') {
    // Django has no ON UPDATE and no composite foreign keys (TODOs are generated).
    out.foreignKeys = out.foreignKeys.filter((fk) => !/\(\w+,\w+[,)]/.test(fk.split(' -> ')[0])).map((fk) => fk.replace(/ \/ .*$/, ''));
  }
  return out;
}

function roundTrip(target: CodegenTargetId, fixture: string): { before: Fingerprint; after: Fingerprint; code: string } {
  const model = FIXTURES[fixture]();
  const code = generateCode(model, target);
  const reparsed = reparse(PATHS[target]!, code);
  return { before: knownLosses(target, fingerprint(model)), after: knownLosses(target, fingerprint(reparsed)), code };
}

describe('round trips through DBNext parsers', () => {
  for (const target of Object.keys(PATHS) as CodegenTargetId[]) {
    for (const fixture of Object.keys(FIXTURES)) {
      it(`${target} <- ${fixture}`, () => {
        const { before, after, code } = roundTrip(target, fixture);
        expect(before.tables.length).toBeGreaterThan(3);
        expect(fingerprintDiff(before, after), code).toEqual({});
      });
    }
  }

  it('fingerprints cover keys, relations, m2m and enums (sanity check of the comparison itself)', () => {
    const fp = fingerprint(sqlModel());
    expect(fp.columns).toContain('warehouses.region: text pk');
    expect(fp.columns).toContain('products.tags: text[]?');
    expect(fp.foreignKeys).toContain('orders(warehouse_region,warehouse_code) -> warehouses(region,code) NO ACTION / NO ACTION');
    expect(fp.foreignKeys).toContain('users(manager_id) -> users(id) SET NULL / NO ACTION');
    expect(fp.manyToMany).toContain('categories <> products via product_categories');
    expect(fp.enums).toContain('users.role: admin|member|read-only');
    expect(fp.uniques).toContain('products(sku)');

    const p = fingerprint(prismaModel());
    // Prisma's implicit referential actions are part of the database.
    expect(p.foreignKeys).toContain('users(invited_by_id) -> users(id) SET NULL / CASCADE');
    expect(p.foreignKeys).toContain('TagsOnPosts(postId) -> Post(id) NO ACTION / CASCADE');
    expect(p.manyToMany).toContain('Category <> Post via _CategoryToPost');
  });

  it('detects a broken round trip', () => {
    const fp = fingerprint(sqlModel());
    const broken = structuredClone(fp);
    broken.columns = broken.columns.filter((c) => !c.startsWith('orders.status'));
    expect(fingerprintDiff(fp, broken)).toEqual({ columns: { missing: ['orders.status: enum'], extra: [] } });
  });

  it('generated code round-trips a second time (Prisma -> Drizzle -> SQLAlchemy)', () => {
    const original = prismaModel();
    const drizzle = reparse('src/db/schema.ts', generateCode(original, 'drizzle'));
    const sqlalchemy = reparse('app/models.py', generateCode(drizzle, 'sqlalchemy'));
    expect(fingerprintDiff(fingerprint(original), fingerprint(sqlalchemy))).toEqual({});
  });
});

/** Column defaults of every kind, in the three syntaxes the generators read (SQL, Prisma, Rails). */
const DEFAULT_FIXTURES: Record<string, () => SchemaModel> = {
  sql: () =>
    modelFrom([
      {
        path: 'db/schema.sql',
        text: `CREATE TYPE doc_status AS ENUM ('draft', 'published');
CREATE TABLE docs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status doc_status NOT NULL DEFAULT 'draft',
  title varchar(50) NOT NULL DEFAULT 'Hello World',
  quote text DEFAULT 'it''s',
  seats integer NOT NULL DEFAULT 1,
  price numeric(10,2) DEFAULT 9.5,
  active boolean NOT NULL DEFAULT true,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  tags text[] NOT NULL DEFAULT '{}',
  token text DEFAULT md5(random()::text),
  created_at timestamptz NOT NULL DEFAULT now()
);`,
      },
    ]),
  prisma: () =>
    modelFrom([
      {
        path: 'prisma/schema.prisma',
        text: `datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}

enum DocStatus {
  draft
  published
}

model Doc {
  id        String    @id @default(uuid())
  status    DocStatus @default(draft)
  title     String    @default("Hello World")
  quote     String?   @default("it's \\"quoted\\"")
  empty     String    @default("")
  seats     Int       @default(1)
  price     Decimal?  @default(9.5)
  active    Boolean   @default(true)
  settings  Json      @default("{}")
  tags      String[]  @default([])
  token     String?   @default(dbgenerated("md5(random()::text)"))
  createdAt DateTime  @default(now()) @map("created_at")

  @@map("docs")
}
`,
      },
    ]),
  rails: () =>
    modelFrom([
      {
        path: 'db/schema.rb',
        text: `ActiveRecord::Schema[7.1].define(version: 2024_01_01_000000) do
  enable_extension "pgcrypto"

  create_table "docs", id: :uuid, default: -> { "gen_random_uuid()" }, force: :cascade do |t|
    t.string "status", default: "draft", null: false
    t.string "title", limit: 50, default: "Hello World", null: false
    t.integer "seats", default: 1, null: false
    t.decimal "price", precision: 10, scale: 2, default: "9.5"
    t.boolean "active", default: true, null: false
    t.jsonb "settings", default: {}, null: false
    t.string "tags", default: [], null: false, array: true
    t.text "token", default: -> { "md5(random()::text)" }
    t.datetime "created_at", default: -> { "CURRENT_TIMESTAMP" }, null: false
  end
end
`,
      },
    ]),
};

/**
 * Defaults the target's PARSER cannot read back (the generated code has them):
 * - Django: the parser reads `default=` only, and database defaults are generated as `db_default=`;
 * - Drizzle: `$defaultFn(() => crypto.randomUUID())` is read as "generated" without a value;
 * - TypeORM: `@Generated('uuid')` is not read, nor the `default` of a `@PrimaryColumn`.
 */
function knownDefaultLosses(target: CodegenTargetId, defaults: string[]): string[] {
  if (target === 'django') return defaults.filter((d) => d.endsWith('= uuid (application)'));
  if (target === 'drizzle') return defaults.filter((d) => !d.endsWith('= uuid (application)'));
  if (target === 'typeorm') return defaults.filter((d) => !d.startsWith('docs.id ='));
  return defaults;
}

describe('column defaults round-trip through DBNext parsers', () => {
  for (const target of Object.keys(PATHS) as CodegenTargetId[]) {
    for (const fixture of Object.keys(DEFAULT_FIXTURES)) {
      it(`${target} <- ${fixture}`, () => {
        const model = DEFAULT_FIXTURES[fixture]();
        const before = defaultsFingerprint(model);
        expect(before.length).toBeGreaterThan(8);
        const code = generateCode(model, target);
        const after = defaultsFingerprint(reparse(PATHS[target]!, code));
        expect(knownDefaultLosses(target, after), code).toEqual(knownDefaultLosses(target, before));
      });
    }
  }
});
