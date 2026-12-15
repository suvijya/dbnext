/**
 * Drift (formerly Moor) table classes in Dart files: `class Users extends Table { … }`.
 *
 * Columns are getters returning a builder chain: `IntColumn get id => integer().autoIncrement()();`.
 * Read from the chain: the builder (`integer`, `text`, `boolean`, `dateTime`, `real`, `blob`,
 * `int64`, `intEnum<E>`, `textEnum<E>`, `customType`), `.nullable()` (columns are NOT NULL otherwise),
 * `.named('sql_name')`, `.autoIncrement()`, `.unique()`, `.withDefault(…)`, `.generatedAs(…)`,
 * `.references(Table, #getter, onDelete: KeyAction.cascade)` and `.customConstraint('…')` (which
 * replaces Drift's own constraints, so NOT NULL / UNIQUE / REFERENCES are read from the SQL).
 * Table level: `tableName`, `primaryKey`, `uniqueKeys` and `customConstraints` overrides,
 * `@TableIndex(…)` / `@TableIndex.sql(…)`, and column getters inherited from abstract base classes
 * and mixins (`class Users extends Table with TimestampColumns`) — emitted as abstract entities.
 *
 * Naming follows Drift's defaults: the table is the snake_case class name (`TodoItems` →
 * `todo_items`), a column the snake_case getter name (`createdAt` → `created_at`). `build.yaml`
 * can change that convention (`case_from_dart_to_sql`), hence `nameCertainty` 0 without an explicit
 * `tableName`. Model names are the Dart class names, which is what `references(Users, #id)` uses.
 *
 * Generated code (`*.g.dart`, `*.drift.dart`) is skipped: it repeats the tables as `$UsersTable`.
 * Pure, synchronous TypeScript — no Node APIs. Never throws.
 */

