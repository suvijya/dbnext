import { describe, expect, it } from 'vitest';
import { diffSchemas } from '../../src/core/diff';
import { diffToMigration } from '../../src/core/migrationSql';
import type { SchemaModel } from '../../src/core/model';
import { SQL_DIALECTS, toDdl } from '../../src/core/sqlgen';
import { AFTER, BEFORE, SHOP_SQL, fromPrisma, fromSql } from './sqlFixtures';

const before = fromSql(BEFORE);
const after = fromSql(AFTER);
const diff = diffSchemas(before, after);
const labels = { base: 'main', head: 'Working tree' };
const migrate = (dialect: (typeof SQL_DIALECTS)[number]) => diffToMigration(diff, before, after, { dialect, labels });

/** Statements that are not comments. */
const live = (sql: string) =>
  sql
    .split('\n')
    .filter((l) => l.trim() && !l.trimStart().startsWith('--'))
    .join('\n');

describe('diffToMigration golden files', () => {
  for (const dialect of SQL_DIALECTS) {
    it(`up and down as ${dialect}`, async () => {
      const m = migrate(dialect);
      await expect(m.up).toMatchFileSnapshot(`./golden/migration/users.${dialect}.up.sql`);
      await expect(m.down).toMatchFileSnapshot(`./golden/migration/users.${dialect}.down.sql`);
    });
  }
});

