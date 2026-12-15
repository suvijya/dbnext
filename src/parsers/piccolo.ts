/**
 * Piccolo ORM parser (`tables.py` and any module importing `piccolo`).
 *
 * `class Band(Table, tablename="music_band", schema="music", help_text="…")` with column classes
 * (`Varchar(length=100, unique=True)`, `Integer(default=0, null=True)`, `Serial`, `UUID`,
 * `Array(Varchar())`…), `ForeignKey(references=Manager | "self" | LazyTableReference("Manager", …))`
 * and `M2M(LazyTableReference("GenreToBand", …))`.
 *
 * Piccolo conventions applied: the default table name is the snake_case class name
 * (`GenreToBand` → `genre_to_band`); an `id` Serial primary key is added unless a column has
 * `primary_key=True`; columns are NOT NULL by default but foreign keys are nullable, with ON DELETE /
 * ON UPDATE CASCADE; a foreign key column is named after the attribute (no `_id` suffix);
 * `db_column_name` renames a column and `help_text` becomes a comment. `M2M` is not a column: it
 * names its join table (a regular Table with two foreign keys), and the relation targets the join
 * table's other foreign key. Columns of mixins and Table base classes of the same file are inherited;
 * mixins (plain classes with Piccolo columns) are also emitted as abstract bases, so tables of other
 * files that extend them inherit their columns through the resolver.
 *
 * `piccolo_conf.py` files only contribute the database engine (`PostgresEngine`, `SQLiteEngine`,
 * `CockroachEngine`). Auto-migration files are skipped (see {@link isMigration}).
 */

