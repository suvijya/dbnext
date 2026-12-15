import { transformSync } from 'esbuild';
import { describe, expect, it } from 'vitest';
import { generateCode, type CodegenTargetId } from '../../../src/core/codegen';
import { analyzeSchema, normalizeDefault, type DefaultSyntax, type GenDefault } from '../../../src/core/codegen/common';
import type { Column, SchemaModel } from '../../../src/core/model';
import { modelFrom } from './fixtures';

/** Regressions found by reviewing generated code (defaults, self m2m, docstrings, json, names, uuid ids, reserved members). */

const prisma = (text: string): SchemaModel => modelFrom([{ path: 'prisma/schema.prisma', text: `datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n${text}` }]);
const sql = (text: string): SchemaModel => modelFrom([{ path: 'db/schema.sql', text }]);
const line = (out: string, re: RegExp): string => out.split('\n').find((l) => re.test(l)) ?? '';

/** Python string literals and docstrings stay closed: no unescaped `"` inside a `"…"` or `"""…"""`. */
function expectValidPythonStrings(code: string): void {
  for (const l of code.split('\n')) {
    const trimmed = l.trim();
    if (trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('"""')) expect(trimmed, l).toMatch(/^"""(?:[^"\\]|\\.)*"""$/);
  }
}