describe('diffToMigration', () => {
  it('writes a header with the labels, the dialect and a review reminder', () => {
    const { up, down } = migrate('postgresql');
    expect(up.split('\n').slice(0, 5)).toEqual([
      '-- DBNext migration (up), PostgreSQL',
      '-- From: main',
      '-- To:   Working tree',
      expect.stringMatching(/^-- Changes: 2 tables added, 1 table removed, 2 tables changed/),
      '-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.',
    ]);
    expect(down).toMatch(/^-- DBNext migration \(down: rollback of the up script\), PostgreSQL\n-- From: Working tree\n-- To:   main\n/);
    const empty = diffToMigration(diffSchemas(before, before), before, before, { dialect: 'mysql', labels });
    expect(empty.up).toContain('-- No schema changes.');
    expect(live(empty.up)).toBe('');
    expect(empty.warnings).toEqual([]);
  });

  it('suggests renames instead of dropping data', () => {
    const m = migrate('postgresql');
    expect(m.up).toContain('--   ALTER TABLE users RENAME COLUMN fullname TO full_name;');
    expect(m.up).toContain('--   ALTER TABLE old_logs RENAME TO logs;');
    expect(live(m.up)).not.toContain('DROP COLUMN fullname');
    expect(live(m.up)).not.toContain('DROP TABLE old_logs');
    expect(m.warnings).toContain('users.fullname -> users.full_name looks like a column rename: the rename is suggested in a comment and DROP COLUMN fullname is left commented out.');
    expect(m.warnings.some((w) => w.startsWith('old_logs -> logs looks like a table rename'))).toBe(true);
    expect(migrate('mysql').up).toContain('--   RENAME TABLE old_logs TO logs;');
    expect(migrate('sqlserver').up).toContain("--   EXEC sp_rename 'users.fullname', 'full_name', 'COLUMN';");
  });

  it('marks destructive statements', () => {
    const { up } = migrate('postgresql');
    expect(up).toContain('-- WARNING: destroys data (column legacy).\nALTER TABLE users DROP COLUMN legacy;');
    expect(up).toContain('-- WARNING: may destroy data: type text -> varchar(50) can fail or truncate existing values.\nALTER TABLE posts ALTER COLUMN title TYPE varchar(50) USING title::varchar(50);');
    const { down } = migrate('postgresql');
    expect(down).toContain('-- WARNING: destroys data (table tags).\nDROP TABLE tags;');
  });

  it('changes columns per dialect', () => {
    const pg = migrate('postgresql').up;
    expect(pg).toContain('ALTER TABLE users ALTER COLUMN age TYPE bigint USING age::bigint;');
    expect(pg).toContain('ALTER TABLE users ALTER COLUMN age SET DEFAULT 0;');
    expect(pg).toContain('ALTER TABLE users ALTER COLUMN age SET NOT NULL;');
    expect(pg).toContain("ALTER TABLE users ALTER COLUMN status SET DEFAULT 'inactive';");
    expect(pg).toContain('ALTER TABLE users ADD UNIQUE (email);');
    const my = migrate('mysql').up;
    expect(my).toContain('ALTER TABLE users MODIFY COLUMN age bigint NOT NULL DEFAULT 0;');
    expect(my).toContain("ALTER TABLE users MODIFY COLUMN status enum('active','inactive','banned') NOT NULL DEFAULT 'inactive';");
    const ms = migrate('sqlserver').up;
    expect(ms).toContain('ALTER TABLE users ALTER COLUMN age bigint NOT NULL;');
    expect(ms).toContain('ALTER TABLE users ADD DEFAULT 0 FOR age;');
    expect(ms).toContain('ALTER TABLE users ADD full_name nvarchar(max);');
  });

  it('handles enums: ADD VALUE outside the transaction, a warning for removed values', () => {
    const up = migrate('postgresql').up;
    expect(up.indexOf("ALTER TYPE user_status ADD VALUE IF NOT EXISTS 'banned' AFTER 'inactive';")).toBeLessThan(up.indexOf('BEGIN;'));
    const down = diffToMigration(diffSchemas(after, before), after, before, { dialect: 'postgresql' });
    expect(down.warnings).toContain('Enum user_status: PostgreSQL cannot remove values (banned); recreate the type to drop them.');
  });

  it('drops and adds foreign keys, warning when the name is a guess', () => {
    const pg = migrate('postgresql');
    expect(pg.up).toContain('ALTER TABLE posts DROP CONSTRAINT posts_author_id_fkey;');
    expect(pg.up).toContain('ALTER TABLE posts ADD FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE CASCADE;');
    expect(pg.up).toContain('ALTER TABLE posts ADD FOREIGN KEY (editor_id) REFERENCES users (id);');
    expect(pg.warnings).toContain('Foreign key posts(author_id) -> users(id) has no declared name: dropped as posts_author_id_fkey, the PostgreSQL default. Check the actual name.');
    expect(migrate('mysql').up).toContain('ALTER TABLE posts DROP FOREIGN KEY posts_ibfk_1;');
    // SQL Server names are random: looked up in the catalog at run time
    expect(migrate('sqlserver').up).toContain("SET @dbnext_name = (SELECT TOP 1 fk.name FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id WHERE fk.parent_object_id = OBJECT_ID('posts')");
    expect(migrate('sqlserver').warnings.some((w) => w.includes('has no declared name'))).toBe(false);
  });

  it('uses declared constraint names without a warning', () => {
    const a = fromSql('CREATE TABLE a (id int PRIMARY KEY);\nCREATE TABLE b (id int PRIMARY KEY, a_id int, CONSTRAINT b_a_fk FOREIGN KEY (a_id) REFERENCES a (id));');
    const b = fromSql('CREATE TABLE a (id int PRIMARY KEY);\nCREATE TABLE b (id int PRIMARY KEY, a_id int);');
    const m = diffToMigration(diffSchemas(a, b), a, b, { dialect: 'postgresql' });
    expect(m.up).toContain('ALTER TABLE b DROP CONSTRAINT b_a_fk;');
    expect(m.warnings).toEqual([]);
    expect(diffToMigration(diffSchemas(a, b), a, b, { dialect: 'mysql' }).up).toContain('ALTER TABLE b DROP FOREIGN KEY b_a_fk;');
  });

  it('wraps scripts in a transaction where the engine allows it', () => {
    expect(live(migrate('postgresql').up)).toMatch(/^ALTER TYPE[^\n]*\nBEGIN;\n[\s\S]*\nCOMMIT;$/);
    expect(live(migrate('sqlserver').up)).toMatch(/^SET XACT_ABORT ON;\nBEGIN TRANSACTION;\n[\s\S]*\nCOMMIT TRANSACTION;$/);
    expect(live(migrate('sqlite').up)).toMatch(/^PRAGMA foreign_keys = OFF;\nBEGIN TRANSACTION;\n[\s\S]*\nPRAGMA foreign_key_check;\nCOMMIT;\nPRAGMA foreign_keys = ON;$/);
    expect(migrate('mysql').up).toContain('-- MySQL commits every DDL statement on its own');
    expect(live(migrate('mysql').up)).not.toMatch(/BEGIN|COMMIT/);
  });

  it('rebuilds SQLite tables for changes ALTER TABLE cannot make', () => {
    const { up, warnings } = migrate('sqlite');
    expect(up).toContain('CREATE TABLE new_users (');
    expect(up).toContain('INSERT INTO new_users (id, email, full_name, status, age)\n  SELECT id, email, fullname, status, COALESCE(age, 0) FROM users;');
    expect(up).toContain('DROP TABLE users;\nALTER TABLE new_users RENAME TO users;');
    expect(up).toContain('-- WARNING: destroys data (columns not copied: legacy).');
    expect(warnings).toContain('users.fullname -> full_name looks like a column rename: the rebuild copies fullname into full_name.');
    // plain additions do not need a rebuild
    const a = fromSql('CREATE TABLE t (id integer PRIMARY KEY, name text);');
    const b = fromSql("CREATE TABLE t (id integer PRIMARY KEY, name text, note text DEFAULT 'x');");
    expect(live(diffToMigration(diffSchemas(a, b), a, b, { dialect: 'sqlite' }).up)).toContain("ALTER TABLE t ADD COLUMN note text DEFAULT 'x';");
  });

  it('orients the live database comparison as "make the database match the code"', () => {
    // base = what the database has, head = the code
    const database = fromSql('CREATE TABLE users (id int PRIMARY KEY, email text);');
    const code = fromSql('CREATE TABLE users (id int PRIMARY KEY, email text, name text);');
    const m = diffToMigration(diffSchemas(database, code), database, code, {
      dialect: 'postgresql',
      labels: { base: 'live database shop', head: 'code' },
      purpose: 'Makes live database shop match the schema defined in the code.',
    });
    expect(m.up).toContain('-- From: live database shop\n-- To:   code\n-- Makes live database shop match the schema defined in the code.');
    expect(m.up).toContain('ALTER TABLE users ADD COLUMN name text;');
    expect(m.down).toContain('ALTER TABLE users DROP COLUMN name;');
  });

  it('quotes identifiers in migrations', () => {
    const a = fromSql('CREATE TABLE "Order" (id int PRIMARY KEY, "user" text);');
    const b = fromSql('CREATE TABLE "Order" (id int PRIMARY KEY, "user" varchar(20), "group" int);');
    const d = diffSchemas(a, b);
    expect(diffToMigration(d, a, b, { dialect: 'postgresql' }).up).toContain('ALTER TABLE "Order" ADD COLUMN "group" integer;');
    expect(diffToMigration(d, a, b, { dialect: 'mysql' }).up).toContain('ALTER TABLE `Order` MODIFY COLUMN user varchar(20);');
    expect(diffToMigration(d, a, b, { dialect: 'sqlserver' }).up).toContain('ALTER TABLE [Order] ALTER COLUMN [user] nvarchar(20) NULL;');
  });

  it('adds tables in dependency order with cycles closed afterwards', () => {
    const a = fromSql('CREATE TABLE base (id int PRIMARY KEY);');
    const b = fromSql(`CREATE TABLE base (id int PRIMARY KEY);
CREATE TABLE x (id int PRIMARY KEY, y_id int, base_id int REFERENCES base (id));
CREATE TABLE y (id int PRIMARY KEY, x_id int REFERENCES x (id));
ALTER TABLE x ADD FOREIGN KEY (y_id) REFERENCES y (id);`);
    const up = diffToMigration(diffSchemas(a, b), a, b, { dialect: 'postgresql' }).up;
    expect(up.indexOf('CREATE TABLE y')).toBeLessThan(up.indexOf('CREATE TABLE x'));
    expect(up).toContain('ALTER TABLE y ADD FOREIGN KEY (x_id) REFERENCES x (id);');
    const down = diffToMigration(diffSchemas(b, a), b, a, { dialect: 'postgresql' }).up;
    // the cycle is broken before the tables are dropped
    expect(down.indexOf('DROP CONSTRAINT')).toBeLessThan(down.indexOf('DROP TABLE'));
  });
});

