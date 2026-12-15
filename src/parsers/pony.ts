/**
 * Pony ORM parser (`.py`).
 *
 * `class Person(db.Entity)` with `PrimaryKey(int, auto=True)`, `Required(str, unique=True)`,
 * `Optional(int)`, `Set('Car')`, `Discriminator(str)`, `composite_key(a, b)`,
 * `composite_index(a, b)` and composite `PrimaryKey(a, b)`; `_table_ = 'people'` or
 * `_table_ = ('schema', 'people')`.
 *
 * Pony conventions applied (pony/orm/core.py, dbapiprovider.py):
 *  - the table name defaults to the entity class name; an `id` int auto primary key is added
 *    when no `PrimaryKey` is declared;
 *  - `Optional(str)` (and the other string types) is NOT NULL (Pony stores `''`) unless
 *    `nullable=True`; other `Optional` attributes are nullable; attributes of subclasses are
 *    nullable;
 *  - a reference column is named after the attribute (`owner = Required(Person)` → column `owner`,
 *    or `column='owner_id'`);
 *  - relationships are declared on both sides and paired (by `reverse=` or by target): `Set` ↔
 *    `Required`/`Optional` puts the foreign key on the single side; `Set` ↔ `Set` is many-to-many
 *    through a join table named `<EntityA>_<EntityB>` with the two entity names in alphabetical
 *    order (`<Entity>_<attr>` for a symmetric `Set`), unless `table=` names it (PostgreSQL lower-cases
 *    it); one-to-one puts the column on the `Required` side, else on a side with `column=`, else on
 *    the entity whose name sorts first;
 *  - inheritance is single-table: subclasses share the root's table, which gets a `classtype`
 *    discriminator column unless a `Discriminator` attribute is declared.
 *
 * A `Set` whose other side is not in the same file is skipped (its foreign key, if any, is declared
 * by the other side). `Database('postgres', …)` / `db.bind(provider='sqlite', …)` give the engine.
 */

