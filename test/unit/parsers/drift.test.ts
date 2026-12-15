import { describe, expect, it } from 'vitest';
import type { FileResult, RawEntity, SchemaModel } from '../../../src/core/model';
import { buildModel } from '../../../src/core/resolve';
import { parseFile } from '../../../src/core/scan';
import { registry } from '../../../src/parsers';
import { driftParser } from '../../../src/parsers/drift';
import { sqlParser } from '../../../src/parsers/sql';

const parse = (text: string, path = 'lib/database/tables.dart') => driftParser.parse({ path, text });
const entity = (r: { entities: RawEntity[] }, name: string) => r.entities.find((e) => e.name === name)!;
const cols = (e: { columns: { name: string }[] }) => e.columns.map((c) => c.name);
const col = (e: { columns: { name: string }[] }, name: string) => e.columns.find((c) => c.name === name)! as RawEntity['columns'][number];

function model(files: Record<string, string>): SchemaModel {
  const results: FileResult[] = [];
  for (const [path, text] of Object.entries(files)) results.push(...parseFile({ path, text }, registry).results);
  return buildModel({
    workspaceName: 't', results, engineHints: [], warnings: [], inferRelations: false, now: new Date(0),
    stats: { filesFound: 1, filesRead: 1, filesParsed: 1, durationMs: 0, truncated: false },
  });
}

const TABLES = `import 'package:drift/drift.dart';

part 'database.g.dart';

enum Priority { low, medium, high }

mixin TimestampColumns on Table {
  DateTimeColumn get createdAt => dateTime().withDefault(currentDateAndTime)();
}

abstract class BaseTable extends Table {
  IntColumn get id => integer().autoIncrement()();
}

/// Todo categories.
@DataClassName('Category')
class Categories extends Table with TimestampColumns {
  IntColumn get id => integer().autoIncrement()();
  TextColumn get name => text().withLength(min: 1, max: 50).unique()();
  TextColumn get description => text().named('body').nullable()();
  BoolColumn get isDefault => boolean().withDefault(const Constant(false))();
  // IntColumn get ghost => integer()();
}

@TableIndex(name: 'todo_title', columns: {#title, #category})
@TableIndex.sql('CREATE UNIQUE INDEX todo_slug ON todos (slug)')
class TodoItems extends BaseTable {
  TextColumn get title => text()();
  TextColumn get slug => text()();
  IntColumn get category =>
      integer().nullable().references(Categories, #id, onDelete: KeyAction.cascade)();
  IntColumn get priority => intEnum<Priority>()();
  IntColumn get owner => integer().customConstraint('NOT NULL REFERENCES users(id) ON DELETE CASCADE')();
  RealColumn get score => real().nullable()();
  TextColumn get summary => text().generatedAs(title + slug)();
  TextColumn get note => text().withDefault(const Constant('n/a; {x}'))();

  String get notAColumn => 'x';

  @override
  String get tableName => 'todos';
}

class Users extends Table {
  IntColumn get id => integer()();
  TextColumn get email => text()();
  IntColumn get tenant => integer()();

  @override
  Set<Column> get primaryKey => {id, tenant};

  @override
  List<Set<Column>> get uniqueKeys => [
        {email, tenant},
      ];

  @override
  List<String> get customConstraints => [
        'FOREIGN KEY (tenant) REFERENCES tenants (id) ON DELETE RESTRICT',
      ];
}

class NotATable {
  IntColumn get id => integer()();
}

@DriftDatabase(tables: [Categories, TodoItems, Users])
class AppDatabase extends _$AppDatabase {
  AppDatabase(QueryExecutor e) : super(e);

  @override
  int get schemaVersion => 1;
}
`;

describe('driftParser.detect', () => {
  it('claims Dart files with Drift tables', () => {
    expect(driftParser.detect({ path: 'lib/database/tables.dart', text: TABLES })).toBe(true);
    expect(driftParser.detect({ path: 'lib/tables.dart', text: "import 'package:moor/moor.dart';\nclass Users extends Table { IntColumn get id => integer()(); }" })).toBe(true);
  });

  it('does not claim generated code, Flutter widgets or plain Dart classes', () => {
    expect(driftParser.detect({ path: 'lib/database/database.g.dart', text: TABLES })).toBe(false);
    expect(driftParser.detect({ path: 'lib/database/tables.drift.dart', text: TABLES })).toBe(false);
    expect(driftParser.detect({ path: 'lib/home.dart', text: "import 'package:flutter/material.dart';\nclass Home extends StatelessWidget { Widget build(BuildContext c) => Table(children: []); }" })).toBe(false);
    expect(driftParser.detect({ path: 'lib/user.dart', text: 'class User { final int id; User(this.id); }' })).toBe(false);
  });
});

