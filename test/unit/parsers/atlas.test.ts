import { describe, expect, it } from 'vitest';
import { buildModel } from '../../../src/core/resolve';
import { atlasParser } from '../../../src/parsers/atlas';
import { sqlParser } from '../../../src/parsers/sql';

const parse = (text: string, path = 'schema.pg.hcl') => atlasParser.parse({ path, text });
const names = (cols: { name: string }[]) => cols.map((c) => c.name);

const PG = `
schema "public" {
  comment = "standard public schema"
}

schema "auth" {}

enum "status" {
  schema = schema.public
  values = ["active", "banned"]
}

# Teams own users.
table "teams" {
  schema = schema.public
  column "id" {
    null = false
    type = bigserial
  }
  column "name" {
    null = false
    type = character_varying(100)
  }
  primary_key {
    columns = [column.id]
  }
}

table "users" {
  schema  = schema.public
  comment = "Application users"
  column "id" {
    null = false
    type = uuid
    default = sql("gen_random_uuid()")
  }
  column "team_id" {
    null = true
    type = bigint
  }
  column "email" {
    null    = false
    type    = text
    comment = "Login e-mail"
  }
  column "status" {
    null    = false
    type    = enum.status
    default = "active"
  }
  column "tags" {
    null = true
    type = sql("text[]")
  }
  column "manager_id" {
    null = true
    type = uuid
  }
  column "created_at" {
    null    = false
    type    = timestamptz
    default = sql("now()")
  }
  primary_key {
    columns = [column.id]
  }
  foreign_key "users_team_fk" {
    columns     = [column.team_id]
    ref_columns = [table.teams.column.id]
    on_update   = NO_ACTION
    on_delete   = SET_NULL
  }
  foreign_key "users_manager_fk" {
    columns     = [column.manager_id]
    ref_columns = [column.id]
    on_delete   = CASCADE
  }
  index "users_email_key" {
    unique  = true
    columns = [column.email]
  }
  index "users_team_created" {
    on { column = column.team_id }
    on {
      column = column.created_at
      desc   = true
    }
  }
  index "users_lower_email" {
    on { expr = "lower(email)" }
  }
}

table "auth" "users" {
  schema = schema.auth
  column "id" {
    type = uuid
  }
  column "public_user_id" {
    type = uuid
  }
  primary_key {
    columns = [column.id]
  }
  foreign_key "public_user" {
    columns     = [column.public_user_id]
    ref_columns = [table.public.users.column.id]
  }
}

view "active_users" {
  schema = schema.public
  column "id" {
    type = uuid
  }
  as = <<-SQL
    SELECT id FROM users WHERE status = 'active' -- { not a block }
  SQL
  depends_on = [table.users]
}
`;

const MYSQL = `
schema "shop" {
  charset = "utf8mb4"
}

table "orders" {
  schema = schema.shop
  column "id" {
    null           = false
    type           = int
    unsigned       = true
    auto_increment = true
  }
  column "state" {
    null    = false
    type    = enum("new", "paid", "shipped")
    default = "new"
  }
  column "total" {
    type = decimal(10, 2)
    as {
      expr = "price * qty"
      type = STORED
    }
  }
  primary_key {
    columns = [column.id]
  }
}
`;

describe('atlas detect', () => {
  it('claims Atlas schema files', () => {
    expect(atlasParser.detect({ path: 'schema.pg.hcl', text: PG })).toBe(true);
    expect(atlasParser.detect({ path: 'db/schema.my.hcl', text: MYSQL })).toBe(true);
    expect(atlasParser.detect({ path: 'enums.hcl', text: 'schema "public" {}\nenum "mood" {\n  schema = schema.public\n  values = ["sad"]\n}\n' })).toBe(true);
  });

  it('rejects Terraform, Terragrunt, Nomad, Packer and atlas.hcl project files', () => {
    const terraform = 'provider "aws" {\n  region = "us-east-1"\n}\nresource "aws_dynamodb_table" "users" {\n  name = "users"\n}\n';
    expect(atlasParser.detect({ path: 'main.hcl', text: terraform })).toBe(false);
    const sneaky = 'resource "x" "y" {}\ntable "users" {\n  schema = schema.public\n  column "id" { type = int }\n}\n';
    expect(atlasParser.detect({ path: 'mixed.hcl', text: sneaky })).toBe(false);
    const terragrunt = 'terraform {\n  source = "../modules/vpc"\n}\ninputs = {\n  table = "x"\n}\n';
    expect(atlasParser.detect({ path: 'terragrunt.hcl', text: terragrunt })).toBe(false);
    const nomad = 'job "web" {\n  group "app" {\n    task "server" {}\n  }\n}\n';
    expect(atlasParser.detect({ path: 'web.nomad.hcl', text: nomad })).toBe(false);
    const project = 'env "local" {\n  src = "file://schema.hcl"\n  url = "postgres://localhost:5432/app"\n}\n';
    expect(atlasParser.detect({ path: 'atlas.hcl', text: project })).toBe(false);
    expect(atlasParser.detect({ path: 'atlas.hcl', text: PG })).toBe(false);
    // An HCL table block without any Atlas attribute is not claimed.
    expect(atlasParser.detect({ path: 'x.hcl', text: 'table "users" {\n  rows = 3\n}\n' })).toBe(false);
  });
});