type Sqlite = typeof import('node:sqlite');

/** node:sqlite (Node 22.5+); undefined where this Node has no SQLite. */
function loadSqlite(): Sqlite | undefined {
  try {
    return typeof process.getBuiltinModule === 'function' ? (process.getBuiltinModule('node:sqlite') as Sqlite | undefined) : undefined;
  } catch {
    return undefined;
  }
}
const sqlite = loadSqlite();

describe.skipIf(!sqlite)('generated SQLite runs on SQLite', () => {
  const open = () => {
    const db = new sqlite!.DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');
    return db;
  };
  type Db = ReturnType<typeof open>;
  const columns = (db: Db, table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string; notnull: number; dflt_value: string | null; pk: number }[]).map((c) => ({
      name: c.name,
      // SQLite upper-cases some type names (INTEGER, TEXT) and keeps the others as written
      type: c.type.toLowerCase(),
      notnull: c.notnull,
      dflt: c.dflt_value,
      pk: c.pk,
    }));
  const fks = (db: Db, table: string) =>
    (db.prepare(`PRAGMA foreign_key_list(${table})`).all() as { table: string; from: string; to: string; on_delete: string }[])
      .map((f) => `${f.from}->${f.table}.${f.to} ${f.on_delete}`)
      .sort();
  const tables = (db: Db) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);

  it('executes the DDL of a schema with a cycle, enums, defaults and a composite key', () => {
    const db = open();
    db.exec(toDdl(fromSql(SHOP_SQL), { dialect: 'sqlite' }));
    expect(tables(db)).toEqual(['comments', 'invoice', 'post_tags', 'posts', 'tags', 'users', 'x', 'y']);
    db.exec("INSERT INTO users (email) VALUES ('a@example.com');");
    db.exec("INSERT INTO posts (author_id, title) VALUES (1, 'Hello');");
    db.exec("INSERT INTO tags (id, name) VALUES (1, 'news'); INSERT INTO post_tags (post_id, tag_id) VALUES (1, 1);");
    const user = db.prepare('SELECT id, status, is_ok, created_at FROM users').get() as { id: number; status: string; is_ok: number; created_at: string };
    expect(user).toMatchObject({ id: 1, status: 'active', is_ok: 1 });
    expect(user.created_at).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    // constraints are real
    expect(() => db.exec("INSERT INTO users (email, status) VALUES ('b@example.com', 'nope');")).toThrow(/CHECK/);
    expect(() => db.exec("INSERT INTO users (email) VALUES ('a@example.com');")).toThrow(/UNIQUE/);
    expect(() => db.exec('INSERT INTO post_tags (post_id, tag_id) VALUES (1, 99);')).toThrow(/FOREIGN KEY/);
    expect(() => db.exec('INSERT INTO post_tags (post_id, tag_id) VALUES (1, 1);')).toThrow(/UNIQUE|PRIMARY/);
    db.exec('DELETE FROM posts;');
    expect(db.prepare('SELECT count(*) AS n FROM post_tags').get()).toEqual({ n: 0 });
    expect(fks(db, 'y')).toEqual(['x_id->x.id NO ACTION']);
    expect(fks(db, 'comments')).toEqual(['parent_id->comments.id SET NULL']);
    db.close();
  });

  it('runs the migration up script on a database holding data', () => {
    const db = open();
    db.exec(toDdl(before, { dialect: 'sqlite' }));
    db.exec(`INSERT INTO users (email, fullname, status, legacy, age) VALUES ('a@example.com', 'Ada', 'active', 7, NULL), ('b@example.com', 'Bob', 'inactive', 8, 40);
INSERT INTO posts (id, author_id, title, body) VALUES (1, 1, 'Hello', 'x'), (2, 2, 'World', 'y');
INSERT INTO old_logs (id, message, level) VALUES (1, 'boot', 1);`);
    db.exec(migrate('sqlite').up);

    expect(columns(db, 'users')).toEqual([
      { name: 'id', type: 'integer', notnull: 1, dflt: null, pk: 1 },
      { name: 'email', type: 'varchar(255)', notnull: 1, dflt: null, pk: 0 },
      { name: 'full_name', type: 'text', notnull: 0, dflt: null, pk: 0 },
      { name: 'status', type: 'text', notnull: 1, dflt: "'inactive'", pk: 0 },
      { name: 'age', type: 'integer', notnull: 1, dflt: '0', pk: 0 },
      { name: 'created_at', type: 'datetime', notnull: 0, dflt: 'CURRENT_TIMESTAMP', pk: 0 },
    ]);
    expect(fks(db, 'posts')).toEqual(['author_id->users.id CASCADE', 'editor_id->users.id NO ACTION']);
    // data survived, the probable rename was copied, NULLs filled for the new NOT NULL
    expect(db.prepare('SELECT id, email, full_name, status, age FROM users ORDER BY id').all()).toEqual([
      { id: 1, email: 'a@example.com', full_name: 'Ada', status: 'active', age: 0 },
      { id: 2, email: 'b@example.com', full_name: 'Bob', status: 'inactive', age: 40 },
    ]);
    expect(db.prepare('SELECT id, author_id, title FROM posts ORDER BY id').all()).toEqual([
      { id: 1, author_id: 1, title: 'Hello' },
      { id: 2, author_id: 2, title: 'World' },
    ]);
    // the old table is kept (rename suggested, DROP commented out); the new ones exist
    expect(tables(db)).toEqual(['logs', 'old_logs', 'posts', 'tags', 'users']);
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
    expect(indexes).toEqual(['posts_author_idx']);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    // the new constraints hold
    expect(() => db.exec("INSERT INTO users (email, status) VALUES ('c@example.com', 'gone');")).toThrow(/CHECK/);
    db.exec("INSERT INTO users (email, status) VALUES ('c@example.com', 'banned');");
    db.exec('DELETE FROM users WHERE id = 1;');
    expect(db.prepare('SELECT count(*) AS n FROM posts').get()).toEqual({ n: 1 });

    // the rollback refuses to drop an enum value still in use, inside its transaction...
    expect(() => db.exec(migrate('sqlite').down)).toThrow(/CHECK constraint failed/);
    db.exec('ROLLBACK; PRAGMA foreign_keys = ON;');
    expect(columns(db, 'users').map((c) => c.name)).toContain('full_name');
    // ...and brings the old shape back once it is not
    db.exec("DELETE FROM users WHERE status = 'banned';");
    db.exec(migrate('sqlite').down);
    expect(columns(db, 'users').map((c) => c.name)).toEqual(['id', 'email', 'fullname', 'status', 'legacy', 'age']);
    expect(db.prepare('SELECT fullname FROM users WHERE id = 2').get()).toEqual({ fullname: 'Bob' });
    expect(fks(db, 'posts')).toEqual(['author_id->users.id NO ACTION']);
    db.close();
  });
});