describe('driftParser – tables and columns', () => {
  const r = parse(TABLES);

  it('names tables in snake_case unless tableName is overridden; model names are the classes', () => {
    const tables = r.entities.filter((e) => !e.abstract);
    expect(tables.map((e) => [e.name, e.modelName, e.nameCertainty])).toEqual([
      ['categories', 'Categories', 0],
      ['todos', 'TodoItems', 2],
      ['users', 'Users', 0],
    ]);
    expect(entity(r, 'categories').comment).toBe('Todo categories. Row class Category.');
  });

  it('reads builders, snake_case / named() column names, nullability, keys, unique and defaults', () => {
    const c = entity(r, 'categories');
    expect(cols(c)).toEqual(['id', 'name', 'body', 'is_default']);
    expect(col(c, 'id')).toMatchObject({ type: 'integer', primaryKey: true, generated: true, nullable: false });
    expect(col(c, 'name')).toMatchObject({ type: 'text', nullable: false, unique: true });
    expect(col(c, 'body')).toMatchObject({ nullable: true });
    expect(col(c, 'is_default')).toMatchObject({ type: 'boolean', default: 'false' });
    const t = entity(r, 'todos');
    expect(cols(t)).toEqual(['title', 'slug', 'category', 'priority', 'owner', 'score', 'summary', 'note']);
    expect(col(t, 'priority')).toMatchObject({ type: 'intEnum<Priority>', enumRef: 'Priority', nullable: false });
    expect(col(t, 'owner')).toMatchObject({ nullable: false });
    expect(col(t, 'summary')).toMatchObject({ generated: true });
    expect(col(t, 'note')).toMatchObject({ default: 'n/a; {x}' });
    expect(r.enums).toEqual([expect.objectContaining({ name: 'Priority', values: ['low', 'medium', 'high'] })]);
  });

  it('reads primaryKey, uniqueKeys and @TableIndex overrides', () => {
    const u = entity(r, 'users');
    expect(u.columns.filter((c) => c.primaryKey).map((c) => c.name)).toEqual(['id', 'tenant']);
    expect(u.indexes!.map((i) => [i.columns, i.unique])).toEqual([[['email', 'tenant'], true]]);
    expect(entity(r, 'todos').indexes!.map((i) => [i.name, i.columns, i.unique])).toEqual([
      ['todo_title', ['title', 'category'], false],
      ['todo_slug', ['slug'], true],
    ]);
  });

  it('reads references(), customConstraint REFERENCES and table-level FOREIGN KEY constraints', () => {
    expect(r.relations).toEqual([
      expect.objectContaining({ from: { model: 'TodoItems' }, fromColumns: ['category'], to: { model: 'Categories' }, toColumns: ['id'], onDelete: 'CASCADE', kind: 'foreign-key' }),
      expect.objectContaining({ from: { model: 'TodoItems' }, fromColumns: ['owner'], to: { name: 'users' }, toColumns: ['id'], onDelete: 'CASCADE' }),
      expect.objectContaining({ from: { model: 'Users' }, fromColumns: ['tenant'], to: { name: 'tenants' }, toColumns: ['id'], onDelete: 'RESTRICT' }),
    ]);
  });

  it('emits mixins and abstract base tables as abstract entities the tables extend', () => {
    expect(entity(r, 'TimestampColumns')).toMatchObject({ abstract: true, columns: [expect.objectContaining({ name: 'created_at', default: 'CURRENT_TIMESTAMP' })] });
    expect(entity(r, 'BaseTable')).toMatchObject({ abstract: true });
    expect(entity(r, 'categories').extends).toEqual(['TimestampColumns']);
    expect(entity(r, 'todos').extends).toEqual(['BaseTable']);
  });

  it('ignores non-table classes and the database class, which gives the engine hint', () => {
    expect(r.entities.some((e) => e.modelName === 'NotATable' || e.modelName === 'AppDatabase')).toBe(false);
    expect(r.engines).toEqual([expect.objectContaining({ engine: 'sqlite', detail: 'Drift database' })]);
  });
});

