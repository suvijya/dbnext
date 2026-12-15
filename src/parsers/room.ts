/**
 * Android Room parser (Java and Kotlin).
 *
 * Reads `@Entity` classes (`tableName`, `primaryKeys`, `foreignKeys = [ForeignKey(…)]`,
 * `indices = [Index(…)]`, `ignoredColumns`), their fields / properties (`@PrimaryKey(autoGenerate)`,
 * `@ColumnInfo(name, defaultValue, index, typeAffinity)`, `@Embedded(prefix)` flattened when the
 * embedded class is in the same file, `@Ignore`), `@Fts3` / `@Fts4` entities (implicit `rowid`,
 * `contentEntity`), `@DatabaseView` classes and `@Relation` fields of POJOs (which are not tables but
 * imply relations, possibly `associateBy = Junction(…)` many-to-many ones). `@Database` gives the
 * SQLite engine hint.
 *
 * Room's naming is fixed: the table is named after the class exactly as written (not pluralised)
 * and a column after its field, so names are certain even without `tableName` / `@ColumnInfo`.
 * Names given by constants (`tableName = User.TABLE_NAME`, `name = COL_ID`) are resolved from the
 * `const val` / `static final String` declarations of the same file; one defined elsewhere falls
 * back to the class / field name with a warning (and a table name that is then only a guess).
 * Kotlin `String?` is nullable and `String` is not; a property without a type takes the one of its
 * initializer (`var id = 0L` → Long; collection initialisers are not columns). In Java primitives
 * and `@NonNull` fields are NOT NULL and everything else is nullable. Fields of non-entity base
 * classes that carry Room column annotations are emitted as abstract bases, so inherited columns
 * also work across files.
 *
 * Class / field discovery is shared with the JPA parser (`discoverTypes` / `collectFields`); JPA
 * does not claim files that use Room. Pure, synchronous TypeScript — no Node APIs. Never throws.
 */

import type { Column, EngineHint, IndexDef, ParseResult, RawEntity, RawEnum, RawRelation, SourceFile } from '../core/model';
import { column, extOf, sourceRef, type SchemaParser } from '../core/parser';
import { boolValue, cleanComment, Code, stringValue, type Lang, type Span } from '../core/text';
import { collectFields, discoverTypes, type FieldInfo, type TypeDecl } from './jpa';
import { collectionElement, findAnnotation, hasAnnotation, isCollectionType, simpleName, type JvmAnnotation } from './shared/jvmnet';

const ROOM_IMPORT = /\b(?:androidx|android\.arch\.persistence)\.room\b/;
const PRIMITIVES = new Set(['int', 'long', 'short', 'byte', 'char', 'boolean', 'float', 'double']);
const NON_NULL_ANNOTATIONS = ['NonNull', 'NotNull', 'Nonnull'];
const AFFINITIES: Readonly<Record<string, string>> = { TEXT: 'TEXT', INTEGER: 'INTEGER', REAL: 'REAL', BLOB: 'BLOB' };
/** Room's `ForeignKey.*` action constants (names and their numeric values) as SQL. */
const FK_ACTIONS: Readonly<Record<string, string>> = {
  NO_ACTION: 'NO ACTION',
  RESTRICT: 'RESTRICT',
  SET_NULL: 'SET NULL',
  SET_DEFAULT: 'SET DEFAULT',
  CASCADE: 'CASCADE',
  '1': 'NO ACTION',
  '2': 'RESTRICT',
  '3': 'SET NULL',
  '4': 'SET DEFAULT',
  '5': 'CASCADE',
};
/** `@ColumnInfo(name = …)` default: the field name. */
const INHERIT_FIELD_NAME = '[field-name]';
const MAX_EMBED_DEPTH = 8;

interface Ctx {
  code: Code;
  lang: Lang;
  file: string;
  /** Classes of this file by simple name (first declaration wins). */
  classes: Map<string, TypeDecl>;
  enumNames: Set<string>;
  /** Primary-key columns of the entities of this file, by class name (direction of `@Relation`). */
  keys: Map<string, string[]>;
  fields: Map<TypeDecl, FieldInfo[]>;
  /** String constants of this file (`const val` / `static final String`), see {@link constant}. */
  consts: ConstDef[];
  /** Evaluated constants (`null`: not resolvable, or being evaluated – a cycle). */
  constValues: Map<ConstDef, string | null>;
  warnings: { line: number; message: string }[];
}