/** Tables, columns, keys and relations, for comparing two models. */
function shape(m: SchemaModel) {
  return {
    tables: m.entities
      .filter((e) => e.kind === 'table' && !e.external)
      .map((e) => ({
        id: e.id,
        columns: e.columns.map((c) => `${c.name}${c.primaryKey ? ' pk' : ''}${c.nullable === false || c.primaryKey ? ' not null' : ''}${c.unique ? ' unique' : ''}`),
        indexes: e.indexes.map((i) => `${i.unique ? 'unique ' : ''}${i.columns.join(',')}`).sort(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    relations: m.relations
      .filter((r) => r.kind !== 'inferred' && r.cardinality !== 'many-to-many')
      .map((r) => `${r.from}(${r.fromColumns.join(',')})->${r.to}(${r.toColumns.join(',')}) ${(r.onDelete ?? '').toUpperCase()}`)
      .sort(),
  };
}

describe('round trip through the SQL parser', () => {
  const fixtures: [string, () => SchemaModel][] = [
    ['shop (PostgreSQL DDL)', () => fromSql(SHOP_SQL)],
    ['users before and after (PostgreSQL DDL)', () => fromSql(BEFORE + AFTER.replace(/\b(users|posts|logs|tags|user_status)\b/g, 'v2_$1'))],
    [
      'blog (Prisma)',
      () =>
        fromPrisma(`
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
model User {
  id      Int      @id @default(autoincrement())
  email   String   @unique
  name    String?
  posts   Post[]
  profile Profile?
}
model Profile {
  id     Int     @id @default(autoincrement())
  bio    String?
  userId Int     @unique
  user   User    @relation(fields: [userId], references: [id])
}
model Post {
  id        Int      @id @default(autoincrement())
  title     String
  createdAt DateTime @default(now())
  authorId  Int
  author    User     @relation(fields: [authorId], references: [id], onDelete: Cascade)
  tags      TagOnPost[]
}
model Tag {
  id    Int    @id
  name  String @unique
  posts TagOnPost[]
}
model TagOnPost {
  postId Int
  tagId  Int
  post   Post @relation(fields: [postId], references: [id])
  tag    Tag  @relation(fields: [tagId], references: [id])
  @@id([postId, tagId])
  @@index([tagId])
}
`),
    ],
    [
      'cycle and composite foreign key (MySQL DDL)',
      () =>
        fromSql(`
CREATE TABLE region (country char(2) NOT NULL, code varchar(10) NOT NULL, name varchar(100), PRIMARY KEY (country, code));
CREATE TABLE store (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, country char(2) NOT NULL, region_code varchar(10) NOT NULL, manager_id int,
  CONSTRAINT store_region_fk FOREIGN KEY (country, region_code) REFERENCES region (country, code) ON DELETE RESTRICT);
CREATE TABLE employee (id int NOT NULL AUTO_INCREMENT PRIMARY KEY, store_id int NOT NULL, email varchar(255) NOT NULL UNIQUE,
  FOREIGN KEY (store_id) REFERENCES store (id) ON DELETE CASCADE, KEY employee_store_idx (store_id));
ALTER TABLE store ADD CONSTRAINT store_manager_fk FOREIGN KEY (manager_id) REFERENCES employee (id) ON DELETE SET NULL;
`),
    ],
  ];

  for (const [name, make] of fixtures) {
    for (const dialect of ['postgresql', 'mysql'] as const) {
      it(`${name} via ${dialect}`, () => {
        const model = make();
        expect(model.entities.length).toBeGreaterThan(1);
        const again = fromSql(toDdl(model, { dialect }));
        const a = shape(model);
        const b = shape(again);
        expect(b.tables.map((t) => t.id)).toEqual(a.tables.map((t) => t.id));
        for (const [i, t] of a.tables.entries()) expect(b.tables[i].columns.map((c) => c.toLowerCase()), t.id).toEqual(t.columns.map((c) => c.toLowerCase()));
        expect(b.relations.map((r) => r.toLowerCase())).toEqual(a.relations.map((r) => r.toLowerCase()));
      });
    }
  }
});