describe('atlas parse', () => {
  const r = parse(PG);
  const ent = (n: string, schema?: string) => r.entities.find((e) => e.name === n && e.schema === schema)!;

  it('reads tables, qualified tables, views, schemas and comments', () => {
    expect(r.entities.map((e) => [e.name, e.schema, e.kind])).toEqual([
      ['teams', 'public', 'table'],
      ['users', 'public', 'table'],
      ['users', 'auth', 'table'],
      ['active_users', 'public', 'view'],
    ]);
    expect(ent('users', 'public').comment).toBe('Application users');
    expect(r.engines).toEqual([{ engine: 'postgresql', line: expect.any(Number), detail: 'Atlas schema file "schema.pg.hcl"' }]);
    expect(ent('users', 'public').engine).toBe('postgresql');
  });

  it('reads columns: null, types, defaults, comments, enums, arrays and generated values', () => {
    const users = ent('users', 'public');
    expect(names(users.columns)).toEqual(['id', 'team_id', 'email', 'status', 'tags', 'manager_id', 'created_at']);
    const col = (n: string) => users.columns.find((c) => c.name === n)!;
    expect(col('id')).toMatchObject({ type: 'uuid', primaryKey: true, nullable: false, default: 'gen_random_uuid()' });
    expect(col('team_id')).toMatchObject({ type: 'bigint', nullable: true });
    expect(col('email')).toMatchObject({ nullable: false, comment: 'Login e-mail' });
    expect(col('status')).toMatchObject({ type: 'status', enumRef: 'status', default: 'active' });
    expect(col('tags')).toMatchObject({ type: 'text', isArray: true });
    expect(col('created_at').default).toBe('now()');
    expect(ent('teams', 'public').columns[0]).toMatchObject({ name: 'id', type: 'bigserial', generated: true, primaryKey: true });
    expect(ent('teams', 'public').columns[1].type).toBe('character_varying(100)');
    // Atlas columns are NOT NULL unless `null = true`.
    expect(ent('users', 'auth').columns[1]).toMatchObject({ name: 'public_user_id', nullable: false });
    expect(r.enums).toEqual([{ name: 'status', schema: 'public', values: ['active', 'banned'], source: expect.anything() }]);
  });

  it('reads primary keys, foreign keys (also self and qualified references) and indexes', () => {
    const fks = r.relations.map((x) => [x.from, x.fromColumns, x.to, x.toColumns, x.name, x.onDelete ?? null, x.onUpdate ?? null]);
    expect(fks).toEqual([
      // `table.teams`: the referencing table's schema.
      [{ name: 'users', schema: 'public' }, ['team_id'], { name: 'teams', schema: 'public' }, ['id'], 'users_team_fk', 'SET NULL', 'NO ACTION'],
      [{ name: 'users', schema: 'public' }, ['manager_id'], { name: 'users', schema: 'public' }, ['id'], 'users_manager_fk', 'CASCADE', null],
      [{ name: 'users', schema: 'auth' }, ['public_user_id'], { name: 'users', schema: 'public' }, ['id'], 'public_user', null, null],
    ]);
    expect(r.relations.every((x) => x.kind === 'foreign-key' && x.cardinality === 'many-to-one')).toBe(true);
    expect(ent('users', 'public').indexes!.map((i) => [i.name, i.columns, i.unique])).toEqual([
      ['users_email_key', ['email'], true],
      ['users_team_created', ['team_id', 'created_at'], false],
    ]);
  });

  it('reads MySQL inline enums, auto_increment and generated columns', () => {
    const res = parse(MYSQL, 'db/schema.my.hcl');
    const orders = res.entities[0];
    expect(orders).toMatchObject({ name: 'orders', engine: 'mysql' });
    expect(orders.schema).toBeUndefined(); // `schema "shop"` is the database itself
    expect(orders.columns.map((c) => [c.name, c.type, !!c.generated, c.nullable])).toEqual([
      ['id', 'int', true, false],
      ['state', 'enum', false, false],
      ['total', 'decimal(10, 2)', true, false],
    ]);
    expect(orders.columns[1]).toMatchObject({ enumRef: 'orders_state', default: 'new' });
    expect(res.enums).toEqual([{ name: 'orders_state', values: ['new', 'paid', 'shipped'], source: expect.anything() }]);
    expect(res.engines?.[0].engine).toBe('mysql');
  });

  it('leaves tables of a single MySQL schema unqualified (file-name hint or charset / collate), keeps several', () => {
    // No file-name hint: `charset` on the schema block is a MySQL tell.
    expect(parse(MYSQL, 'schema.hcl').entities[0].schema).toBeUndefined();
    expect(parse(MYSQL, 'schema.ma.hcl').entities[0].schema).toBeUndefined();
    // Not MySQL: the schema is a real qualifier.
    expect(parse(MYSQL.replace('charset = "utf8mb4"', ''), 'schema.hcl').entities[0].schema).toBe('shop');
    expect(parse(MYSQL, 'schema.pg.hcl').entities[0].schema).toBe('shop');
    const two = `${MYSQL}
schema "billing" {
  charset = "utf8mb4"
}
table "invoices" {
  schema = schema.billing
  column "id" {
    type = int
  }
  column "order_id" {
    type = int
  }
  foreign_key "invoice_order" {
    columns     = [column.order_id]
    ref_columns = [table.shop.orders.column.id]
  }
}
`;
    const res = parse(two, 'schema.my.hcl');
    expect(res.entities.map((e) => [e.name, e.schema])).toEqual([['orders', 'shop'], ['invoices', 'billing']]);
    expect(res.relations[0].to).toEqual({ name: 'orders', schema: 'shop' });
    // `table.example.users` in a single-schema MySQL file is unqualified too.
    const single = `schema "example" {
  charset = "utf8mb4"
}
table "users" {
  schema = schema.example
  column "id" {
    type = int
  }
}
table "posts" {
  schema = schema.example
  column "author_id" {
    type = int
  }
  foreign_key "a" {
    columns     = [column.author_id]
    ref_columns = [table.example.users.column.id]
  }
  foreign_key "b" {
    columns     = [column.author_id]
    ref_columns = [table.users.column.id]
  }
}
`;
    const r1 = parse(single, 'schema.my.hcl');
    expect(r1.entities.map((e) => e.schema)).toEqual([undefined, undefined]);
    expect(r1.relations.map((x) => x.to)).toEqual([{ name: 'users' }, { name: 'users' }]);
  });

  it('resolves an unqualified table reference in the referencing table\'s schema first', () => {
    const text = `schema "app" {}
schema "audit" {}
table "users" {
  schema = schema.app
  column "id" {
    type = int
  }
}
table "users" {
  schema = schema.audit
  column "id" {
    type = int
  }
}
table "events" {
  schema = schema.audit
  column "user_id" {
    type = int
  }
  column "account_id" {
    type = int
  }
  foreign_key "user" {
    columns     = [column.user_id]
    ref_columns = [table.users.column.id]
  }
  foreign_key "account" {
    columns     = [column.account_id]
    ref_columns = [table.accounts.column.id]
  }
}
table "posts" {
  schema = schema.app
  column "event_id" {
    type = int
  }
  foreign_key "event" {
    columns     = [column.event_id]
    ref_columns = [table.events.column.id]
  }
}
`;
    const res = parse(text, 'schema.pg.hcl');
    expect(res.relations.map((x) => [x.name, x.to])).toEqual([
      ['user', { name: 'users', schema: 'audit' }], // two `users`: the one of the same schema
      ['account', { name: 'accounts', schema: 'audit' }], // defined elsewhere: same schema assumed
      ['event', { name: 'events', schema: 'audit' }], // the only `events` of the file
    ]);
  });

  it('uses no engine without a file-name hint', () => {
    expect(parse(MYSQL, 'schema.hcl').engines).toBeUndefined();
  });

  it('never throws on malformed input', () => {
    for (let i = 0; i < PG.length; i += 31) expect(() => parse(PG.slice(0, i))).not.toThrow();
    expect(() => parse('}}} table "x" { column "a" { type = ( } foreign_key { ref_columns = [table] } }')).not.toThrow();
    expect(() => parse('table "x" {\n  as = <<EOF\n unterminated')).not.toThrow();
    expect(() => parse('table "x" { c = "${a["b"]}" }')).not.toThrow();
  });
});