import type { Column, EngineId, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { emptyResult } from '../core/model';
import { column, type SchemaParser, sourceRef } from '../core/parser';
import type { Args } from '../core/text';
import { Code, stringValue } from '../core/text';
import { classMembers, docstring, findClasses, namedBool, namedString, namedText, positionalText, type PyClass, quotedList, tail } from './shared/python';

const ATTR_KINDS = new Set(['Required', 'Optional', 'Set', 'PrimaryKey', 'Discriminator']);

/** Python / Pony attribute types (anything else that is capitalised or quoted is an entity). */
const PY_TYPES = new Set([
  'str', 'unicode', 'int', 'float', 'bool', 'Decimal', 'datetime', 'date', 'time', 'timedelta', 'buffer', 'bytes',
  'LongStr', 'LongUnicode', 'Json', 'UUID', 'IntArray', 'StrArray', 'FloatArray',
]);

/** Types with an empty value: Pony stores `''` instead of NULL for them. */
const STRING_TYPES = new Set(['str', 'unicode', 'LongStr', 'LongUnicode']);

const PROVIDERS: Readonly<Record<string, EngineId>> = {
  sqlite: 'sqlite',
  postgres: 'postgresql',
  mysql: 'mysql',
  oracle: 'oracle',
  cockroach: 'cockroachdb',
};

export const ponyParser: SchemaParser = {
  kind: 'pony',
  extensions: ['.py'],
  detect(file: SourceFile): boolean {
    const t = file.text;
    if (!t.includes('pony')) return false;
    if (!/^\s*(?:from\s+pony(?:\.orm)?\s+import|import\s+pony\b)/m.test(t)) return false;
    return /\bEntity\s*[,)]/.test(t) || /\b(?:Database|bind)\s*\(/.test(t);
  },
  parse,
};

type AttrKind = 'Required' | 'Optional' | 'Set' | 'PrimaryKey' | 'Discriminator';

interface Attr {
  entity: string;
  name: string;
  kind: AttrKind;
  /** Python type or target entity name. */
  type: string;
  isEntity: boolean;
  args: Args;
  line: number;
  column?: string;
  reverse?: string;
  table?: string;
}

interface EntityDecl {
  cls: PyClass;
  attrs: Attr[];
  /** Attribute names of a composite `PrimaryKey(a, b)`. */
  compositePk: string[];
  keys: { attrs: string[]; unique: boolean; line: number }[];
  tableName?: string;
  schema?: string;
  /** In-file entity base (single-table inheritance). */
  base?: string;
}

function parse(file: SourceFile): ParseResult {
  const res = emptyResult('definition');
  const code = new Code(file.text, 'python');
  engineHints(code, res);

  const classes = findClasses(code);
  const byName = new Map<string, PyClass>();
  for (const c of classes) if (!byName.has(c.name)) byName.set(c.name, c);
  const entityBase = (c: PyClass): string | undefined => c.baseNames.find((b) => b !== 'Entity' && byName.has(b));
  const isEntity = (c: PyClass, seen = new Set<string>()): boolean =>
    c.baseNames.some((b) => {
      if (b === 'Entity') return true;
      const bc = byName.get(b);
      if (!bc || seen.has(b)) return false;
      seen.add(b);
      return isEntity(bc, seen);
    });
  const entityClasses = classes.filter((c) => isEntity(c));
  const entityNames = new Set(entityClasses.map((c) => c.name));

  const decls = new Map<string, EntityDecl>();
  for (const c of entityClasses) {
    if (decls.has(c.name)) continue;
    const d: EntityDecl = { cls: c, attrs: [], compositePk: [], keys: [] };
    const base = entityBase(c);
    if (base && entityNames.has(base)) d.base = base;
    for (const mem of classMembers(code, c)) {
      if (mem.name === '_table_' && mem.valueText) {
        const single = stringValue(mem.valueText);
        const parts = single !== undefined ? [single] : quotedList(mem.valueText);
        if (parts.length) {
          d.tableName = parts[parts.length - 1];
          if (parts.length > 1) d.schema = parts[0];
        }
        continue;
      }
      if (!mem.callBase && /^(?:PrimaryKey|composite_key|composite_index)$/.test(mem.name)) {
        // Statement form: `PrimaryKey(a, b)`, `composite_key(a, b)`, `composite_index(a, b)`.
        const open = code.masked.indexOf('(', mem.start);
        if (open < 0 || open >= mem.end) continue;
        const names = code.args(open).positional.map((s) => stringValue(s.text) ?? s.text.trim()).filter((s) => /^\w+$/.test(s));
        if (mem.name === 'PrimaryKey') d.compositePk = names;
        else if (names.length) d.keys.push({ attrs: names, unique: mem.name === 'composite_key', line: mem.line });
        continue;
      }
      if (!mem.callBase || mem.callOpen === undefined || !ATTR_KINDS.has(mem.callBase)) continue;
      const args = code.args(mem.callOpen);
      const rawType = positionalText(args, 0) ?? namedText(args, 'py_type') ?? '';
      const quoted = stringValue(rawType);
      const type = tail(quoted ?? rawType);
      const entityRef =
        entityNames.has(type) || (quoted !== undefined && !PY_TYPES.has(type)) || (!PY_TYPES.has(type) && /^[A-Z]/.test(type) && quoted === undefined && !/\(/.test(rawType));
      const attr: Attr = { entity: c.name, name: mem.name, kind: mem.callBase as AttrKind, type, isEntity: entityRef && !!type, args, line: mem.line };
      const col = namedString(args, 'column');
      const cols = namedText(args, 'columns');
      if (col) attr.column = col;
      else if (cols) attr.column = quotedList(cols)[0];
      const reverse = namedString(args, 'reverse');
      if (reverse) attr.reverse = reverse;
      const table = namedText(args, 'table');
      if (table) attr.table = stringValue(table) ?? quotedList(table).pop();
      d.attrs.push(attr);
    }
    decls.set(c.name, d);
  }

  const rootOf = (name: string): string => {
    let cur = name;
    const seen = new Set<string>();
    while (decls.get(cur)?.base && !seen.has(cur)) {
      seen.add(cur);
      cur = decls.get(cur)!.base!;
    }
    return cur;
  };
  const hasChildren = new Set([...decls.values()].filter((d) => d.base).map((d) => rootOf(d.cls.name)));

  for (const d of decls.values()) emitEntity(file, code, res, d, decls, rootOf, hasChildren);
  return res;
}

function emitEntity(
  file: SourceFile,
  code: Code,
  res: ParseResult,
  d: EntityDecl,
  decls: Map<string, EntityDecl>,
  rootOf: (name: string) => string,
  hasChildren: Set<string>,
): void {
  const c = d.cls;
  const columns: Column[] = [];
  const indexes: IndexDef[] = [];
  const subclass = !!d.base;
  const nameOf = (a: Attr) => a.column ?? a.name;

  for (const a of d.attrs) {
    const src = sourceRef(file, a.line);
    if (a.isEntity) {
      const rel = relationFor(file, a, decls);
      if (rel === 'skip') continue;
      if (rel === 'none') continue; // the other side holds the foreign key
      if (a.kind === 'Set') {
        res.relations.push(rel);
        continue;
      }
      const target = decls.get(a.type);
      const col = column(nameOf(a), target ? pkType(target) : '', {
        nullable: (a.kind === 'Optional' && namedBool(a.args, 'nullable') !== false) || subclass,
        primaryKey: a.kind === 'PrimaryKey',
        unique: namedBool(a.args, 'unique') === true,
        source: src,
      });
      if (col.primaryKey) col.nullable = false;
      columns.push(col);
      res.relations.push(rel);
      continue;
    }
    if (a.kind === 'Set') continue; // collection of a non-entity type: not a column
    const col = column(nameOf(a), attrType(a), { nullable: attrNullable(a, subclass), unique: namedBool(a.args, 'unique') === true, source: src });
    if (a.kind === 'PrimaryKey') {
      col.primaryKey = true;
      col.nullable = false;
      if (namedBool(a.args, 'auto') === true) col.generated = true;
    }
    const def = namedText(a.args, 'sql_default') ?? namedText(a.args, 'default');
    if (def !== undefined) col.default = stringValue(def) ?? def;
    columns.push(col);
    const index = namedText(a.args, 'index');
    if (index && index.trim() !== 'False') {
      const ix: IndexDef = { columns: [col.name], unique: false, source: src };
      const ixName = stringValue(index);
      if (ixName) ix.name = ixName;
      indexes.push(ix);
    }
  }

  for (const name of d.compositePk) {
    const a = d.attrs.find((x) => x.name === name);
    const col = columns.find((x) => x.name === (a ? nameOf(a) : name));
    if (col) {
      col.primaryKey = true;
      col.nullable = false;
    }
  }
  for (const k of d.keys) {
    const cols = k.attrs.map((n) => {
      const a = d.attrs.find((x) => x.name === n);
      return a ? nameOf(a) : n;
    });
    indexes.push({ columns: cols, unique: k.unique, source: sourceRef(file, k.line) });
  }

  if (!subclass) {
    if (!columns.some((x) => x.primaryKey)) {
      columns.unshift(column('id', 'int', { nullable: false, primaryKey: true, generated: true, source: sourceRef(file, c.line) }));
    }
    if (hasChildren.has(c.name) && !d.attrs.some((a) => a.kind === 'Discriminator')) {
      columns.push(column('classtype', 'str', { nullable: false, comment: 'Pony inheritance discriminator', source: sourceRef(file, c.line) }));
    }
  }

  const root = decls.get(rootOf(c.name))!;
  const entity: RawEntity = {
    name: subclass ? (root.tableName ?? root.cls.name) : (d.tableName ?? c.name),
    kind: 'table',
    modelName: c.name,
    nameCertainty: (subclass ? root.tableName : d.tableName) ? 2 : 0,
    columns,
    source: sourceRef(file, c.line),
  };
  const schema = subclass ? root.schema : d.schema;
  if (schema) entity.schema = schema;
  if (subclass) {
    entity.extends = [d.base!];
    entity.sharedTable = true;
  }
  if (indexes.length) entity.indexes = indexes;
  const comment = docstring(code, c);
  if (comment) entity.comment = comment;
  res.entities.push(entity);
}

function attrType(a: Attr): string {
  const sqlType = namedString(a.args, 'sql_type');
  if (sqlType) return sqlType;
  const len = positionalText(a.args, 1) ?? namedText(a.args, 'max_len');
  if (STRING_TYPES.has(a.type) && len && /^\d+$/.test(len.trim())) return `${a.type}(${len.trim()})`;
  return a.type;
}

function attrNullable(a: Attr, subclass: boolean): boolean {
  if (a.kind === 'PrimaryKey') return false;
  const explicit = namedBool(a.args, 'nullable');
  if (explicit !== undefined) return explicit;
  if (subclass) return true;
  if (a.kind !== 'Optional') return false;
  return !STRING_TYPES.has(a.type);
}

/** Type of the referenced entity's single-column primary key (Pony's implicit key is `int`). */
function pkType(target: EntityDecl): string {
  const pk = target.attrs.find((x) => x.kind === 'PrimaryKey');
  if (pk) return pk.isEntity ? '' : pk.type;
  return target.compositePk.length ? '' : 'int';
}

/** The attribute on the other side of a relationship, paired like Pony does. */
function reverseOf(a: Attr, decls: Map<string, EntityDecl>): Attr | undefined {
  const target = decls.get(a.type);
  if (!target) return undefined;
  if (a.reverse) return target.attrs.find((x) => x.name === a.reverse && x.isEntity);
  const back = target.attrs.filter((x) => x.isEntity && x !== a && x.type === a.entity && (!x.reverse || x.reverse === a.name));
  return back.length === 1 ? back[0] : undefined;
}

/**
 * The relation an entity attribute declares, `'none'` when the other side owns it (the foreign
 * key lives there, or the other side of a many-to-many emits it), `'skip'` when it cannot be told.
 */
function relationFor(file: SourceFile, a: Attr, decls: Map<string, EntityDecl>): RawRelation | 'none' | 'skip' {
  const src = sourceRef(file, a.line);
  const r = reverseOf(a, decls);
  const symmetric = a.reverse === a.name && a.type === a.entity;
  if (a.kind === 'Set') {
    if (symmetric) return m2m(a, a, a.table ?? `${a.entity}_${a.name}`, src);
    if (!r) return 'skip';
    if (r.kind !== 'Set') return 'none';
    // Pony generates the join table from the side whose entity (then attribute) name sorts first.
    const first = a.entity < r.entity || (a.entity === r.entity && a.name <= r.name);
    if (!first) return 'none';
    return m2m(a, r, a.table ?? r.table ?? `${a.entity}_${r.entity}`, src);
  }
  let oneToOne = false;
  if (r && r.kind !== 'Set') {
    oneToOne = true;
    const holds =
      a.kind === 'Required' || a.kind === 'PrimaryKey'
        ? true
        : a.column
          ? true
          : r.column || r.kind === 'Required' || r.kind === 'PrimaryKey'
            ? false
            : a.entity <= r.entity;
    if (!holds) return 'none';
  }
  const rel: RawRelation = {
    from: { model: a.entity },
    fromColumns: [a.column ?? a.name],
    to: { model: a.type },
    toColumns: [],
    cardinality: oneToOne ? 'one-to-one' : 'many-to-one',
    kind: 'orm',
    optional: a.kind === 'Optional',
    navigation: a.name,
    source: src,
  };
  if (namedText(a.args, 'cascade_delete')?.trim() === 'True') rel.onDelete = 'CASCADE';
  return rel;
}

function m2m(a: Attr, r: Attr, table: string, source: RawRelation['source']): RawRelation {
  return {
    from: { model: a.entity },
    fromColumns: [],
    to: { model: r.entity },
    toColumns: [],
    cardinality: 'many-to-many',
    kind: 'orm',
    through: { name: table },
    navigation: a.name,
    source,
  };
}

function engineHints(code: Code, res: ParseResult): void {
  const seen = new Set<EngineId>();
  for (const m of code.masked.matchAll(/\b(?:Database|bind)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const args = code.args(open);
    const provider = stringValue(args.named.get('provider')?.text) ?? stringValue(args.positional[0]?.text);
    const engine = provider ? PROVIDERS[provider.toLowerCase()] : undefined;
    if (!engine || seen.has(engine)) continue;
    seen.add(engine);
    (res.engines ??= []).push({ engine, line: code.lineAt(m.index), detail: `Pony ORM provider "${provider}"` });
  }
}