describe('string defaults stored without quotes are literals, not SQL', () => {
  const doc = prisma(`
model Doc {
  id     Int    @id @default(autoincrement())
  status String @default("draft")
  title  String @default("Hello World")
  quote  String @default("it's \\"quoted\\" \\\\ text")
  empty  String @default("")
  token  String @default(dbgenerated("md5(random()::text)"))
}
`);

  it('Prisma', () => {
    const out = generateCode(doc, 'prisma');
    expect(out).toMatch(/status\s+String\s+@default\("draft"\)/);
    expect(out).toMatch(/title\s+String\s+@default\("Hello World"\)/);
    expect(out).toMatch(/quote\s+String\s+@default\("it's \\"quoted\\" \\\\ text"\)/);
    expect(out).toMatch(/empty\s+String\s+@default\(""\)/);
    expect(out).toMatch(/token\s+String\s+@default\(dbgenerated\("md5\(random\(\)::text\)"\)\)/);
    expect(out).not.toMatch(/dbgenerated\("draft"\)/);
  });

  it('Drizzle, SQLAlchemy, Django, TypeORM', () => {
    expect(line(generateCode(doc, 'drizzle'), /status:/)).toContain(".default('draft')");
    expect(line(generateCode(doc, 'drizzle'), /token:/)).toContain('.default(sql`md5(random()::text)`)');
    const sa = generateCode(doc, 'sqlalchemy');
    expect(line(sa, /^\s+status:/)).toContain('server_default="draft"');
    expect(line(sa, /^\s+title:/)).toContain('server_default="Hello World"');
    expect(line(sa, /^\s+token:/)).toContain('server_default=sa.text("md5(random()::text)")');
    expect(sa).not.toContain('sa.text("draft")');
    expect(line(generateCode(doc, 'django'), /^\s+status =/)).toContain('db_default="draft"');
    expect(line(generateCode(doc, 'typeorm'), /name: 'status'/)).toContain("default: 'draft'");
    expect(generateCode(doc, 'typeorm')).not.toContain("() => 'draft'");
  });

  it('Rails strings, JSON documents and empty arrays', () => {
    const rails = modelFrom([
      {
        path: 'db/schema.rb',
        text: `ActiveRecord::Schema[7.1].define(version: 2024_01_01_000000) do
  create_table "accounts", force: :cascade do |t|
    t.string "status", default: "draft", null: false
    t.jsonb "settings", default: {}
    t.string "tags", default: [], array: true
    t.integer "seats", default: 1
  end
end
`,
      },
    ]);
    const sa = generateCode(rails, 'sqlalchemy');
    expect(line(sa, /^\s+status:/)).toContain('server_default="draft"');
    expect(line(sa, /^\s+settings:/)).toContain('server_default="{}"');
    expect(line(sa, /^\s+tags:/)).toContain(`server_default=sa.text("'{}'")`);
    expect(line(sa, /^\s+seats:/)).toContain('server_default=sa.text("1")');
    const drizzle = generateCode(rails, 'drizzle');
    expect(line(drizzle, /settings:/)).toContain('.default({})');
    expect(line(drizzle, /tags:/)).toContain('.default([])');
    expect(line(generateCode(rails, 'prisma'), /^\s+tags/)).toContain('@default([])');
    expect(line(generateCode(rails, 'prisma'), /^\s+settings/)).toContain('@default("{}")');
    const django = generateCode(rails, 'django');
    expect(line(django, /^\s+settings =/)).toContain('db_default={}');
    expect(line(django, /^\s+tags =/)).toContain('db_default=[]');
    expect(line(generateCode(rails, 'typeorm'), /name: 'tags'/)).toContain(`default: () => "'{}'"`);
  });

  it('SQL DDL keeps expressions and literals apart', () => {
    const m = sql(`CREATE TABLE t (id serial PRIMARY KEY, a text DEFAULT 'draft', b text DEFAULT lower('X'), c jsonb DEFAULT '{"k": true}'::jsonb, d text[] DEFAULT '{}');`);
    const sa = generateCode(m, 'sqlalchemy');
    expect(line(sa, /^\s+a:/)).toContain('server_default="draft"');
    expect(line(sa, /^\s+b:/)).toContain(`server_default=sa.text("lower('X')")`);
    expect(line(generateCode(m, 'django'), /^\s+c =/)).toContain('db_default={"k": True}');
    expect(line(generateCode(m, 'drizzle'), /c:/)).toContain('.default({"k":true})');
  });

  const col = (type: string, def: string | undefined, extra: Partial<Column> = {}): Column => ({ name: 'x', type, nullable: true, primaryKey: false, unique: false, ...(def !== undefined ? { default: def } : {}), ...extra });
  const norm = (c: Column, syntax: DefaultSyntax, kind: 'string' | 'text' | 'json' | 'uuid' | 'integer' = 'string', array = false): GenDefault | undefined =>
    normalizeDefault(c, { type: { kind, array, autoIncrement: false, raw: c.type } }, syntax);
  const ORM: DefaultSyntax = { sql: false, prisma: false };
  const SQL: DefaultSyntax = { sql: true, prisma: false };

  it('normalizeDefault: ORM literals, wrapped SQL, code references, application functions', () => {
    expect(norm(col('STRING', 'draft'), ORM)).toEqual({ kind: 'string', value: 'draft' });
    expect(norm(col('STRING', 'Hello World'), ORM)).toEqual({ kind: 'string', value: 'Hello World' });
    expect(norm(col('text', 'draft'), SQL)).toEqual({ kind: 'expression', sql: 'draft' });
    expect(norm(col('STRING', 'Sequelize.literal("lower(name)")'), ORM)).toEqual({ kind: 'expression', sql: 'lower(name)' });
    expect(norm(col('String', 'sa.text("\'x\'")'), ORM)).toEqual({ kind: 'string', value: 'x' });
    expect(norm(col('CharField', 'Status.DRAFT'), ORM)).toMatchObject({ kind: 'unsupported' });
    expect(norm(col('CharField', 'get_default'), ORM)).toEqual({ kind: 'string', value: 'get_default' });
    expect(norm(col('varchar', 'cuid()'), ORM)).toMatchObject({ kind: 'unsupported', reason: 'generated by the application' });
    expect(norm(col('UUIDField', 'uuid.uuid4'), ORM, 'uuid')).toEqual({ kind: 'uuid' });
    expect(norm(col('String', 'lambda: str(uuid.uuid4())'), ORM)).toEqual({ kind: 'uuid' });
    expect(norm(col('uuid', '() => crypto.randomUUID()'), ORM, 'uuid')).toEqual({ kind: 'uuid' });
    expect(norm(col('uuid', 'gen_random_uuid()'), SQL, 'uuid')).toEqual({ kind: 'uuid', expression: 'gen_random_uuid()' });
    expect(norm(col('jsonb', '{}'), ORM, 'json')).toEqual({ kind: 'json', text: '{}' });
    expect(norm(col('jsonb', "'{}'::jsonb"), SQL, 'json')).toEqual({ kind: 'json', text: '{}' });
    expect(norm(col('string', '[]'), ORM, 'string', true)).toEqual({ kind: 'emptyArray' });
    expect(norm(col('text[]', "'{}'::text[]"), SQL, 'text', true)).toEqual({ kind: 'emptyArray' });
    expect(norm(col('varchar', '42'), ORM)).toEqual({ kind: 'string', value: '42' });
    expect(norm(col('integer', '42'), ORM, 'integer')).toMatchObject({ kind: 'number', value: 42 });
    expect(norm(col('varchar', 'CURRENT_USER'), ORM)).toEqual({ kind: 'expression', sql: 'CURRENT_USER' });
    // A Prisma String default is a string whatever it looks like.
    expect(norm(col('String', 'true'), { sql: false, prisma: true, prismaOnly: true })).toEqual({ kind: 'string', value: 'true' });
    expect(norm(col('String', 'null'), { sql: false, prisma: true, prismaOnly: true })).toEqual({ kind: 'string', value: 'null' });
  });

  it('untranslatable defaults become TODOs instead of code', () => {
    const m = modelFrom([
      {
        path: 'models.py',
        text: `from django.db import models\n\nclass Item(models.Model):\n    code = models.CharField(max_length=20, default=make_code())\n`,
      },
    ]);
    const sa = generateCode(m, 'sqlalchemy');
    expect(line(sa, /^\s+code:/)).not.toContain('server_default');
    expect(line(sa, /^\s+code:/)).toContain('TODO: default make_code() not generated');
  });
});