import type { Column, EngineId, EntityRef, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { emptyResult } from '../core/model';
import { column, pathSegments, type SchemaParser, sourceRef } from '../core/parser';
import { defaultTableName } from '../core/naming';
import type { Args } from '../core/text';
import { Code, stringValue } from '../core/text';
import { classMembers, docstring, findClasses, namedBool, namedString, namedText, positionalText, type PyClass, type PyMember, tail } from './shared/python';

const COLUMN_TYPES = new Set([
  'Varchar', 'Email', 'Char', 'Secret', 'Text', 'UUID', 'Integer', 'BigInt', 'SmallInt', 'Serial', 'BigSerial',
  'PrimaryKey', 'Timestamp', 'Timestamptz', 'Date', 'Time', 'Interval', 'Boolean', 'Numeric', 'Decimal', 'Real',
  'Float', 'DoublePrecision', 'JSON', 'JSONB', 'Bytea', 'Blob', 'Array', 'ForeignKey', 'M2M',
]);

const GENERATED_TYPES = new Set(['Serial', 'BigSerial', 'PrimaryKey']);

const ENGINES: Readonly<Record<string, EngineId>> = {
  PostgresEngine: 'postgresql',
  SQLiteEngine: 'sqlite',
  CockroachEngine: 'cockroachdb',
};

const ACTIONS: Readonly<Record<string, string>> = {
  cascade: 'CASCADE',
  restrict: 'RESTRICT',
  no_action: 'NO ACTION',
  set_null: 'SET NULL',
  set_default: 'SET DEFAULT',
};

export const piccoloParser: SchemaParser = {
  kind: 'piccolo',
  extensions: ['.py'],
  detect(file: SourceFile): boolean {
    const t = file.text;
    if (!t.includes('piccolo')) return false;
    if (!/^\s*(?:from\s+piccolo[.\s]|import\s+piccolo\b)/m.test(t)) return false;
    if (isMigration(file)) return false;
    return (
      /\(\s*(?:[\w.]+\s*,\s*)*(?:[\w.]*\.)?Table\b/.test(t) ||
      /\b(?:PostgresEngine|SQLiteEngine|CockroachEngine)\s*\(/.test(t) ||
      /^\s*from\s+piccolo\.columns\b/m.test(t)
    );
  },
  parse,
};

/**
 * Piccolo auto-migrations (`piccolo_migrations/*.py`, or any module using `MigrationManager`) hold
 * `class Manager(Table, tablename="manager"): pass` stubs for the tables they reference, including
 * ones dropped or renamed since: they are not the current schema.
 */
function isMigration(file: SourceFile): boolean {
  if (pathSegments(file.path.replace(/\\/g, '/')).includes('piccolo_migrations')) return true;
  return /^\s*(?:from\s+piccolo\.apps\.migrations[\w.]*\s+import\b[^\n]*\bMigrationManager\b|import\s+piccolo\.apps\.migrations\b)/m.test(file.text);
}

interface Field {
  name: string;
  column: string;
  mem: PyMember;
  args: Args;
}

function parse(file: SourceFile): ParseResult {
  const res = emptyResult('definition');
  if (isMigration(file)) return res;
  const code = new Code(file.text, 'python');
  engineHints(code, res);

  const classes = findClasses(code);
  const byName = new Map<string, PyClass>();
  for (const c of classes) if (!byName.has(c.name)) byName.set(c.name, c);
  const isTable = (c: PyClass, seen = new Set<string>()): boolean =>
    c.baseNames.some((b) => {
      if (b === 'Table') return true;
      const bc = byName.get(b);
      if (!bc || seen.has(b)) return false;
      seen.add(b);
      return isTable(bc, seen);
    });
  const tables = classes.filter((c) => isTable(c));
  const tableNames = new Set(tables.map((c) => c.name));

  // Columns declared directly in each class (memoised; mixins and tables alike).
  const own = new Map<PyClass, Field[]>();
  const fieldsOf = (c: PyClass): Field[] => {
    let f = own.get(c);
    if (!f) {
      f = [];
      for (const mem of classMembers(code, c)) {
        if (!mem.callBase || mem.callOpen === undefined || !COLUMN_TYPES.has(mem.callBase)) continue;
        const args = code.args(mem.callOpen);
        f.push({ name: mem.name, column: namedString(args, 'db_column_name') ?? mem.name, mem, args });
      }
      own.set(c, f);
    }
    return f;
  };

  for (const c of tables) {
    // Python MRO walked in reverse, as Piccolo does: base columns first, own columns last.
    const fields: Field[] = [];
    const unknownBases: string[] = [];
    const seen = new Set<string>([c.name]);
    const visit = (cls: PyClass) => {
      for (const b of [...cls.baseNames].reverse()) {
        if (b === 'Table' || NOT_MIXINS.has(b) || seen.has(b)) continue;
        seen.add(b);
        const bc = byName.get(b);
        if (bc) visit(bc);
        else unknownBases.push(b);
      }
      for (const f of fieldsOf(cls)) {
        const i = fields.findIndex((x) => x.name === f.name);
        if (i >= 0) fields.splice(i, 1);
        fields.push(f);
      }
    };
    visit(c);
    emitTable(file, code, res, c, fields, unknownBases, byName, tableNames, fieldsOf);
  }
  for (const c of classes) {
    if (tableNames.has(c.name) || !fieldsOf(c).length) continue;
    emitTable(file, code, res, c, fieldsOf(c), [], byName, tableNames, fieldsOf, true);
  }
  return res;
}

/** Bases that never carry Piccolo columns. */
const NOT_MIXINS = new Set(['object', 'Generic', 'ABC', 'Protocol']);

function emitTable(
  file: SourceFile,
  code: Code,
  res: ParseResult,
  c: PyClass,
  fields: Field[],
  unknownBases: string[],
  byName: Map<string, PyClass>,
  tableNames: Set<string>,
  fieldsOf: (c: PyClass) => Field[],
  abstract = false,
): void {
  const columns: Column[] = [];
  const indexes: IndexDef[] = [];
  const self: EntityRef = { model: c.name };
  for (const f of fields) {
    const { mem, args } = f;
    const src = sourceRef(file, mem.line);
    if (mem.callBase === 'M2M') {
      const rel = m2m(file, c, f, byName, tableNames, fieldsOf);
      if (rel) res.relations.push(rel);
      continue;
    }
    const help = namedString(args, 'help_text');
    const primary = namedBool(args, 'primary_key') === true || mem.callBase === 'PrimaryKey';
    const unique = namedBool(args, 'unique') === true;
    if (mem.callBase === 'ForeignKey') {
      const nullable = !primary && namedBool(args, 'null') !== false;
      const col = column(f.column, 'ForeignKey', { nullable, primaryKey: primary, unique, source: src });
      if (help) col.comment = help;
      columns.push(col);
      const target = fkTarget(positionalText(args, 0) ?? namedText(args, 'references'), c.name);
      const targetColumn = namedText(args, 'target_column');
      const rel: RawRelation = {
        from: self,
        fromColumns: [f.column],
        to: target,
        toColumns: targetColumn ? [tail(stringValue(targetColumn) ?? targetColumn)] : [],
        cardinality: unique ? 'one-to-one' : 'many-to-one',
        kind: 'orm',
        optional: nullable,
        navigation: f.name,
        onDelete: action(namedText(args, 'on_delete')),
        onUpdate: action(namedText(args, 'on_update')),
        source: src,
      };
      res.relations.push(rel);
    } else {
      let type = columnType(mem.callBase!, args);
      let isArray = false;
      if (mem.callBase === 'Array') {
        const inner = positionalText(args, 0) ?? namedText(args, 'base_column') ?? '';
        type = /^\s*([A-Za-z_][\w.]*)\s*\(/.exec(inner)?.[1].split('.').pop() ?? 'Array';
        isArray = true;
      }
      const col = column(f.column, type, {
        nullable: !primary && namedBool(args, 'null') === true,
        primaryKey: primary,
        unique,
        source: src,
      });
      if (isArray) col.isArray = true;
      if (GENERATED_TYPES.has(mem.callBase!)) col.generated = true;
      const def = namedText(args, 'default');
      if (def !== undefined) col.default = stringValue(def) ?? def;
      if (help) col.comment = help;
      columns.push(col);
    }
    if (namedBool(args, 'index') === true) indexes.push({ columns: [f.column], unique: false, source: src });
  }

  if (!abstract && !columns.some((x) => x.primaryKey)) {
    columns.unshift(column('id', 'Serial', { nullable: false, primaryKey: true, generated: true, source: sourceRef(file, c.line) }));
  }

  let tableName = stringValue(c.kw.get('tablename'));
  let schema = stringValue(c.kw.get('schema'));
  if (tableName?.includes('.') && !schema) [schema, tableName] = tableName.split('.', 2) as [string, string];
  const entity: RawEntity = {
    name: tableName ?? defaultTableName('piccolo', c.name),
    kind: 'table',
    modelName: c.name,
    nameCertainty: tableName ? 2 : 0,
    columns,
    source: sourceRef(file, c.line),
  };
  if (schema) entity.schema = schema;
  if (abstract) entity.abstract = true;
  if (indexes.length) entity.indexes = indexes;
  if (unknownBases.length) entity.extends = unknownBases; // mixins of other modules (copied when abstract)
  const comment = stringValue(c.kw.get('help_text')) ?? docstring(code, c);
  if (comment) entity.comment = comment;
  res.entities.push(entity);
}

/** `Varchar(length=100)` → `Varchar(100)`, other classes keep their name. */
function columnType(base: string, args: Args): string {
  if (base === 'Varchar' || base === 'Char') {
    const len = namedText(args, 'length') ?? positionalText(args, 0);
    return len && /^\d+$/.test(len.trim()) ? `${base}(${len.trim()})` : base;
  }
  return base;
}

function action(raw: string | undefined): string {
  return raw ? (ACTIONS[tail(raw).toLowerCase()] ?? tail(raw).toUpperCase()) : 'CASCADE';
}

/** Model referenced by `Manager`, `"self"`, `"music.tables.Manager"` or `LazyTableReference("Manager", …)`. */
function referencedModel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const lazy = /^\s*(?:[\w.]*\.)?LazyTableReference\s*\(([\s\S]*)\)\s*$/.exec(raw);
  if (lazy) {
    const named = /\btable_class_name\s*=\s*(["'])([^"']+)\1/.exec(lazy[1]);
    const first = /^\s*(["'])([^"']+)\1/.exec(lazy[1]);
    return named?.[2] ?? first?.[2];
  }
  const val = stringValue(raw) ?? raw.trim();
  return val ? tail(val) : undefined;
}

function fkTarget(raw: string | undefined, current: string): EntityRef {
  const model = referencedModel(raw);
  return { model: !model || model === 'self' ? current : model };
}

/**
 * `M2M(LazyTableReference("GenreToBand", …))`: the join table's foreign key that does not point back
 * at this table names the other side. Without the join table in this file nothing is emitted: the
 * resolver still recognises the join table from its two foreign keys.
 */
function m2m(
  file: SourceFile,
  c: PyClass,
  f: Field,
  byName: Map<string, PyClass>,
  tableNames: Set<string>,
  fieldsOf: (c: PyClass) => Field[],
): RawRelation | undefined {
  const joinName = referencedModel(positionalText(f.args, 0) ?? namedText(f.args, 'joining_table'));
  const join = joinName ? byName.get(joinName) : undefined;
  if (!join || !tableNames.has(join.name)) return undefined;
  const fks = fieldsOf(join).filter((x) => x.mem.callBase === 'ForeignKey');
  const targets = fks.map((x) => fkTarget(positionalText(x.args, 0) ?? namedText(x.args, 'references'), join.name).model!);
  const other = targets.find((t) => t !== c.name) ?? (targets.filter((t) => t === c.name).length > 1 ? c.name : undefined);
  if (!other) return undefined;
  return {
    from: { model: c.name },
    fromColumns: [],
    to: { model: other },
    toColumns: [],
    cardinality: 'many-to-many',
    kind: 'orm',
    through: { model: join.name },
    navigation: f.name,
    source: sourceRef(file, f.mem.line),
  };
}

function engineHints(code: Code, res: ParseResult): void {
  if (!/piccolo\.engine|PostgresEngine|SQLiteEngine|CockroachEngine/.test(code.text)) return;
  const seen = new Set<EngineId>();
  for (const m of code.masked.matchAll(/\b(PostgresEngine|SQLiteEngine|CockroachEngine)\s*\(/g)) {
    const engine = ENGINES[m[1]];
    if (seen.has(engine)) continue;
    seen.add(engine);
    (res.engines ??= []).push({ engine, line: code.lineAt(m.index), detail: `Piccolo ${m[1]}` });
  }
}