import type { Column, EngineId, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { snakeCase } from '../core/naming';
import { column, sourceRef, type SchemaParser } from '../core/parser';
import { cleanComment, Code, stringValue, type Span } from '../core/text';

const BUILDER_TYPES = new Set(['integer', 'int64', 'text', 'boolean', 'dateTime', 'real', 'blob', 'intEnum', 'textEnum', 'customType']);
const COLUMN_TYPE = /^(?:(?:Int|Int64|Text|Bool|DateTime|Real|Blob)Column|(?:Generated)?Column\s*<[^>]*>)\??$/;
const KEY_ACTIONS: Readonly<Record<string, string>> = {
  cascade: 'CASCADE',
  setNull: 'SET NULL',
  setDefault: 'SET DEFAULT',
  restrict: 'RESTRICT',
  noAction: 'NO ACTION',
};
const DART_DEFAULTS: Readonly<Record<string, string>> = {
  currentDateAndTime: 'CURRENT_TIMESTAMP',
  currentDate: 'CURRENT_DATE',
};

interface ClassDecl {
  name: string;
  at: number;
  isAbstract: boolean;
  isMixin: boolean;
  superName?: string;
  /** `with` mixins and the `on` clause of mixins. */
  mixins: string[];
  /** Body range (inside the braces). */
  start: number;
  end: number;
  /** Annotations before the declaration (`@DataClassName('Category')`, `@TableIndex(…)`). */
  annotations: { name: string; open: number; at: number }[];
}

interface Member {
  /** Masked text of the member (annotations included). */
  start: number;
  end: number;
}

interface Getter {
  name: string;
  type: string;
  /** Range of the returned expression. */
  exprStart: number;
  exprEnd: number;
  at: number;
}

interface TableInfo {
  decl: ClassDecl;
  getters: Getter[];
  /** Dart getter name → SQL column name, for the getters of this class only. */
  columnNames: Map<string, string>;
  hasColumns: boolean;
}

function parse(file: SourceFile): ParseResult {
  const result: ParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const code = new Code(file.text, 'dart');
  const decls = findClasses(code);
  const enums = findEnums(code);
  for (const e of enums) result.enums.push({ name: e.name, values: e.values, source: sourceRef(file, code.lineAt(e.at)) });

  const infos = new Map<string, TableInfo>();
  for (const d of decls) {
    const getters = readGetters(code, d.start, d.end);
    const columnNames = new Map<string, string>();
    let hasColumns = false;
    for (const g of getters) {
      if (!COLUMN_TYPE.test(g.type)) continue;
      hasColumns = true;
      columnNames.set(g.name, chainOf(code, g.exprStart, g.exprEnd).named ?? snakeCase(g.name));
    }
    infos.set(d.name, { decl: d, getters, columnNames, hasColumns });
  }

  /** `Table` itself, or a class / mixin of this file that is one (transitively). */
  const tableLike = (name: string | undefined, seen = new Set<string>()): boolean => {
    if (!name) return false;
    if (name === 'Table') return true;
    const info = infos.get(name);
    if (!info || seen.has(name)) return false;
    seen.add(name);
    const d = info.decl;
    return tableLike(d.superName, seen) || d.mixins.some((m) => tableLike(m, seen));
  };
  /** Column name of a Dart getter of `cls` or one of its bases of this file. */
  const columnOf = (cls: string | undefined, getter: string, seen = new Set<string>()): string | undefined => {
    const info = cls ? infos.get(cls) : undefined;
    if (!info || seen.has(cls!)) return undefined;
    seen.add(cls!);
    const own = info.columnNames.get(getter);
    if (own) return own;
    for (const b of [info.decl.superName, ...info.decl.mixins]) {
      const hit = columnOf(b, getter, seen);
      if (hit) return hit;
    }
    return undefined;
  };
  const enumNames = new Set(enums.map((e) => e.name));

  let first: { at: number; name: string } | undefined;
  for (const info of infos.values()) {
    const d = info.decl;
    // A base class of another file counts when the class declares columns or the base is named `…Table`.
    const foreignBase = !!d.superName && d.superName !== 'View' && !infos.has(d.superName);
    const isTable = tableLike(d.name) || (foreignBase && (info.hasColumns || /Table$/.test(d.superName!)));
    if (!isTable) continue;
    const entity = buildEntity(code, file, info, (getter) => columnOf(d.name, getter) ?? snakeCase(getter), columnOf, enumNames, result);
    if (d.isAbstract || d.isMixin) {
      // Columns shared through inheritance / mixins: copied into the tables by the resolver.
      entity.abstract = true;
      entity.name = d.name;
    } else first ??= { at: d.at, name: d.name };
    result.entities.push(entity);
  }

  const engine: EngineId = /package:drift_postgres\b/.test(file.text) ? 'postgresql' : /package:drift_mariadb\b/.test(file.text) ? 'mariadb' : 'sqlite';
  const db = /@(?:DriftDatabase|UseMoor|DriftAccessor)\s*\(/.exec(code.masked);
  if (first || db) {
    const at = db ? db.index : first!.at;
    result.engines = [{ engine, line: code.lineAt(at), detail: db ? 'Drift database' : `Drift table ${first!.name}` }];
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Declarations
// ─────────────────────────────────────────────────────────────────────────────────────────────

function findClasses(code: Code): ClassDecl[] {
  const m = code.masked;
  const out: ClassDecl[] = [];
  const re = /\b(abstract\s+|base\s+|final\s+|sealed\s+|interface\s+)*(class|mixin)\s+([A-Za-z_$][\w$]*)/g;
  let mt: RegExpExecArray | null;
  while ((mt = re.exec(m))) {
    // `mixin class`, `abstract mixin class`: the identifier after `mixin` is `class`.
    if (mt[3] === 'class' && mt[2] === 'mixin') continue;
    const prev = m.slice(Math.max(0, mt.index - 12), mt.index);
    const isMixin = mt[2] === 'mixin' || /\bmixin\s+$/.test(prev);
    const isAbstract = !!mt[1]?.includes('abstract') || /\babstract\s+(?:mixin\s+)?$/.test(prev);
    let i = mt.index + mt[0].length;
    let open = -1;
    for (; i < m.length; i++) {
      const c = m[i];
      if (c === '<' || c === '(') {
        const cl = code.closing(i);
        if (cl > i) i = cl;
        continue;
      }
      if (c === '{') {
        open = i;
        break;
      }
      if (c === ';' || c === '}' || c === '=') break; // `class A = B with C;` mixin application
    }
    if (open < 0) continue;
    const header = m.slice(mt.index + mt[0].length, open).replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, '');
    const superName = /\bextends\s+([\w$.]+)/.exec(header)?.[1]?.split('.').pop();
    const mixins: string[] = [];
    const withs = /\b(?:with|on)\s+([\w$.,\s]+?)(?=\bimplements\b|\bwith\b|$)/g;
    for (const w of header.matchAll(withs)) {
      for (const n of w[1].split(',')) {
        const id = n.trim().split('.').pop();
        if (id) mixins.push(id);
      }
    }
    const close = code.closing(open);
    const end = close < 0 ? m.length : close;
    out.push({
      name: mt[3],
      at: mt.index,
      isAbstract,
      isMixin,
      superName,
      mixins,
      start: open + 1,
      end,
      annotations: annotationsBefore(code, mt.index),
    });
    re.lastIndex = Math.max(re.lastIndex, end); // Dart has no nested classes
  }
  return out;
}

/** `@Name(…)` / `@Name.ctor(…)` / `@Name` annotations directly before `offset`, nearest last. */
function annotationsBefore(code: Code, offset: number): ClassDecl['annotations'] {
  const m = code.masked;
  const out: ClassDecl['annotations'] = [];
  let i = offset;
  for (let guard = 0; guard < 32; guard++) {
    let j = i - 1;
    while (j >= 0 && /\s/.test(m[j])) j--;
    if (j < 0) break;
    let start = -1;
    let open = -1;
    if (m[j] === ')') {
      open = openerOf(code, j);
      if (open < 0) break;
      let k = open - 1;
      while (k >= 0 && /[\w$.]/.test(m[k])) k--;
      if (m[k] !== '@') break;
      start = k;
    } else if (/[\w$]/.test(m[j])) {
      let k = j;
      while (k >= 0 && /[\w$.]/.test(m[k])) k--;
      if (m[k] !== '@') break;
      start = k;
    } else break;
    const name = /^@([\w$.]+)/.exec(m.slice(start, start + 128))?.[1] ?? '';
    out.unshift({ name, open, at: start });
    i = start;
  }
  return out;
}

/** Offset of the `(` matching the `)` at `close`, or -1 (scans back; annotations are short). */
function openerOf(code: Code, close: number): number {
  const m = code.masked;
  let depth = 0;
  for (let i = close; i >= 0 && close - i < 4000; i--) {
    if (m[i] === ')') depth++;
    else if (m[i] === '(' && --depth === 0) return i;
  }
  return -1;
}

/** Splits a class body into members: `…;` statements and `… { … }` bodies at depth 0. */
function members(code: Code, start: number, end: number): Member[] {
  const m = code.masked;
  const out: Member[] = [];
  let seg = start;
  let depth = 0;
  let expr = false; // a depth-0 `=` / `=>` was seen: a `{…}` is a literal, not a body
  for (let i = start; i < end; i++) {
    const c = m[i];
    if (c === '(' || c === '[') depth++;
    else if (c === ')' || c === ']') depth = Math.max(0, depth - 1);
    else if (c === '{') {
      if (depth === 0 && !expr) {
        const cl = code.closing(i);
        const stop = cl < 0 || cl >= end ? end : cl + 1;
        out.push({ start: seg, end: stop });
        seg = stop;
        i = stop - 1;
        continue;
      }
      depth++;
    } else if (c === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && c === '=' && m[i + 1] !== '=' && !/[=!<>]/.test(m[i - 1] ?? '') && !/\boperator\s*$/.test(m.slice(Math.max(seg, i - 12), i))) {
      expr = true;
    } else if (depth === 0 && c === ';') {
      out.push({ start: seg, end: i + 1 });
      seg = i + 1;
      expr = false;
    }
    if (seg === i + 1) expr = false;
  }
  if (m.slice(seg, end).trim()) out.push({ start: seg, end });
  return out;
}

/** Getters of a class body: `Type get name => expr;` and `Type get name { return expr; }`. */
function readGetters(code: Code, start: number, end: number): Getter[] {
  const m = code.masked;
  const out: Getter[] = [];
  for (const mem of members(code, start, end)) {
    const text = m.slice(mem.start, mem.end);
    const g = /^\s*(?:@[\w$.]+(?:\s*\([^)]*\))?\s*)*(?:(?:static|external|late|final|const)\s+)*([\w$<>?,.\s]*?)\s*\bget\s+([A-Za-z_$][\w$]*)\s*(=>|\{)/.exec(text);
    if (g) {
      if (/\bstatic\b/.test(text.slice(0, g.index + g[0].length - g[2].length))) continue;
      const after = mem.start + g.index + g[0].length;
      let exprStart = after;
      let exprEnd = mem.end;
      if (g[3] === '{') {
        const ret = /\breturn\b/.exec(m.slice(after, mem.end));
        if (!ret) continue;
        exprStart = after + ret.index + ret[0].length;
        exprEnd = statementEnd(m, exprStart, mem.end);
      } else if (m[exprEnd - 1] === ';') exprEnd--;
      out.push({ name: g[2], type: g[1].replace(/\s+/g, ''), exprStart, exprEnd, at: mem.start + firstNonSpace(text) });
      continue;
    }
    // `late final id = integer().autoIncrement()();` — column fields (no getter).
    const f = /^\s*(?:@[\w$.]+(?:\s*\([^)]*\))?\s*)*late\s+final\s+(?:([\w$<>?]+)\s+)?([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(text);
    if (f) {
      const exprStart = mem.start + f.index + f[0].length;
      const exprEnd = m[mem.end - 1] === ';' ? mem.end - 1 : mem.end;
      const builder = /^\s*([A-Za-z_$][\w$]*)/.exec(m.slice(exprStart, exprEnd))?.[1];
      if (builder && BUILDER_TYPES.has(builder)) {
        out.push({ name: f[2], type: f[1] ?? 'Column<>', exprStart, exprEnd, at: mem.start + firstNonSpace(text) });
      }
    }
  }
  return out;
}

function firstNonSpace(s: string): number {
  const i = s.search(/\S/);
  return i < 0 ? 0 : i;
}

function statementEnd(m: string, from: number, limit: number): number {
  let depth = 0;
  for (let i = from; i < limit; i++) {
    const c = m[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth--;
    } else if (c === ';' && depth === 0) return i;
  }
  return limit;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Builder chains
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Call {
  name: string;
  /** Generic argument text (`Priority` of `intEnum<Priority>`). */
  generic?: string;
  /** Offset of `(`. */
  open: number;
}

interface Chain {
  builder?: Call;
  calls: Call[];
  named?: string;
}

/** `integer().nullable().named('x')()` → the builder call and the modifier calls, in order. */
function chainOf(code: Code, start: number, end: number): Chain {
  const m = code.masked;
  const calls: Call[] = [];
  let i = start;
  const ws = () => {
    while (i < end && /\s/.test(m[i])) i++;
  };
  ws();
  while (i < end) {
    const id = /^[A-Za-z_$][\w$]*/.exec(m.slice(i, i + 64));
    if (!id) break;
    const call: Call = { name: id[0], open: -1 };
    i += id[0].length;
    ws();
    if (m[i] === '<') {
      const cl = code.closing(i);
      if (cl < 0 || cl >= end) break;
      call.generic = code.slice(i + 1, cl).trim();
      i = cl + 1;
      ws();
    }
    if (m[i] !== '(') break;
    call.open = i;
    const cl = code.closing(i);
    if (cl < 0 || cl >= end) {
      calls.push(call);
      break;
    }
    calls.push(call);
    i = cl + 1;
    ws();
    if (m[i] !== '.') break;
    i++;
    ws();
  }
  const builder = calls.length && BUILDER_TYPES.has(calls[0].name) ? calls[0] : undefined;
  const namedCall = calls.find((c) => c.name === 'named');
  const named = namedCall ? stringValue(code.args(namedCall.open).positional[0]?.text) : undefined;
  return { builder, calls: builder ? calls.slice(1) : calls, named: named || undefined };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Entities
// ─────────────────────────────────────────────────────────────────────────────────────────────

function buildEntity(
  code: Code,
  file: SourceFile,
  info: TableInfo,
  col: (getter: string) => string,
  columnOf: (cls: string | undefined, getter: string) => string | undefined,
  enumNames: Set<string>,
  result: ParseResult,
): RawEntity {
  const d = info.decl;
  const line = code.lineAt(d.at);
  const columns: Column[] = [];
  const indexes: IndexDef[] = [];
  let tableName: string | undefined;
  let pk: string[] | undefined;
  let withoutRowId = false;

  for (const g of info.getters) {
    if (COLUMN_TYPE.test(g.type)) {
      const c = buildColumn(code, file, d, g, columnOf, enumNames, result);
      if (c && !columns.some((x) => x.name === c.name)) columns.push(c);
      continue;
    }
    const expr = code.slice(g.exprStart, g.exprEnd).trim();
    switch (g.name) {
      case 'tableName':
        tableName = stringValue(expr) || tableName;
        break;
      case 'primaryKey':
        pk = getterSet(code, g.exprStart, g.exprEnd).map(col);
        break;
      case 'uniqueKeys': {
        const open = bracketIn(code, g.exprStart, g.exprEnd, '[');
        if (open < 0) break;
        for (const item of code.items(open)) {
          const set = getterSet(code, item.start, item.end).map(col);
          if (set.length) indexes.push({ columns: set, unique: true, source: sourceRef(file, code.lineAt(item.start)) });
        }
        break;
      }
      case 'customConstraints': {
        const open = bracketIn(code, g.exprStart, g.exprEnd, '[');
        if (open < 0) break;
        for (const item of code.items(open)) {
          const sql = stringValue(item.text);
          if (sql) tableConstraint(file, code.lineAt(item.start), d.name, sql, indexes, result);
        }
        break;
      }
      case 'withoutRowId':
        withoutRowId = /^true$/.test(expr);
        break;
    }
  }

  for (const a of d.annotations) {
    if (a.name === 'TableIndex' && a.open >= 0) {
      const args = code.args(a.open);
      const cols = args.named.get('columns');
      const names = cols ? getterSet(code, cols.start, cols.end, '#').map(col) : [];
      if (names.length) {
        const name = stringValue(args.named.get('name')?.text);
        indexes.push({ ...(name ? { name } : {}), columns: names, unique: /^true$/.test(args.named.get('unique')?.text ?? ''), source: sourceRef(file, code.lineAt(a.at)) });
      }
    } else if (a.name === 'TableIndex.sql' && a.open >= 0) {
      const sql = stringValue(code.args(a.open).positional[0]?.text) ?? '';
      const ix = /^\s*CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?\s+ON\s+["`]?\w+["`]?\s*\(([^)]*)\)/i.exec(sql);
      if (ix) {
        const names = ix[3].split(',').map((s) => s.trim().split(/\s+/)[0].replace(/["`]/g, '')).filter(Boolean);
        if (names.length) indexes.push({ name: ix[2], columns: names, unique: !!ix[1], source: sourceRef(file, code.lineAt(a.at)) });
      }
    }
  }

  if (pk?.length) {
    for (const c of columns) {
      if (!pk.includes(c.name)) continue;
      c.primaryKey = true;
      c.nullable = false;
    }
  }

  const entity: RawEntity = {
    name: tableName ?? snakeCase(d.name),
    kind: 'table',
    modelName: d.name,
    nameCertainty: tableName ? 2 : 0,
    columns,
    source: sourceRef(file, line),
  };
  if (indexes.length) entity.indexes = indexes;
  const bases = [d.superName, ...d.mixins].filter((b): b is string => !!b && b !== 'Table');
  if (bases.length) entity.extends = bases;
  const notes: string[] = [];
  const doc = cleanComment(code.leadingComments(d.annotations[0]?.at ?? d.at).join('\n'));
  if (doc) notes.push(doc);
  const dataClass = d.annotations.find((a) => a.name === 'DataClassName' && a.open >= 0);
  const rowName = dataClass ? stringValue(code.args(dataClass.open).positional[0]?.text) : undefined;
  if (rowName) notes.push(`Row class ${rowName}.`);
  if (withoutRowId) notes.push('WITHOUT ROWID.');
  if (notes.length) entity.comment = notes.join(' ');
  return entity;
}

function buildColumn(
  code: Code,
  file: SourceFile,
  d: ClassDecl,
  g: Getter,
  columnOf: (cls: string | undefined, getter: string) => string | undefined,
  enumNames: Set<string>,
  result: ParseResult,
): Column | undefined {
  const chain = chainOf(code, g.exprStart, g.exprEnd);
  const name = chain.named ?? snakeCase(g.name);
  const src = sourceRef(file, code.lineAt(g.at));
  const b = chain.builder;
  let type = b?.name ?? '';
  let enumRef: string | undefined;
  if (b && (b.name === 'intEnum' || b.name === 'textEnum') && b.generic) {
    type = `${b.name}<${b.generic}>`;
    if (enumNames.has(b.generic)) enumRef = b.generic;
  }
  if (!b) type = typeOfGetter(g.type);
  const c = column(name, type, { nullable: false, source: src });
  if (enumRef) c.enumRef = enumRef;
  let custom: string | undefined;
  for (const call of chain.calls) {
    const args = call.open >= 0 ? code.args(call.open) : undefined;
    switch (call.name) {
      case 'nullable':
        c.nullable = true;
        break;
      case 'autoIncrement':
        c.primaryKey = true;
        c.generated = true;
        c.nullable = false;
        break;
      case 'unique':
        c.unique = true;
        break;
      case 'withDefault': {
        const def = defaultOf(args?.positional[0]?.text);
        if (def !== undefined) c.default = def;
        break;
      }
      case 'generatedAs':
        c.generated = true;
        break;
      case 'customConstraint':
        custom = stringValue(args?.positional[0]?.text) ?? custom;
        break;
      case 'references': {
        const target = args?.positional[0]?.text.trim().split('.').pop();
        const sym = /^#([A-Za-z_$][\w$]*)$/.exec(args?.positional[1]?.text.trim() ?? '')?.[1];
        if (!target || !/^[A-Za-z_$][\w$]*$/.test(target)) break;
        const rel: RawRelation = {
          from: { model: d.name },
          fromColumns: [name],
          to: { model: target },
          toColumns: sym ? [columnOf(target, sym) ?? snakeCase(sym)] : [],
          cardinality: 'many-to-one',
          kind: 'foreign-key',
          source: src,
        };
        const onDelete = keyAction(args?.named.get('onDelete')?.text);
        const onUpdate = keyAction(args?.named.get('onUpdate')?.text);
        if (onDelete) rel.onDelete = onDelete;
        if (onUpdate) rel.onUpdate = onUpdate;
        result.relations.push(rel);
        break;
      }
    }
  }
  if (custom !== undefined) {
    // `customConstraint` replaces Drift's constraints: nullability comes from the SQL alone.
    c.nullable = !/\bNOT\s+NULL\b/i.test(custom) && !/\bPRIMARY\s+KEY\b/i.test(custom);
    if (/\bPRIMARY\s+KEY\b/i.test(custom)) c.primaryKey = true;
    if (/\bUNIQUE\b/i.test(custom)) c.unique = true;
    const ref = /\bREFERENCES\s+["`]?(\w+)["`]?\s*(?:\(\s*["`]?(\w+)["`]?\s*\))?([^]*)/i.exec(custom);
    if (ref) {
      const rel: RawRelation = {
        from: { model: d.name },
        fromColumns: [name],
        to: { name: ref[1] },
        toColumns: ref[2] ? [ref[2]] : [],
        cardinality: 'many-to-one',
        kind: 'foreign-key',
        source: src,
      };
      const onDelete = /\bON\s+DELETE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)/i.exec(ref[3])?.[1];
      const onUpdate = /\bON\s+UPDATE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)/i.exec(ref[3])?.[1];
      if (onDelete) rel.onDelete = onDelete.toUpperCase().replace(/\s+/g, ' ');
      if (onUpdate) rel.onUpdate = onUpdate.toUpperCase().replace(/\s+/g, ' ');
      result.relations.push(rel);
    }
  }
  const doc = cleanComment(code.leadingComments(g.at).join('\n'));
  if (doc) c.comment = doc;
  return c;
}

/** `IntColumn` → `integer`, for getters whose chain does not start with a known builder. */
function typeOfGetter(type: string): string {
  const m = /^(Int|Int64|Text|Bool|DateTime|Real|Blob)Column/.exec(type);
  if (!m) return '';
  return ({ Int: 'integer', Int64: 'int64', Text: 'text', Bool: 'boolean', DateTime: 'dateTime', Real: 'real', Blob: 'blob' } as Record<string, string>)[m[1]];
}

function keyAction(text: string | undefined): string | undefined {
  const m = text ? /(?:^|\.)(\w+)\s*$/.exec(text.trim()) : null;
  return m ? KEY_ACTIONS[m[1]] : undefined;
}

/** `Constant(false)` / `const Constant('x')` → `false` / `x`; `currentDateAndTime` → `CURRENT_TIMESTAMP`. */
function defaultOf(text: string | undefined): string | undefined {
  const t = text?.trim();
  if (!t) return undefined;
  const k = /^(?:const\s+)?(?:\w+\.)?Constant\s*(?:<[^>]*>)?\s*\(([^]*)\)$/.exec(t);
  if (k) {
    const v = k[1].trim();
    return stringValue(v) ?? v;
  }
  return DART_DEFAULTS[t] ?? t;
}

/** Offset of the first `bracket` in `[start, end)` (code only), or -1. */
function bracketIn(code: Code, start: number, end: number, bracket: string): number {
  const i = code.masked.indexOf(bracket, start);
  return i >= 0 && i < end ? i : -1;
}

/** Getter names of a set literal `{id, name}` (or `{#id, #name}` with `prefix` `#`). */
function getterSet(code: Code, start: number, end: number, prefix = ''): string[] {
  const open = bracketIn(code, start, end, '{');
  const items: Span[] = open >= 0 ? code.items(open) : code.split(start, end);
  const re = prefix ? /^#([A-Za-z_$][\w$]*)$/ : /^([A-Za-z_$][\w$]*)$/;
  return items.map((s) => re.exec(s.text.trim())?.[1]).filter((x): x is string => !!x);
}

/** `customConstraints` entries: `FOREIGN KEY (a, b) REFERENCES t (c, d) ON DELETE …`, `UNIQUE (a, b)`. */
function tableConstraint(file: SourceFile, line: number, model: string, sql: string, indexes: IndexDef[], result: ParseResult): void {
  const cols = (s: string) =>
    s
      .split(',')
      .map((x) => x.trim().replace(/["`]/g, ''))
      .filter(Boolean);
  const fk = /\bFOREIGN\s+KEY\s*\(([^)]*)\)\s*REFERENCES\s+["`]?(\w+)["`]?\s*(?:\(([^)]*)\))?([^]*)/i.exec(sql);
  if (fk) {
    const rel: RawRelation = {
      from: { model },
      fromColumns: cols(fk[1]),
      to: { name: fk[2] },
      toColumns: fk[3] ? cols(fk[3]) : [],
      cardinality: 'many-to-one',
      kind: 'foreign-key',
      source: sourceRef(file, line),
    };
    const onDelete = /\bON\s+DELETE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)/i.exec(fk[4])?.[1];
    const onUpdate = /\bON\s+UPDATE\s+(CASCADE|RESTRICT|NO\s+ACTION|SET\s+NULL|SET\s+DEFAULT)/i.exec(fk[4])?.[1];
    if (onDelete) rel.onDelete = onDelete.toUpperCase().replace(/\s+/g, ' ');
    if (onUpdate) rel.onUpdate = onUpdate.toUpperCase().replace(/\s+/g, ' ');
    result.relations.push(rel);
    return;
  }
  const uq = /\bUNIQUE\s*\(([^)]*)\)/i.exec(sql);
  if (uq) indexes.push({ columns: cols(uq[1]), unique: true, source: sourceRef(file, line) });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `enum Priority { low, medium, high }` and enhanced enums (`enum X { a(1), b(2); … }`). */
function findEnums(code: Code): { name: string; values: string[]; at: number }[] {
  const m = code.masked;
  const out: { name: string; values: string[]; at: number }[] = [];
  for (const mt of m.matchAll(/\benum\s+([A-Za-z_$][\w$]*)[^{;]*\{/g)) {
    const open = mt.index + mt[0].length - 1;
    const close = code.closing(open);
    if (close < 0) continue;
    const semi = statementEnd(m, open + 1, close);
    const values = code
      .split(open + 1, semi)
      .map((s) => /^(?:@\w+(?:\([^)]*\))?\s*)*([A-Za-z_$][\w$]*)/.exec(s.text)?.[1])
      .filter((x): x is string => !!x);
    if (values.length) out.push({ name: mt[1], values, at: mt.index });
  }
  return out;
}

function detect(file: SourceFile): boolean {
  if (/\.(?:g|drift|freezed)\.dart$/i.test(file.path)) return false; // generated code
  const t = file.text;
  return /\b(?:extends\s+Table|on\s+Table)\b/.test(t) && /\b(?:(?:Int|Int64|Text|Bool|DateTime|Real|Blob)Column|Column\s*<)/.test(t);
}

export const driftParser: SchemaParser = {
  kind: 'drift',
  extensions: ['.dart'],
  detect,
  parse,
};
