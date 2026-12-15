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
 * Kotlin `String?` is nullable and `String` is not; in Java primitives and `@NonNull` fields are
 * NOT NULL and everything else is nullable. Fields of non-entity base classes that carry Room column
 * annotations are emitted as abstract bases, so inherited columns also work across files.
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
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Parse
// ─────────────────────────────────────────────────────────────────────────────────────────────

function parse(file: SourceFile): ParseResult {
  const result: ParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const lang: Lang = extOf(file.path) === '.kt' ? 'kotlin' : 'java';
  const code = new Code(file.text, lang);
  const types = discoverTypes(code, lang).filter((t) => t.name);
  const ctx: Ctx = { code, lang, file: file.path, classes: new Map(), enumNames: new Set(), keys: new Map(), fields: new Map() };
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
  return result;
}

function isRoomColumnField(f: FieldInfo): boolean {
  return ['PrimaryKey', 'ColumnInfo', 'Embedded'].some((a) => hasAnnotation(f.annotations, a));
}

function fieldsOf(ctx: Ctx, t: TypeDecl): FieldInfo[] {
  let fields = ctx.fields.get(t);
  if (!fields) ctx.fields.set(t, (fields = collectFields(ctx.code, t, ctx.lang).filter((f) => isPersistent(ctx, f))));
  return fields;
}

/** Room skips static fields, `@Ignore`, Kotlin computed / delegated properties and (unless annotated) transient fields. */
function isPersistent(ctx: Ctx, f: FieldInfo): boolean {
  if (hasAnnotation(f.annotations, 'Ignore')) return false;
  if (/\bstatic\b/.test(f.modifiers)) return false;
  const transient = /\btransient\b/.test(f.modifiers) || hasAnnotation(f.annotations, 'Transient');
  if (transient && !['ColumnInfo', 'Embedded', 'Relation', 'PrimaryKey'].some((a) => hasAnnotation(f.annotations, a))) return false;
  if (ctx.lang === 'kotlin') {
    if (/\bby\b/.test(f.type) || !f.type.trim()) return false; // delegated or untyped (`val x by lazy`)
    if (f.propEnd !== undefined && /^\s*(?:(?:private|protected|internal|public)\s+)?get\s*\(/.test(ctx.code.masked.slice(f.propEnd, f.propEnd + 80))) {
      return false; // `val fullName: String get() = …` has no backing field
    }
  }
  return true;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Entities and views
// ─────────────────────────────────────────────────────────────────────────────────────────────

function buildEntity(ctx: Ctx, t: TypeDecl, kind: 'table' | 'view', relations: RawRelation[]): RawEntity {
  const { code } = ctx;
  const ann = findAnnotation(t.annotations, kind === 'table' ? 'Entity' : 'DatabaseView');
  const args = ann && ann.open >= 0 ? code.args(ann.open) : undefined;
  const explicit = str(args?.named.get(kind === 'table' ? 'tableName' : 'viewName'));
  const name = explicit || t.name;
  const line = code.lineAt(t.declStart);
  let columns = buildColumns(ctx, t, '', false, 0);
  const ignored = new Set(stringList(code, args?.named.get('ignoredColumns')).map((c) => c.toLowerCase()));
  if (ignored.size) columns = columns.filter((c) => !ignored.has(c.name.toLowerCase()));
  const indexes: IndexDef[] = [];

  const entity: RawEntity = {
    name,
    kind,
    modelName: t.name,
    nameCertainty: 2, // Room uses the class name verbatim: never a guess
    columns,
    engine: 'sqlite',
    source: sourceRef(ctx.file, line),
  };
  if (t.extendsNames.length) entity.extends = [...t.extendsNames];
  const doc = cleanComment(code.leadingComments(t.declStart).join('\n'));
  if (doc) entity.comment = doc;

  if (kind === 'table' && args) {
    // Composite / declared primary key: `primaryKeys = ["a", "b"]`.
    for (const pk of stringList(code, args.named.get('primaryKeys'))) {
      const c = columns.find((x) => x.name === pk);
      if (c) {
        c.primaryKey = true;
        c.nullable = false;
      }
    }
    for (const sub of nested(code, args.named.get('indices'), 'Index')) {
      const ix = indexOf(code, sub, line, ctx.file);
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
      const inner = prefix + (str(args?.named.get('prefix') ?? args?.positional[0]) ?? '');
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
  let own = str(args?.named.get('name'));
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
    const name = str(args.named.get('name'));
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

function indexOf(code: Code, sub: { open: number }, line: number, file: string): IndexDef | undefined {
  const args = code.args(sub.open);
  const value = args.named.get('value');
  let cols = value ? stringList(code, value) : [];
  if (!cols.length) cols = args.positional.flatMap((p) => stringList(code, p));
  if (!cols.length) return undefined;
  const ix: IndexDef = { columns: cols, unique: boolValue(args.named.get('unique')?.text) === true, source: sourceRef(file, line) };
  const name = str(args.named.get('name'));
  if (name) ix.name = name;
  return ix;
}

function foreignKey(ctx: Ctx, sub: { open: number }, self: { name: string; model: string }, line: number): RawRelation | undefined {
  const { code } = ctx;
  const args = code.args(sub.open);
  // Kotlin may pass them positionally: ForeignKey(entity, parentColumns, childColumns, onDelete, onUpdate).
  const arg = (key: string, i: number) => args.named.get(key) ?? args.positional[i];
  const target = classRef(arg('entity', 0)?.text);
  const childColumns = stringList(code, arg('childColumns', 2));
  if (!target || !childColumns.length) return undefined;
  const rel: RawRelation = {
    from: self,
    fromColumns: childColumns,
    to: { model: target },
    toColumns: stringList(code, arg('parentColumns', 1)),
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
    const parentColumn = str(args.named.get('parentColumn'));
    const entityColumn = str(args.named.get('entityColumn'));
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

function str(span: Span | undefined): string | undefined {
  return span ? stringValue(span.text) : undefined;
}

/** `User::class` / `User.class` / `com.app.User::class.java` → `User`. */
function classRef(text: string | undefined): string | undefined {
  const m = text ? /([A-Za-z_][\w.]*?)\s*(?:::\s*class|\.class)\b/.exec(text) : null;
  return m ? simpleName(m[1]) : undefined;
}

/** String values of an annotation array argument: `["a", "b"]`, `arrayOf("a")`, `{"a", "b"}` or `"a"`. */
function stringList(code: Code, span: Span | undefined): string[] {
  if (!span) return [];
  const m = code.masked;
  let open = span.start;
  const call = /^(?:arrayOf|listOf|setOf)\s*\(/.exec(m.slice(span.start, Math.min(span.end, span.start + 16)));
  if (call) open = span.start + call[0].length - 1;
  if (m[open] === '[' || m[open] === '{' || m[open] === '(') {
    return code
      .items(open)
      .map((p) => stringValue(p.text))
      .filter((s): s is string => s !== undefined && s !== '');
  }
  const single = stringValue(span.text);
  return single ? [single] : [];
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