describe('driftParser – edge cases', () => {
  it('reads block-bodied getters, late final columns and tables extending a base of another file', () => {
    const text = `import 'package:drift/drift.dart';
import 'base.dart';

class Notes extends AppTable {
  IntColumn get id {
    return integer().autoIncrement()();
  }

  late final body = text().nullable()();

  @override
  bool get withoutRowId => true;
}
`;
    const r = parse(text);
    expect(r.entities.map((e) => [e.name, e.extends])).toEqual([['notes', ['AppTable']]]);
    expect(cols(r.entities[0])).toEqual(['id', 'body']);
    expect(col(r.entities[0], 'id')).toMatchObject({ primaryKey: true });
    expect(col(r.entities[0], 'body')).toMatchObject({ type: 'text', nullable: true });
    expect(r.entities[0].comment).toBe('WITHOUT ROWID.');
  });

  it('is not confused by strings, interpolation and comments', () => {
    const text = `import 'package:drift/drift.dart';

/* class Ghosts extends Table { IntColumn get id => integer()(); } */
class Messages extends Table {
  TextColumn get body => text().withDefault(Constant('class X extends Table { \${1 + 1} }'))();
  TextColumn get raw => text().withDefault(const Constant(r'C:\\path'))();
}
`;
    const r = parse(text);
    expect(r.entities.map((e) => e.name)).toEqual(['messages']);
    expect(cols(r.entities[0])).toEqual(['body', 'raw']);
  });

  it('never throws on half-typed files', () => {
    for (let i = 0; i < TABLES.length; i += 41) expect(() => parse(TABLES.slice(0, i))).not.toThrow();
  });
});

describe('.drift files (SQL parser)', () => {
  const DRIFT = `import 'todos.dart';
import 'converters.dart';

CREATE TABLE categories (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color INTEGER NOT NULL MAPPED BY \`const ColorConverter()\`
) AS Category;

CREATE TABLE todo_entries (
  id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
  description TEXT NOT NULL,
  category INTEGER REFERENCES categories (id) ON DELETE CASCADE,
  status ENUM(TodoStatus) NOT NULL,
  due_date DATETIME
);

CREATE INDEX todo_category ON todo_entries (category);

-- named queries are not schema
entriesInCategory: SELECT * FROM todo_entries WHERE category = ?;
countEntries(:id AS INTEGER): SELECT COUNT(*) FROM todo_entries WHERE category = :id;
`;

  it('are parsed as SQLite DDL', () => {
    const file = { path: 'lib/database/tables.drift', text: DRIFT };
    expect(sqlParser.detect(file)).toBe(true);
    const r = sqlParser.parse(file);
    expect(r.entities.filter((e) => !e.partial).map((e) => e.name)).toEqual(['categories', 'todo_entries']);
    expect(r.entities.find((e) => e.partial)?.indexes).toEqual([expect.objectContaining({ name: 'todo_category', columns: ['category'] })]);
    expect(r.entities[1].columns.map((c) => c.name)).toEqual(['id', 'description', 'category', 'status', 'due_date']);
    expect(r.relations).toEqual([expect.objectContaining({ fromColumns: ['category'], to: expect.objectContaining({ name: 'categories' }), onDelete: 'CASCADE' })]);
    expect(r.engines?.[0]).toMatchObject({ engine: 'sqlite', detail: 'Drift (.drift) file' });
  });
});

describe('Drift end to end', () => {
  it('merges tables, mixins and references across Dart files', () => {
    const m = model({
      'lib/database/mixins.dart': `import 'package:drift/drift.dart';

mixin AutoIncrementingPrimaryKey on Table {
  IntColumn get id => integer().autoIncrement()();
}
`,
      'lib/database/tables.dart': `import 'package:drift/drift.dart';
import 'mixins.dart';

class TodoCategories extends Table with AutoIncrementingPrimaryKey {
  TextColumn get name => text()();
}

class TodoItems extends Table with AutoIncrementingPrimaryKey {
  TextColumn get title => text().withLength(min: 6, max: 32)();
  IntColumn get category => integer().nullable().references(TodoCategories, #id)();
}
`,
      'lib/database/database.dart': `import 'package:drift/drift.dart';
import 'tables.dart';

part 'database.g.dart';

@DriftDatabase(tables: [TodoItems, TodoCategories])
class AppDatabase extends _$AppDatabase {
  AppDatabase(super.e);
  @override
  int get schemaVersion => 1;
}
`,
      'lib/database/database.g.dart': `part of 'database.dart';
class $TodoItemsTable extends TodoItems with TableInfo<$TodoItemsTable, TodoItem> {
  late final GeneratedColumn<int> id = GeneratedColumn<int>('id', aliasedName, false);
}
`,
    });
    expect(m.entities.map((e) => e.name).sort()).toEqual(['todo_categories', 'todo_items']);
    const items = m.entities.find((e) => e.name === 'todo_items')!;
    const cats = m.entities.find((e) => e.name === 'todo_categories')!;
    expect(items.columns.map((c) => c.name)).toEqual(['id', 'title', 'category']);
    expect(items.columns[0]).toMatchObject({ primaryKey: true });
    expect(m.relations).toEqual([expect.objectContaining({ from: items.id, fromColumns: ['category'], to: cats.id, toColumns: ['id'] })]);
    expect(m.engines.map((e) => e.id)).toEqual(['sqlite']);
  });
});