interface ConstDef {
  name: string;
  /** Initializer expression (comment-stripped source). */
  expr: string;
  /** Names of the enclosing classes / objects, outermost first (empty at the top level). */
  owners: string[];
  /** Source ranges (annotations to closing brace) of those classes. */
  ranges: [number, number][];
  at: number;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Parse
// ─────────────────────────────────────────────────────────────────────────────────────────────

function parse(file: SourceFile): ParseResult {
  const result: ParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const lang: Lang = extOf(file.path) === '.kt' ? 'kotlin' : 'java';
  const code = new Code(file.text, lang);
  const types = discoverTypes(code, lang).filter((t) => t.name);
  const ctx: Ctx = {
    code,
    lang,
    file: file.path,
    classes: new Map(),
    enumNames: new Set(),
    keys: new Map(),
    fields: new Map(),
    consts: collectConstants(code, lang, types),
    constValues: new Map(),
    warnings: [],
  };
  for (const t of types) {
    if (!ctx.classes.has(t.name)) ctx.classes.set(t.name, t);
    if (t.isEnum) ctx.enumNames.add(t.name);
  }

  const engines: EngineHint[] = [];
  const hint = (at: number, detail: string) => {
    if (!engines.length) engines.push({ engine: 'sqlite', line: code.lineAt(at), detail });
  };

  for (const t of types) if (t.isEnum) emitEnum(ctx, t, result.enums);

  // Entities and views first, so `@Relation` POJOs can look up the primary keys of this file.
  const entities: { t: TypeDecl; entity: RawEntity }[] = [];
  for (const t of types) {
    if (t.isEnum) continue;
    const kind = hasAnnotation(t.annotations, 'Entity') ? 'table' : hasAnnotation(t.annotations, 'DatabaseView') ? 'view' : undefined;
    if (!kind) continue;
    const entity = buildEntity(ctx, t, kind, result.relations);
    entities.push({ t, entity });
    ctx.keys.set(t.name, entity.columns.filter((c) => c.primaryKey).map((c) => c.name));
    hint(t.declStart, `Room ${kind === 'view' ? 'view' : 'entity'} ${t.name}`);
  }
  for (const { entity } of entities) result.entities.push(entity);

  const bases = new Set(entities.flatMap(({ t }) => t.extendsNames));
  for (const t of types) {
    if (t.isEnum || t.keyword === 'interface' || ctx.keys.has(t.name)) continue;
    const database = findAnnotation(t.annotations, 'Database');
    if (database) {
      hint(t.declStart, `Room @Database ${t.name}`);
      continue;
    }
    const fields = fieldsOf(ctx, t);
    if (fields.some((f) => hasAnnotation(f.annotations, 'Relation'))) {
      emitPojoRelations(ctx, fields, result.relations);
    } else if (bases.has(t.name) || fields.some((f) => isRoomColumnField(f))) {
      // A base class whose fields Room inherits (or an embeddable): only contributes columns.
      result.entities.push({
        name: t.name,
        kind: 'table',
        modelName: t.name,
        columns: buildColumns(ctx, t, '', false, 0),
        abstract: true,
        ...(t.extendsNames.length ? { extends: [...t.extendsNames] } : {}),
        source: sourceRef(ctx.file, code.lineAt(t.declStart)),
      });
    }
  }
  if (engines.length) result.engines = engines;
  if (ctx.warnings.length) result.warnings = ctx.warnings;
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Constants (`@Entity(tableName = User.TABLE_NAME)`, `@ColumnInfo(name = COL_ID)`)
// ─────────────────────────────────────────────────────────────────────────────────────────────

const CONST_DECL: Readonly<Record<'kotlin' | 'java', RegExp>> = {
  kotlin: /\bconst\s+val\s+([A-Za-z_]\w*)\s*(?::\s*(?:kotlin\.)?String\s*)?=/g,
  java: /\b(?:static\s+final|final\s+static)\s+(?:java\.lang\.)?String\s+([A-Za-z_$][\w$]*)\s*=/g,
};

/** String constants of the file with the classes / objects that enclose them. */
function collectConstants(code: Code, lang: Lang, types: readonly TypeDecl[]): ConstDef[] {
  const m = code.masked;
  const re = new RegExp(CONST_DECL[lang === 'kotlin' ? 'kotlin' : 'java'].source, 'g');
  const out: ConstDef[] = [];
  for (const mt of m.matchAll(re)) {
    const at = mt.index;
    const from = at + mt[0].length;
    let end = from;
    let depth = 0;
    for (; end < m.length; end++) {
      const c = m[end];
      if (c === '(' || c === '[' || c === '{') depth++;
      else if (c === ')' || c === ']' || c === '}') {
        if (depth === 0) break;
        depth--;
      } else if (depth === 0 && (c === ';' || (lang === 'kotlin' && c === '\n'))) break;
    }
    const enclosing = types.filter((t) => t.bodyOpen >= 0 && t.bodyOpen < at && at < t.bodyClose).sort((a, b) => a.bodyOpen - b.bodyOpen);
    out.push({
      name: mt[1],
      expr: code.slice(from, end).trim(),
      owners: enclosing.map((t) => t.name),
      ranges: enclosing.map((t) => [t.declStart, t.bodyClose]),
      at,
    });
    if (out.length >= 2000) break;
  }
  return out;
}

/**
 * Value of a string argument: a literal, or an expression of constants of this file
 * (`User.TABLE_NAME`, `COL_ID`, `PREFIX + "users"`). A constant that is not found is reported
 * (`fallback` says what is done instead) and gives `undefined`.
 */
function strArg(ctx: Ctx, span: Span | undefined, fallback: string): string | undefined {
  const r = constant(ctx, span);
  if (r.unresolved && span) warnUnresolved(ctx, span.start, r.unresolved, fallback);
  return r.value;
}

/** `{ value }` of a string literal or constant expression; `{ unresolved }` when it names constants not found here. */
function constant(ctx: Ctx, span: Span | undefined): { value?: string; unresolved?: string } {
  if (!span) return {};
  const literal = stringValue(span.text);
  if (literal !== undefined) return { value: literal };
  const value = evalConst(ctx, span.text, span.start, 0);
  if (value !== undefined) return { value };
  const names = span.text.replace(/"(?:[^"\\]|\\.)*"/g, '');
  return /^[\w$.\s+]+$/.test(names) && /[A-Za-z_$]/.test(names) ? { unresolved: span.text.trim().replace(/\s+/g, ' ') } : {};
}

/** Evaluates a constant expression used at offset `at` (which decides the scope of unqualified names). */
function evalConst(ctx: Ctx, expr: string, at: number, depth: number): string | undefined {
  const s = expr.trim();
  if (depth > 16 || !s) return undefined;
  const literal = stringValue(s);
  if (literal !== undefined) return literal;
  if (s.includes('+')) {
    // `PREFIX + "users"`: concatenation of literals and constants.
    const parts = s.split('+');
    if (parts.length > 64) return undefined;
    if (parts.some((p) => /["']/.test(p) && stringValue(p) === undefined)) return undefined;
    const values = parts.map((p) => evalConst(ctx, p, at, depth + 1));
    return values.every((v) => v !== undefined) ? values.join('') : undefined;
  }
  if (!/^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/.test(s)) return undefined;
  const segs = s
    .split('.')
    .map((p) => p.trim())
    .filter((p) => p !== 'Companion');
  const name = segs[segs.length - 1];
  let cands = ctx.consts.filter((c) => c.name === name);
  if (segs.length >= 2) {
    const owner = segs[segs.length - 2];
    cands = cands.filter((c) => c.owners.includes(owner));
  } else if (cands.length > 1) {
    // An unqualified name: the innermost class in scope first (its companion included), then the top level.
    const reach = (c: ConstDef) => Math.min(Infinity, ...c.ranges.filter(([a, b]) => a <= at && at <= b).map(([a, b]) => b - a));
    const best = Math.min(...cands.map(reach));
    const top = cands.filter((c) => !c.owners.length);
    if (best < Infinity) cands = cands.filter((c) => reach(c) === best);
    else if (top.length) cands = top;
  }
  const valueOf = (c: ConstDef): string | undefined => {
    const known = ctx.constValues.get(c);
    if (known !== undefined) return known ?? undefined;
    ctx.constValues.set(c, null); // a cycle evaluates to nothing
    const v = evalConst(ctx, c.expr, c.at, depth + 1);
    if (v !== undefined && v.length <= 4096) ctx.constValues.set(c, v);
    return v !== undefined && v.length <= 4096 ? v : undefined;
  };
  const values = new Set(cands.map(valueOf));
  if (values.size !== 1) return undefined;
  return [...values][0];
}

function warnUnresolved(ctx: Ctx, at: number, ref: string, fallback: string): void {
  const message = `Room: constant ${ref} is not defined in this file; ${fallback}.`;
  if (!ctx.warnings.some((w) => w.message === message)) ctx.warnings.push({ line: ctx.code.lineAt(at), message });
}

function isRoomColumnField(f: FieldInfo): boolean {
  return ['PrimaryKey', 'ColumnInfo', 'Embedded'].some((a) => hasAnnotation(f.annotations, a));
}

function fieldsOf(ctx: Ctx, t: TypeDecl): FieldInfo[] {
  let fields = ctx.fields.get(t);
  if (!fields) {
    fields = [];
    for (const f of collectFields(ctx.code, t, ctx.lang)) {
      if (!isPersistent(ctx, f)) continue;
      if (ctx.lang === 'kotlin' && !f.type.trim()) {
        // `var id = 0L`: Kotlin infers the type from the initializer.
        const inferred = inferKotlinType(f.initializer);
        if (!inferred) continue;
        if (inferred.collection && !['ColumnInfo', 'PrimaryKey', 'Embedded'].some((a) => hasAnnotation(f.annotations, a))) continue;
        fields.push({ ...f, type: inferred.type });
      } else fields.push(f);
    }
    ctx.fields.set(t, fields);
  }
  return fields;
}

/** Room skips static fields, `@Ignore`, Kotlin computed / delegated properties and (unless annotated) transient fields. */
function isPersistent(ctx: Ctx, f: FieldInfo): boolean {
  if (hasAnnotation(f.annotations, 'Ignore')) return false;
  if (/\bstatic\b/.test(f.modifiers)) return false;
  const transient = /\btransient\b/.test(f.modifiers) || hasAnnotation(f.annotations, 'Transient');
  if (transient && !['ColumnInfo', 'Embedded', 'Relation', 'PrimaryKey'].some((a) => hasAnnotation(f.annotations, a))) return false;
  if (ctx.lang === 'kotlin') {
    if (/\bby\b/.test(f.type)) return false; // delegated (`val x: Int by lazy { … }`)
    const after = f.propEnd !== undefined ? ctx.code.masked.slice(f.propEnd, f.propEnd + 80) : '';
    if (/^\s*by\b/.test(after)) return false; // delegated without a type (`val x by lazy { … }`)
    if (/^\s*(?:(?:private|protected|internal|public)\s+)?get\s*\(/.test(after)) {
      return false; // `val fullName: String get() = …` has no backing field
    }
  }
  return true;
}

const INT_LITERAL = String.raw`-?(?:0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*)`;
const COLLECTION_INIT: readonly [RegExp, string][] = [
  [/^(?:byteArrayOf|ByteArray)\b/, 'ByteArray'], // a BLOB, not a collection
  [/^(?:\w*[Ll]istOf|emptyList|\w*List)\b/, 'List'],
  [/^(?:\w*[Ss]etOf|emptySet|\w*Set)\b/, 'Set'],
  [/^(?:\w*[Mm]apOf|emptyMap|\w*Map)\b/, 'Map'],
  [/^(?:\w*[Aa]rrayOf|emptyArray|\w*Array)\b/, 'Array'],
];

/**
 * Type of an untyped Kotlin property from its initializer: `0` → Int, `0L` → Long, `0.0` → Double,
 * `0f` → Float, `""` → String, `false` → Boolean, `Date()` / `Instant.now()` → the class,
 * `Status.ACTIVE` → Status. Collection initialisers (`listOf()`, `mutableMapOf()`…) are flagged:
 * Room only stores them with a TypeConverter. `type` is empty when the expression says nothing.
 */
export function inferKotlinType(init: string | undefined): { type: string; collection?: boolean } | undefined {
  const s = init?.trim();
  if (!s) return undefined;
  if (new RegExp(`^${INT_LITERAL}[uU][lL]$`).test(s)) return { type: 'ULong' };
  if (new RegExp(`^${INT_LITERAL}[uU]$`).test(s)) return { type: 'UInt' };
  if (new RegExp(`^${INT_LITERAL}[lL]$`).test(s)) return { type: 'Long' };
  if (new RegExp(`^${INT_LITERAL}$`).test(s)) {
    const n = /^-?\d[\d_]*$/.test(s) ? Number(s.replace(/_/g, '')) : 0;
    return { type: Math.abs(n) > 2147483647 ? 'Long' : 'Int' };
  }
  if (/^-?(?:\d[\d_]*)?\.?\d[\d_]*(?:[eE][+-]?\d+)?[fF]$/.test(s)) return { type: 'Float' };
  if (/^-?(?:\d[\d_]*\.\d[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d+)?$|^-?\d[\d_]*[eE][+-]?\d+$/.test(s)) return { type: 'Double' };
  if (/^(?:true|false)$/.test(s)) return { type: 'Boolean' };
  if (/^'(?:[^'\\]|\\(?:u[\da-fA-F]{4}|.))'$/.test(s)) return { type: 'Char' };
  if (stringValue(s) !== undefined || /^"[^"]*"\s*\+/.test(s)) return { type: 'String' };
  if (/\.toString\s*\(\s*\)$/.test(s)) return { type: 'String' };
  if (/^System\s*\.\s*(?:currentTimeMillis|nanoTime)\s*\(\s*\)$/.test(s)) return { type: 'Long' };
  for (const [re, type] of COLLECTION_INIT) {
    if (re.test(s)) return type === 'ByteArray' ? { type } : { type, collection: true };
  }
  // `Status.ACTIVE`, `BigDecimal.ZERO`: a constant of the class.
  const constant = /^(?:[a-z_]\w*\.)*([A-Z]\w*)\s*\.\s*[A-Z][A-Z0-9_]*$/.exec(s);
  if (constant) return { type: constant[1] };
  // `Date()`, `UUID.randomUUID()`, `Instant.now()`, `java.util.Date()`: one call, nothing chained after it.
  const call = /^(?:[a-z_]\w*\.)*([A-Z]\w*)(?:\s*\.\s*[a-z]\w*)?\s*(?:<[^()]*>)?\s*\(/.exec(s);
  if (call && closingParen(s, call[0].length - 1) === s.length - 1) return { type: call[1] };
  return { type: '' };
}

/** Offset of the `)` closing the `(` at `open` (string literals skipped), or -1. */
function closingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "'") {
      i++;
      while (i < s.length && s[i] !== c) i += s[i] === '\\' ? 2 : 1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Entities and views
// ─────────────────────────────────────────────────────────────────────────────────────────────

function buildEntity(ctx: Ctx, t: TypeDecl, kind: 'table' | 'view', relations: RawRelation[]): RawEntity {
  const { code } = ctx;
  const ann = findAnnotation(t.annotations, kind === 'table' ? 'Entity' : 'DatabaseView');
  const args = ann && ann.open >= 0 ? code.args(ann.open) : undefined;
  const nameArg = args?.named.get(kind === 'table' ? 'tableName' : 'viewName');
  const explicit = strArg(ctx, nameArg, `the table name falls back to the class name "${t.name}"`);
  const name = explicit || t.name;
  const line = code.lineAt(t.declStart);
  let columns = buildColumns(ctx, t, '', false, 0);
  const ignored = new Set(stringList(ctx, args?.named.get('ignoredColumns'), 'ignoredColumns').map((c) => c.toLowerCase()));
  if (ignored.size) columns = columns.filter((c) => !ignored.has(c.name.toLowerCase()));
  const indexes: IndexDef[] = [];

  const entity: RawEntity = {
    name,
    kind,
    modelName: t.name,
    // Room uses the class name verbatim: never a guess, unless `tableName` names a constant not found.
    nameCertainty: !explicit && nameArg && stringValue(nameArg.text) === undefined ? 0 : 2,
    columns,
    engine: 'sqlite',
    source: sourceRef(ctx.file, line),
  };
  if (t.extendsNames.length) entity.extends = [...t.extendsNames];
  const doc = cleanComment(code.leadingComments(t.declStart).join('\n'));
  if (doc) entity.comment = doc;

  if (kind === 'table' && args) {
    // Composite / declared primary key: `primaryKeys = ["a", "b"]`.
    for (const pk of stringList(ctx, args.named.get('primaryKeys'), 'primaryKeys')) {
      const c = columns.find((x) => x.name === pk);
      if (c) {
        c.primaryKey = true;
        c.nullable = false;
      }
    }
    for (const sub of nested(code, args.named.get('indices'), 'Index')) {
      const ix = indexOf(ctx, sub, line);
      if (ix) indexes.push(ix);
    }
    for (const sub of nested(code, args.named.get('foreignKeys'), 'ForeignKey')) {
      const rel = foreignKey(ctx, sub, { name, model: t.name }, line);
      if (rel) relations.push(rel);
    }
  }
  indexes.push(...columnIndexes(ctx, t));
  if (indexes.length) entity.indexes = indexes;

  const fts = findAnnotation(t.annotations, 'Fts4') ?? findAnnotation(t.annotations, 'Fts3');
  if (kind === 'table' && fts) emitFts(ctx, t, fts, entity, relations);
  return entity;
}

/** FTS3/4 tables always have an INTEGER `rowid` key; `contentEntity` links them to the indexed table. */
function emitFts(ctx: Ctx, t: TypeDecl, fts: JvmAnnotation, entity: RawEntity, relations: RawRelation[]): void {
  const line = ctx.code.lineAt(t.declStart);
  entity.comment = entity.comment ?? `${fts.name.toUpperCase()} full-text search table`;
  let rowid = entity.columns.find((c) => c.primaryKey) ?? entity.columns.find((c) => c.name.toLowerCase() === 'rowid');
  if (!rowid) {
    rowid = column('rowid', 'INTEGER', { nullable: false, primaryKey: true, generated: true, source: sourceRef(ctx.file, line) });
    entity.columns.unshift(rowid);
  }
  const args = fts.open >= 0 ? ctx.code.args(fts.open) : undefined;
  const content = classRef(args?.named.get('contentEntity')?.text);
  if (!content) return;
  relations.push({
    from: { name: entity.name, model: t.name },
    fromColumns: [rowid.name],
    to: { model: content },
    toColumns: [],
    cardinality: 'one-to-one',
    kind: 'orm',
    optional: false,
    name: 'contentEntity',
    source: sourceRef(ctx.file, line),
  });
}

/**
 * Columns of a class: its own persistent fields plus flattened `@Embedded` ones (`prefix` applied,
 * nullable when the embedded field is). `forcePk` marks every column as primary key
 * (`@PrimaryKey @Embedded`).
 */
function buildColumns(ctx: Ctx, t: TypeDecl, prefix: string, nullableParent: boolean, depth: number, forcePk = false): Column[] {
  const out: Column[] = [];
  const add = (c: Column) => {
    if (!out.some((x) => x.name.toLowerCase() === c.name.toLowerCase())) out.push(c);
  };
  for (const f of fieldsOf(ctx, t)) {
    if (hasAnnotation(f.annotations, 'Relation')) continue;
    const embedded = findAnnotation(f.annotations, 'Embedded');
    const pk = forcePk || hasAnnotation(f.annotations, 'PrimaryKey');
    if (embedded) {
      const args = embedded.open >= 0 ? ctx.code.args(embedded.open) : undefined;
      const inner = prefix + (strArg(ctx, args?.named.get('prefix') ?? args?.positional[0], 'the @Embedded prefix is left out') ?? '');
      const typeName = simpleName(f.type);
      const decl = ctx.classes.get(typeName);
      const nullable = nullableParent || isNullableType(ctx, f);
      if (decl && depth < MAX_EMBED_DEPTH) {
        for (const c of buildColumns(ctx, decl, inner, nullable, depth + 1, pk)) add(c);
      } else {
        // Defined in another file: keep one placeholder so the embedded data is not silently lost.
        add(
          column(prefix + f.name, typeName, {
            nullable: nullable && !pk,
            primaryKey: pk,
            comment: `@Embedded ${typeName}${inner ? ` (prefix "${inner}")` : ''}: its columns are declared in another file`,
            source: sourceRef(ctx.file, ctx.code.lineAt(f.memberStart)),
          }),
        );
      }
      continue;
    }
    add(buildColumn(ctx, f, prefix, nullableParent, pk));
  }
  return out;
}

function buildColumn(ctx: Ctx, f: FieldInfo, prefix: string, nullableParent: boolean, pk: boolean): Column {
  const { code } = ctx;
  const info = findAnnotation(f.annotations, 'ColumnInfo');
  const args = info && info.open >= 0 ? code.args(info.open) : undefined;
  let own = strArg(ctx, args?.named.get('name'), `the column name falls back to the field name "${f.name}"`);
  if (!own || own === INHERIT_FIELD_NAME) own = f.name;
  const affinity = /\b(TEXT|INTEGER|REAL|BLOB)\b/.exec(args?.named.get('typeAffinity')?.text ?? '');
  const type = affinity ? AFFINITIES[affinity[1]] : typeName(f.type);
  const pkAnn = findAnnotation(f.annotations, 'PrimaryKey');
  const col = column(prefix + own, type, {
    nullable: !pk && (nullableParent || isNullableType(ctx, f)),
    primaryKey: pk,
    source: sourceRef(ctx.file, code.lineAt(f.memberStart)),
  });
  if (pkAnn && pkAnn.open >= 0 && boolValue(code.args(pkAnn.open).named.get('autoGenerate')?.text) === true) col.generated = true;
  const def = args?.named.get('defaultValue');
  if (def) {
    const v = stringValue(def.text);
    if (v !== undefined && v !== '[value-unspecified]') col.default = v;
  }
  const simple = simpleName(f.type);
  if (ctx.enumNames.has(simple)) col.enumRef = simple;
  const doc = code.leadingComments(f.memberStart);
  if (doc.length) {
    const comment = cleanComment(doc.join('\n'));
    if (comment) col.comment = comment;
  }
  return col;
}

/** Single-column indexes from `@ColumnInfo(index = true)`. */
function columnIndexes(ctx: Ctx, t: TypeDecl): IndexDef[] {
  const out: IndexDef[] = [];
  for (const f of fieldsOf(ctx, t)) {
    const info = findAnnotation(f.annotations, 'ColumnInfo');
    if (!info || info.open < 0) continue;
    const args = ctx.code.args(info.open);
    if (boolValue(args.named.get('index')?.text) !== true) continue;
    const name = constant(ctx, args.named.get('name')).value;
    out.push({ columns: [name && name !== INHERIT_FIELD_NAME ? name : f.name], unique: false, source: sourceRef(ctx.file, ctx.code.lineAt(f.memberStart)) });
  }
  return out;
}

/** `java.util.List<java.lang.String>` → `List<String>`: package qualifiers dropped, generics kept. */
function typeName(type: string): string {
  return type
    .trim()
    .replace(/\?+$/, '')
    .replace(/\b[a-z_]\w*\./g, '')
    .replace(/\s+/g, '')
    .replace(/,/g, ', ');
}

function isNullableType(ctx: Ctx, f: FieldInfo): boolean {
  if (ctx.lang === 'kotlin') return f.type.trim().endsWith('?');
  if (NON_NULL_ANNOTATIONS.some((a) => hasAnnotation(f.annotations, a))) return false;
  const t = f.type.trim();
  return !(PRIMITIVES.has(t) || (PRIMITIVES.has(simpleName(t)) && !/\[\s*\]$/.test(t)));
}

function indexOf(ctx: Ctx, sub: { open: number }, line: number): IndexDef | undefined {
  const args = ctx.code.args(sub.open);
  const value = args.named.get('value');
  let cols = value ? stringList(ctx, value, 'an Index') : [];
  if (!cols.length) cols = args.positional.flatMap((p) => stringList(ctx, p, 'an Index'));
  if (!cols.length) return undefined;
  const ix: IndexDef = { columns: cols, unique: boolValue(args.named.get('unique')?.text) === true, source: sourceRef(ctx.file, line) };
  const name = strArg(ctx, args.named.get('name'), 'the index name is left out');
  if (name) ix.name = name;
  return ix;
}

function foreignKey(ctx: Ctx, sub: { open: number }, self: { name: string; model: string }, line: number): RawRelation | undefined {
  const { code } = ctx;
  const args = code.args(sub.open);
  // Kotlin may pass them positionally: ForeignKey(entity, parentColumns, childColumns, onDelete, onUpdate).
  const arg = (key: string, i: number) => args.named.get(key) ?? args.positional[i];
  const target = classRef(arg('entity', 0)?.text);
  const childColumns = stringList(ctx, arg('childColumns', 2), 'a ForeignKey');
  if (!target || !childColumns.length) return undefined;
  const rel: RawRelation = {
    from: self,
    fromColumns: childColumns,
    to: { model: target },
    toColumns: stringList(ctx, arg('parentColumns', 1), 'a ForeignKey'),
    cardinality: 'many-to-one',
    kind: 'foreign-key',
    source: sourceRef(ctx.file, line),
  };
  const onDelete = fkAction(arg('onDelete', 3)?.text);
  const onUpdate = fkAction(arg('onUpdate', 4)?.text);
  if (onDelete) rel.onDelete = onDelete;
  if (onUpdate) rel.onUpdate = onUpdate;
  return rel;
}

function fkAction(text: string | undefined): string | undefined {
  const m = text ? /(\w+)\s*$/.exec(text.trim()) : null;
  return m ? FK_ACTIONS[m[1]] : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// POJOs with @Relation
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `data class UserWithPlaylists(@Embedded val user: User, @Relation(parentColumn = "id",
 * entityColumn = "ownerId") val playlists: List<Playlist>)` is a query result, not a table, but it
 * states how the tables relate. Relations that `foreignKeys` already declare are merged by the resolver.
 */
function emitPojoRelations(ctx: Ctx, fields: FieldInfo[], relations: RawRelation[]): void {
  const { code } = ctx;
  const parentField = fields.find((f) => hasAnnotation(f.annotations, 'Embedded'));
  const parent = parentField ? entityOf(ctx, simpleName(parentField.type), 0) : undefined;
  if (!parent) return;
  for (const f of fields) {
    const ann = findAnnotation(f.annotations, 'Relation');
    if (!ann || ann.open < 0) continue;
    const args = code.args(ann.open);
    const parentColumn = strArg(ctx, args.named.get('parentColumn'), 'the @Relation is left out');
    const entityColumn = strArg(ctx, args.named.get('entityColumn'), 'the @Relation is left out');
    const type = f.type.trim().replace(/\?+$/, '');
    const many = isCollectionType(type);
    const declared = classRef(args.named.get('entity')?.text);
    const child = declared ?? entityOf(ctx, simpleName(many ? (collectionElement(type) ?? type) : type), 0);
    if (!child || !parentColumn || !entityColumn) continue;
    const src = sourceRef(ctx.file, code.lineAt(f.memberStart));
    const junction = args.named.get('associateBy');
    const jm = junction ? /\bJunction\s*\(/.exec(code.masked.slice(junction.start, junction.end)) : null;
    if (junction && jm) {
      const jargs = code.args(junction.start + jm.index + jm[0].length - 1);
      const through = classRef((jargs.named.get('value') ?? jargs.positional[0])?.text);
      if (!through) continue;
      relations.push({
        from: { model: parent },
        fromColumns: [parentColumn],
        to: { model: child },
        toColumns: [entityColumn],
        cardinality: 'many-to-many',
        kind: 'orm',
        through: { model: through },
        navigation: f.name,
        source: src,
      });
      continue;
    }
    // The foreign key usually lives on the child (`entityColumn`); when the child side is its own
    // key and the parent side is not (`PostWithAuthor`: parentColumn = "authorId", entityColumn = "id"),
    // the parent holds it.
    const onParent = isKeyOf(ctx, child, entityColumn) && !isKeyOf(ctx, parent, parentColumn);
    relations.push(
      onParent
        ? { from: { model: parent }, fromColumns: [parentColumn], to: { model: child }, toColumns: [entityColumn], cardinality: 'many-to-one', kind: 'orm', navigation: f.name, source: src }
        : many
          ? { from: { model: parent }, fromColumns: [parentColumn], to: { model: child }, toColumns: [entityColumn], cardinality: 'one-to-many', kind: 'orm', navigation: f.name, source: src }
          : { from: { model: child }, fromColumns: [entityColumn], to: { model: parent }, toColumns: [parentColumn], cardinality: 'one-to-one', kind: 'orm', source: src },
    );
  }
}

/** The entity a POJO type stands for: itself, or (for a POJO of this file) its `@Embedded` parent. */
function entityOf(ctx: Ctx, name: string, depth: number): string | undefined {
  if (!name) return undefined;
  const decl = ctx.classes.get(name);
  if (!decl || ctx.keys.has(name) || depth > MAX_EMBED_DEPTH) return name;
  const fields = fieldsOf(ctx, decl);
  if (!fields.some((f) => hasAnnotation(f.annotations, 'Relation'))) return name;
  const embedded = fields.find((f) => hasAnnotation(f.annotations, 'Embedded'));
  return embedded ? entityOf(ctx, simpleName(embedded.type), depth + 1) : name;
}

function isKeyOf(ctx: Ctx, model: string, col: string): boolean {
  const keys = ctx.keys.get(model);
  if (keys?.length) return keys.some((k) => k.toLowerCase() === col.toLowerCase());
  const loose = col.toLowerCase().replace(/_/g, '');
  return loose === 'id' || loose === `${model.toLowerCase()}id`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Enums and helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

function emitEnum(ctx: Ctx, t: TypeDecl, out: RawEnum[]): void {
  const { code } = ctx;
  if (t.bodyOpen < 0 || t.bodyClose < 0) return;
  const m = code.masked;
  let end = t.bodyClose;
  let depth = 0;
  for (let i = t.bodyOpen + 1; i < t.bodyClose; i++) {
    const c = m[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) {
      end = i;
      break;
    }
  }
  const values: string[] = [];
  for (const part of code.split(t.bodyOpen + 1, end, ',')) {
    const idm = /^(?:@\w+(?:\([^)]*\))?\s*)*([A-Za-z_]\w*)/.exec(part.text);
    if (idm) values.push(idm[1]);
  }
  if (values.length) out.push({ name: t.name, values, source: sourceRef(ctx.file, code.lineAt(t.declStart)) });
}

/** `User::class` / `User.class` / `com.app.User::class.java` → `User`. */
function classRef(text: string | undefined): string | undefined {
  const m = text ? /([A-Za-z_][\w.]*?)\s*(?:::\s*class|\.class)\b/.exec(text) : null;
  return m ? simpleName(m[1]) : undefined;
}

/**
 * String values of an annotation array argument: `["a", "b"]`, `arrayOf("a")`, `{"a", "b"}` or `"a"`
 * (items may name constants of this file; `what` names the argument for the unresolved-constant warning).
 */
function stringList(ctx: Ctx, span: Span | undefined, what: string): string[] {
  if (!span) return [];
  const { code } = ctx;
  const m = code.masked;
  let open = span.start;
  const call = /^(?:arrayOf|listOf|setOf)\s*\(/.exec(m.slice(span.start, Math.min(span.end, span.start + 16)));
  if (call) open = span.start + call[0].length - 1;
  const items = m[open] === '[' || m[open] === '{' || m[open] === '(' ? code.items(open) : [span];
  return items.map((p) => strArg(ctx, p, `it is left out of ${what}`)).filter((s): s is string => s !== undefined && s !== '');
}

/** Nested annotation calls (`ForeignKey(…)`, `@Index(…)`) inside an annotation argument. */
function nested(code: Code, span: Span | undefined, name: string): { open: number }[] {
  if (!span) return [];
  const out: { open: number }[] = [];
  const re = new RegExp(`(?:^|[^\\w.$])@?${name}\\s*\\(`, 'g');
  const text = code.masked.slice(span.start, span.end);
  let mt: RegExpExecArray | null;
  while ((mt = re.exec(text))) {
    const open = span.start + mt.index + mt[0].length - 1;
    out.push({ open });
    const close = code.closing(open);
    if (close > open) re.lastIndex = Math.max(re.lastIndex, close - span.start);
  }
  return out;
}

function detect(file: SourceFile): boolean {
  const t = file.text;
  if (!ROOM_IMPORT.test(t)) return false;
  return /@(?:Entity|DatabaseView|Database|Fts[34]|Relation|PrimaryKey|ColumnInfo|Embedded)\b/.test(t);
}

export const roomParser: SchemaParser = {
  kind: 'room',
  extensions: ['.kt', '.java'],
  detect,
  parse,
};
