import { describe, expect, it } from 'vitest';
import { generateCode, type CodegenTargetId } from '../../../src/core/codegen';
import type { SchemaModel } from '../../../src/core/model';
import { prismaModel, railsModel, sqlModel } from './fixtures';
import { fingerprint, fingerprintDiff, reparse, type Fingerprint } from './roundtrip';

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