describe('self-referencing many-to-many in SQLAlchemy', () => {
  it('uses lambdas for primaryjoin / secondaryjoin (Prisma implicit self relation)', () => {
    const m = prisma(`
model User {
  id        Int    @id @default(autoincrement())
  followers User[] @relation("Follows")
  following User[] @relation("Follows")
}
`);
    const out = generateCode(m, 'sqlalchemy');
    expect(out).toContain('primaryjoin=lambda: User.id == follows_table.c.A, secondaryjoin=lambda: User.id == follows_table.c.B');
    expect(out).toContain('primaryjoin=lambda: User.id == follows_table.c.B, secondaryjoin=lambda: User.id == follows_table.c.A');
    expect(out).not.toMatch(/primaryjoin="/);
  });

  it('uses lambdas for Django ManyToManyField("self")', () => {
    const m = modelFrom([
      {
        path: 'shop/models.py',
        text: `from django.db import models\n\nclass Product(models.Model):\n    title = models.CharField(max_length=20)\n    related = models.ManyToManyField("self", blank=True)\n\n    class Meta:\n        db_table = "shop_product"\n`,
      },
    ]);
    const out = generateCode(m, 'sqlalchemy');
    expect(out).toMatch(/primaryjoin=lambda: Product\.id == \w+_table\.c\.from_product_id/);
    expect(out).not.toMatch(/primaryjoin="/);
  });
});

describe('comments in Python string literals', () => {
  const m = sql(`
CREATE TABLE accounts (id serial PRIMARY KEY, name text);
COMMENT ON TABLE accounts IS 'One row per "tenant"';
COMMENT ON COLUMN accounts.name IS 'Display name, e.g. "Acme" \\';
CREATE TABLE paths (id serial PRIMARY KEY);
COMMENT ON TABLE paths IS 'Windows root is C:\\';
CREATE TABLE quotes (id serial PRIMARY KEY);
COMMENT ON TABLE quotes IS 'Has """ inside';
`);

  for (const target of ['sqlalchemy', 'django', 'pydantic'] as CodegenTargetId[]) {
    it(target, () => {
      const out = generateCode(m, target);
      expectValidPythonStrings(out);
      expect(out).toContain('"""One row per \\"tenant\\""""'.replace('"""One', target === 'pydantic' ? '"""Table `accounts`. One' : '"""One'));
      expect(out).toMatch(/C:\\\\"""/);
      expect(out).toContain('Has \\"\\"\\" inside');
    });
  }
});

describe('json and jsonb', () => {
  const m = prisma(`
model Doc {
  id   Int   @id
  meta Json?
}
`);
  const plain = sql('CREATE TABLE doc (id int PRIMARY KEY, meta json, metab jsonb);');

  it('Prisma Json (jsonb on PostgreSQL) stays jsonb', () => {
    expect(line(generateCode(m, 'prisma'), /^\s+meta/)).not.toContain('@db.Json');
    expect(line(generateCode(m, 'sqlalchemy'), /^\s+meta:/)).toContain('postgresql.JSONB');
    expect(line(generateCode(m, 'drizzle'), /meta:/)).toContain("jsonb('meta')");
    expect(line(generateCode(m, 'typeorm'), /name: 'meta'/)).toContain("type: 'jsonb'");
  });

  it('a json column stays json', () => {
    expect(line(generateCode(plain, 'prisma'), /^\s+meta\s/)).toContain('@db.Json');
    expect(line(generateCode(plain, 'sqlalchemy'), /^\s+meta:/)).toContain('sa.JSON');
    expect(line(generateCode(plain, 'sqlalchemy'), /^\s+metab:/)).toContain('postgresql.JSONB');
    expect(line(generateCode(plain, 'drizzle'), /meta:/)).toContain("json('meta')");
    expect(line(generateCode(plain, 'typeorm'), /name: 'meta'/)).toContain("type: 'json'");
    expect(line(generateCode(plain, 'typeorm'), /name: 'metab'/)).toContain("type: 'jsonb'");
  });
});

describe('names the source declares are reserved first', () => {
  const m = prisma(`
enum Role {
  USER
  ADMIN

  @@map("user_role")
}

model user_role_log {
  id   Int    @id
  note String
}

model UserRoleLog {
  id   Int    @id
  kind String
  role Role   @default(USER)

  @@map("UserRoleLog2")
}
`);

  it('Prisma keeps every model and enum name of a Prisma source', () => {
    const out = generateCode(m, 'prisma');
    expect([...out.matchAll(/^(?:model|enum) (\w+) \{/gm)].map((x) => x[1]).sort()).toEqual(['Role', 'UserRoleLog', 'user_role_log']);
    expect(out).toMatch(/model UserRoleLog \{[^}]*@@map\("UserRoleLog2"\)/);
    expect(out).toMatch(/model user_role_log \{[^}]*\}/);
    expect(out).not.toMatch(/model user_role_log \{[^}]*@@map/);
    expect(out).toMatch(/enum Role \{[^}]*@@map\("user_role"\)/);
    expect(out).toMatch(/role\s+Role\s+@default\(USER\)/);
  });

  it('class names of other targets: the declared model wins over a table-derived name', () => {
    const sa = generateCode(m, 'sqlalchemy');
    expect(sa).toMatch(/class UserRoleLog\(Base\):\n\s+__tablename__ = "UserRoleLog2"/);
    expect(sa).toMatch(/class UserRoleLog2\(Base\):\n\s+__tablename__ = "user_role_log"/);
    expect(generateCode(m, 'django')).toMatch(/class UserRoleLog\(models\.Model\):[\s\S]*?db_table = "UserRoleLog2"/);
    expect(generateCode(m, 'typeorm')).toMatch(/@Entity\(\{ name: 'UserRoleLog2' \}\)\nexport class UserRoleLog \{/);
    expect(generateCode(m, 'typescript')).toMatch(/Table `UserRoleLog2`\. \*\/\nexport interface UserRoleLog \{/);
    expect(generateCode(m, 'typescript')).toContain("export type Role = 'USER' | 'ADMIN';");
  });
});

describe('application-generated ids keep their default', () => {
  const m = prisma(`
model Post {
  id    String @id @default(uuid())
  ref   String @default(uuid()) @db.Uuid
  title String
}
`);

  it('in every target', () => {
    expect(line(generateCode(m, 'prisma'), /^\s+id\s/)).toMatch(/String\s+@id @default\(uuid\(\)\)/);
    expect(line(generateCode(m, 'prisma'), /^\s+ref\s/)).toContain('@default(uuid())');
    expect(line(generateCode(m, 'drizzle'), /\bid:/)).toContain('.$defaultFn(() => crypto.randomUUID())');
    const sa = generateCode(m, 'sqlalchemy');
    expect(sa).toMatch(/^import uuid$/m);
    expect(line(sa, /^\s+id:/)).toContain('default=lambda: str(uuid.uuid4())');
    expect(line(sa, /^\s+ref:/)).toContain('default=uuid.uuid4');
    const django = generateCode(m, 'django');
    expect(django).toContain('from uuid import uuid4');
    expect(line(django, /^\s+id =/)).toContain('default=uuid4');
    const typeorm = generateCode(m, 'typeorm');
    expect(typeorm).toMatch(/@PrimaryColumn\(\{ name: 'id', type: 'text' \}\)\n\s+@Generated\('uuid'\)\n\s+id!: string;/);
    expect(typeorm).toMatch(/import \{[^}]*\bGenerated\b[^}]*\} from 'typeorm'/);
    const pydantic = generateCode(m, 'pydantic');
    expect(line(pydantic, /^\s+id:/)).toContain('Field(default_factory=lambda: str(uuid.uuid4()))');
    expect(line(pydantic, /^\s+ref:/)).toContain('Field(default_factory=uuid.uuid4)');
    // The scan cannot tell uuid() from cuid(): say so.
    expect(line(generateCode(m, 'prisma'), /^\s+id\s/)).toContain('TODO: Prisma generates this value in the application with uuid() or cuid()');
  });
});

describe('class members that cannot be fields', () => {
  const m = sql('CREATE TABLE widgets (id serial PRIMARY KEY, "constructor" text, "prototype" text, "__proto__" text);');

  it('TypeORM renames a constructor column and keeps its database name', () => {
    const out = generateCode(m, 'typeorm');
    expect(out).toContain("@Column({ name: 'constructor', type: 'text', nullable: true })\n  constructor_!: string | null;");
    expect(out).not.toMatch(/^\s+constructor!/m);
    expect(() => transformSync(out, { loader: 'ts', tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } })).not.toThrow();
  });

  it('TypeScript / Zod keep the keys (a computed key for __proto__ in an object literal)', () => {
    expect(generateCode(m, 'typescript')).toContain('  constructor: string | null;');
    const zod = generateCode(m, 'zod');
    expect(zod).toContain("  ['__proto__']: z.string().nullable(),");
    expect(() => transformSync(zod, { loader: 'ts' })).not.toThrow();
  });
});

describe('Django index names', () => {
  it('never start with an underscore (Prisma implicit join tables)', () => {
    const m = prisma(`
model Post {
  id   Int   @id
  tags Tag[]
}

model Tag {
  id    Int    @id
  posts Post[]
}
`);
    const out = generateCode(m, 'django');
    expect(out).toContain('name="ix_PostToTag_B_index"),  # TODO: Django index names are limited');
  });
});

describe('analyzeSchema keeps the json flavour on synthetic join columns', () => {
  it('copies plainJson', () => {
    const s = analyzeSchema(sql('CREATE TABLE a (id int PRIMARY KEY, j json);'));
    expect(s.tables[0].columns.find((c) => c.name === 'j')!.plainJson).toBe(true);
  });
});