describe('atlas end-to-end', () => {
  const stats = { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false };

  it('merges a single-schema MySQL file with the unqualified tables of its migrations', () => {
    const hcl = `schema "example" {
  charset = "utf8mb4"
  collate = "utf8mb4_0900_ai_ci"
}
table "users" {
  schema = schema.example
  column "id" {
    type = int
  }
  primary_key {
    columns = [column.id]
  }
}
table "blog_posts" {
  schema = schema.example
  column "id" {
    type = int
  }
  column "author_id" {
    null = true
    type = int
  }
  primary_key {
    columns = [column.id]
  }
  foreign_key "author_fk" {
    columns     = [column.author_id]
    ref_columns = [table.users.column.id]
  }
}
`;
    const sql = 'CREATE TABLE `users` (`id` int NOT NULL AUTO_INCREMENT, PRIMARY KEY (`id`));\n' +
      'CREATE TABLE `blog_posts` (`id` int NOT NULL, `author_id` int NULL, PRIMARY KEY (`id`), ' +
      'CONSTRAINT `author_fk` FOREIGN KEY (`author_id`) REFERENCES `users` (`id`));\n';
    const model = buildModel({
      workspaceName: 'atlas',
      stats,
      results: [
        { file: 'schema.my.hcl', kind: 'atlas', result: parse(hcl, 'schema.my.hcl') },
        { file: 'migrations/1_init.sql', kind: 'sql', result: sqlParser.parse({ path: 'migrations/1_init.sql', text: sql }) },
      ],
    });
    expect(model.entities.map((e) => e.id)).toEqual(['blog_posts', 'users']);
    expect(model.relations.map((r) => [r.from, r.to])).toEqual([['blog_posts', 'users']]);
  });

  it('links an unqualified reference to the table of its own schema, not to a same-named one elsewhere', () => {
    const hcl = `schema "app" {}
table "users" {
  schema = schema.app
  column "id" {
    type = int
  }
}
table "blog_posts" {
  schema = schema.app
  column "author_id" {
    type = int
  }
  foreign_key "author_fk" {
    columns     = [column.author_id]
    ref_columns = [table.users.column.id]
  }
}
`;
    const model = buildModel({
      workspaceName: 'atlas',
      stats,
      results: [
        { file: 'schema.pg.hcl', kind: 'atlas', result: parse(hcl) },
        { file: 'migrations/2_other.sql', kind: 'sql', result: sqlParser.parse({ path: 'migrations/2_other.sql', text: 'CREATE TABLE users (id serial PRIMARY KEY, legacy text);' }) },
      ],
    });
    expect(model.relations.map((r) => [r.from, r.to])).toEqual([['app.blog_posts', 'app.users']]);
  });

  it('resolves tables across schemas with their keys and relations', () => {
    const model = buildModel({
      workspaceName: 'atlas',
      stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 1, truncated: false },
      results: [{ file: 'schema.pg.hcl', kind: 'atlas', result: parse(PG) }],
    });
    expect(model.entities.map((e) => e.id)).toEqual(['active_users', 'teams', 'users', 'auth.users']);
    const users = model.entities.find((e) => e.id === 'users')!;
    expect(users.columns.find((c) => c.name === 'team_id')!.references).toEqual({ entity: 'teams', column: 'id' });
    expect(users.columns.find((c) => c.name === 'status')!.enumRef).toBe('status');
    expect(users.engine).toBe('postgresql');
    expect(model.relations.find((x) => x.from === 'auth.users')).toMatchObject({ to: 'users', toColumns: ['id'], cardinality: 'many-to-one', kind: 'foreign-key', optional: false });
    expect(model.relations.find((x) => x.name === 'users_team_fk')).toMatchObject({ from: 'users', to: 'teams', onDelete: 'SET NULL', optional: true });
    expect(model.relations.find((x) => x.name === 'users_manager_fk')).toMatchObject({ from: 'users', to: 'users' });
    expect(model.sources).toEqual([{ kind: 'atlas', label: 'Atlas HCL', files: 1, entities: 4 }]);
  });
});
