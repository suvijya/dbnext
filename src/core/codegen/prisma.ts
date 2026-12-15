/**
 * Prisma schema generator (`schema.prisma`).
 *
 * Every model keeps its table (`@@map`), every field its column (`@map`), so `prisma db pull` on the
 * existing database would produce the same structure. Relations are declared on both sides, with a
 * relation name when the pair of models is ambiguous (several foreign keys, self references).
 * Many-to-many relations become Prisma implicit relations when their join table follows Prisma's
 * `_Name(A, B)` convention, otherwise the join table is an explicit model.
 */

import type { SchemaModel } from '../model';
import { camelCase, pascalCase, pluralize } from '../naming';
import {
  analyzeSchema,
  align,
  declaredModelName,
  dq,
  enumBaseName,
  headerLines,
  identifier,
  modelBaseName,
  oneLine,
  prismaManaged,
  prismaModelName,
  relationStem,
  Scope,
  skippedTodos,
  takeNames,
  type CodegenOptions,
  type NameRequest,
  type GenColumn,
  type GenDefault,
  type GenEnum,
  type GenForeignKey,
  type GenManyToMany,
  type GenTable,
  type ReferentialAction,
} from './common';

type Provider = 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver' | 'cockroachdb';

const RESERVED_MODELS = new Set([
  'String', 'Boolean', 'Int', 'BigInt', 'Float', 'Decimal', 'DateTime', 'Json', 'Bytes', 'Unsupported',
  'PrismaClient', 'Prisma', 'Model',
]);

const ACTION: Readonly<Record<ReferentialAction, string>> = {
  CASCADE: 'Cascade',
  'SET NULL': 'SetNull',
  'SET DEFAULT': 'SetDefault',
  RESTRICT: 'Restrict',
  'NO ACTION': 'NoAction',
};

interface ModelInfo {
  table: GenTable;
  name: string;
  /** Column name → field name. */
  fields: Map<string, string>;
  scope: Scope;
  /** No unique criterion: emitted with `@@ignore`, like `prisma db pull` does. */
  ignored: boolean;
  lines: string[][];
  extra: string[];
}

interface Implicit {
  m: GenManyToMany;
  /** Relation name; undefined when Prisma's default `AToB` already names the join table. */
  name?: string;
}

export function generatePrisma(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const provider: Provider = s.engine === 'cockroachdb' ? 'cockroachdb' : s.dialect;
  const scope = new Scope(RESERVED_MODELS, (n) => `${n}Model`, true);
  const out: string[] = [];
  const todos = [...s.todos, ...skippedTodos(s, 'Prisma')];

  // Names: enums and models share one namespace. The names of a Prisma source are kept verbatim and
  // reserved first, so a model derived from a table name never takes one (Prisma Client accessors
  // such as `prisma.userRoleLog` must keep pointing at the same table).
  const requests: NameRequest<GenEnum | GenTable>[] = [];
  for (const en of s.enums) requests.push({ key: en, ...enumBaseName(en, model) });
  for (const t of s.tables) {
    const own = prismaModelName(t);
    requests.push(own ? { key: t, base: own, declared: true } : { key: t, base: modelBaseName(t), declared: !!declaredModelName(t) });
  }
  const names = takeNames(scope, requests);
  const enumNames = new Map<GenEnum, string>(s.enums.map((en) => [en, names.get(en)!]));
  const infos = new Map<GenTable, ModelInfo>();
  for (const t of s.tables) {
    infos.set(t, { table: t, name: names.get(t)!, fields: new Map(), scope: new Scope(), ignored: false, lines: [], extra: [] });
  }

  // Implicit many-to-many relations: pure join tables in Prisma's own `_Name(A, B)` shape.
  const implicit = new Map<GenTable, Implicit>();
  for (const t of s.tables) {
    const m = t.joinOf;
    if (!m) continue;
    const a = infos.get(m.a)!.name;
    const b = infos.get(m.b)!.name;
    const shape =
      /^_\w+$/.test(t.name) &&
      t.columns.length === 2 &&
      m.aKey.fromColumns.length === 1 &&
      m.bKey.fromColumns.length === 1 &&
      m.aKey.fromColumns[0] === 'A' &&
      m.bKey.fromColumns[0] === 'B' &&
      m.aKey.toPrimaryKey &&
      m.bKey.toPrimaryKey &&
      a <= b &&
      !m.a.schema === !t.schema;
    if (!shape) continue;
    const relName = t.name.slice(1);
    implicit.set(t, { m, ...(relName !== `${a}To${b}` ? { name: relName } : {}) });
  }
  const emitted = s.tables.filter((t) => !implicit.has(t));
  const schemas = new Set(emitted.map((t) => t.schema).filter((x): x is string => !!x));
  const defaultSchema = provider === 'sqlserver' ? 'dbo' : 'public';
  if (schemas.size) schemas.add(defaultSchema);

  // Scalar fields.
  for (const t of emitted) {
    const info = infos.get(t)!;
    for (const c of t.columns) info.fields.set(c.name, info.scope.take(fieldName(c.name)));
    info.ignored = !hasIdentity(t);
  }

  // Relation names: needed when two models are linked more than once, and for self relations.
  const pairCount = new Map<string, number>();
  const pairKey = (x: GenTable, y: GenTable) => [infos.get(x)!.name, infos.get(y)!.name].sort().join('|');
  const bump = (x: GenTable, y: GenTable) => pairCount.set(pairKey(x, y), (pairCount.get(pairKey(x, y)) ?? 0) + 1);
  for (const t of emitted) for (const fk of t.outgoing) bump(fk.from, fk.to);
  for (const imp of implicit.values()) bump(imp.m.a, imp.m.b);
  const needsName = (x: GenTable, y: GenTable) => x === y || (pairCount.get(pairKey(x, y)) ?? 0) > 1;

  // Columns and forward relations.
  const usedRelationNames = new Set<string>();
  const fkNames = new Map<GenForeignKey, string | undefined>();
  const forwardField = new Map<GenForeignKey, string>();
  for (const t of emitted) {
    const info = infos.get(t)!;
    const pkSingle = t.primaryKey.length === 1 ? t.primaryKey[0] : undefined;
    for (const c of t.columns) info.lines.push(columnLine(c, info, provider, enumNames, c.name === pkSingle));
    for (const fk of t.outgoing) {
      const target = infos.get(fk.to)!;
      const field = info.scope.take(camelCase(relationStem(fk, target.name)) || 'related', [camelCase(`${relationStem(fk, target.name)}_rel`)]);
      forwardField.set(fk, field);
      let name: string | undefined;
      if (needsName(fk.from, fk.to)) {
        const fromPrisma = fk.relation?.sources.includes('prisma') && fk.relation.name && /^[A-Za-z]\w*$/.test(fk.relation.name);
        name = uniqueName(fromPrisma ? fk.relation!.name! : `${info.name}${pascalCase(field)}`, usedRelationNames);
      }
      fkNames.set(fk, name);
      const args: string[] = [];
      if (name) args.push(dq(name));
      args.push(`fields: [${fk.fromColumns.map((c) => info.fields.get(c)).join(', ')}]`);
      args.push(`references: [${fk.toColumns.map((c) => target.fields.get(c)).join(', ')}]`);
      const declared = fk.relation?.kind === 'foreign-key' && !fk.relation.sources.includes('prisma');
      // Without explicit actions Prisma would create the foreign key with its own defaults (Restrict /
      // SetNull, Cascade on update): spell out the database's actions unless they are those defaults.
      const onDelete = fk.onDelete ?? (fk.inferred ? undefined : 'NO ACTION');
      const onUpdate = fk.onUpdate ?? (fk.inferred ? undefined : 'NO ACTION');
      const fromPrisma = prismaManaged(fk.relation);
      if (onDelete && !(fromPrisma && onDelete === (fk.optional ? 'SET NULL' : 'RESTRICT'))) args.push(`onDelete: ${ACTION[onDelete]}`);
      if (onUpdate && !(fromPrisma && onUpdate === 'CASCADE')) args.push(`onUpdate: ${ACTION[onUpdate]}`);
      if (fk.relation?.name && declared) args.push(`map: ${dq(fk.relation.name)}`);
      const attrs = [`@relation(${args.join(', ')})`];
      if (target.ignored) attrs.push('@ignore');
      const notes = fk.inferred ? ['inferred from the column name: no foreign key is declared in the source'] : [];
      info.lines.push(['  ' + field, `${target.name}${fk.optional ? '?' : ''}`, attrs.join(' ') + trailing(notes)]);
    }
  }

  // Back relations of one-to-many / one-to-one foreign keys.
  for (const t of emitted) {
    const info = infos.get(t)!;
    for (const fk of t.incoming) {
      if (implicit.has(fk.from)) continue;
      const from = infos.get(fk.from)!;
      const forward = forwardField.get(fk)!;
      const base = fk.oneToOne ? from.name : pluralize(from.name);
      const stem = needsName(fk.from, fk.to) ? `${forward}_${base}` : base;
      const field = info.scope.take(camelCase(stem) || 'related');
      const name = fkNames.get(fk);
      const attrs = [name ? `@relation(${dq(name)})` : '', from.ignored ? '@ignore' : ''].filter(Boolean).join(' ');
      info.lines.push(['  ' + field, fk.oneToOne ? `${from.name}?` : `${from.name}[]`, attrs]);
    }
  }

  // Implicit many-to-many list fields.
  for (const imp of implicit.values()) {
    const a = infos.get(imp.m.a)!;
    const b = infos.get(imp.m.b)!;
    const name = imp.name ?? (needsName(imp.m.a, imp.m.b) ? `${a.name}To${b.name}` : undefined);
    const attr = name ? `@relation(${dq(name)})` : '';
    const aField = a.scope.take(camelCase(pluralize(b.name)));
    a.lines.push(['  ' + aField, `${b.name}[]`, attr]);
    const bField = b.scope.take(camelCase(pluralize(a.name)), a === b ? [`${camelCase(pluralize(a.name))}Inverse`] : []);
    b.lines.push(['  ' + bField, `${a.name}[]`, attr]);
  }

  // Header, generator and datasource.
  for (const line of headerLines(s, 'Prisma models')) out.push(`// ${line}`);
  for (const todo of todos) out.push(`// TODO: ${oneLine(todo)}`);
  out.push('', 'generator client {', '  provider = "prisma-client-js"', '}', '', 'datasource db {', `  provider = ${dq(provider)}`, '  url      = env("DATABASE_URL")');
  if (schemas.size) out.push(`  schemas  = [${[...schemas].sort().map(dq).join(', ')}]`);
  out.push('}');

  // Enums.
  for (const en of s.enums) {
    out.push('', `enum ${enumNames.get(en)} {`);
    const rows: string[][] = [];
    for (const [value, ident] of enumIdentifiers(en)) rows.push(['  ' + ident, ident !== value ? `@map(${dq(value)})` : '']);
    out.push(...align(rows));
    const name = enumNames.get(en)!;
    const tail: string[] = [];
    if (name !== en.name) tail.push(`  @@map(${dq(en.name)})`);
    if (schemas.size) tail.push(`  @@schema(${dq(en.def.schema ?? defaultSchema)})`);
    if (tail.length) out.push('', ...tail);
    out.push('}');
  }

  // Models.
  for (const t of emitted) {
    const info = infos.get(t)!;
    const blockTodos = [...t.todos];
    if (info.ignored) blockTodos.push('no primary key or unique constraint: Prisma requires one, so the model is ignored by Prisma Client (@@ignore)');
    out.push('');
    if (t.entity.comment && !t.synthetic) for (const l of t.entity.comment.split('\n')) out.push(`/// ${oneLine(l)}`);
    for (const todo of blockTodos) out.push(`// TODO: ${oneLine(todo)}`);
    out.push(`model ${info.name} {`);
    out.push(...align(info.lines));
    const attrs: string[] = [];
    if (t.primaryKey.length > 1) attrs.push(`@@id([${t.primaryKey.map((c) => info.fields.get(c)).join(', ')}])`);
    for (const u of t.uniques) attrs.push(`@@unique([${u.columns.map((c) => info.fields.get(c)).join(', ')}]${u.name ? `, map: ${dq(u.name)}` : ''})`);
    for (const ix of t.indexes) attrs.push(`@@index([${ix.columns.map((c) => info.fields.get(c)).join(', ')}]${ix.name ? `, map: ${dq(ix.name)}` : ''})`);
    if (info.name !== t.name) attrs.push(`@@map(${dq(t.name)})`);
    if (schemas.size) attrs.push(`@@schema(${dq(t.schema ?? defaultSchema)})`);
    if (info.ignored) attrs.push('@@ignore');
    if (attrs.length) out.push('', ...attrs.map((a) => `  ${a}`));
    out.push('}');
  }
  return `${out.join('\n')}\n`;
}

/** Prisma field naming: camelCase of the column name (`display_name` → `displayName`). */
function fieldName(column: string): string {
  const camel = camelCase(column);
  return identifier(camel && /^[A-Za-z]/.test(camel) ? camel : column, 'f');
}

function uniqueName(base: string, used: Set<string>): string {
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}${i}`;
  used.add(name);
  return name;
}

function hasIdentity(t: GenTable): boolean {
  if (t.primaryKey.length) return true;
  const required = (c: string) => t.columns.some((x) => x.name === c && !x.column.nullable);
  if (t.columns.some((c) => c.column.unique && !c.column.nullable)) return true;
  return t.uniques.some((u) => u.columns.every(required));
}

/** Enum value → Prisma identifier (`read-only` → `read_only` + `@map("read-only")`). */
export function enumIdentifiers(en: GenEnum): Map<string, string> {
  const out = new Map<string, string>();
  const used = new Set<string>();
  for (const v of en.values) {
    let ident = /^[A-Za-z][A-Za-z0-9_]*$/.test(v) ? v : identifier(v, 'v').replace(/^_+/, '');
    if (!/^[A-Za-z]/.test(ident)) ident = `v${ident}`;
    let unique = ident;
    for (let i = 2; used.has(unique); i++) unique = `${ident}_${i}`;
    used.add(unique);
    out.set(v, unique);
  }
  return out;
}

function trailing(notes: string[]): string {
  return notes.length ? ` // TODO: ${notes.map(oneLine).join('; ')}` : '';
}

function columnLine(c: GenColumn, info: ModelInfo, provider: Provider, enumNames: Map<GenEnum, string>, id: boolean): string[] {
  const field = info.fields.get(c.name)!;
  const t = scalar(c, provider, enumNames);
  const notes = [...c.todos, ...t.notes];
  let type = t.type;
  if (c.type.array && t.list) {
    type += '[]';
    // Prisma lists cannot be optional: the column (created by Prisma as a nullable array) keeps its NULLs.
    if (c.column.nullable) notes.push('nullable array: Prisma lists cannot be optional, read NULL as an empty list');
  } else if (c.column.nullable && !id) type += '?';
  const attrs: string[] = [];
  if (id) attrs.push('@id');
  const def = defaultAttr(c, t.type, c.type.array && t.list, c.enum ? enumIdentifiers(c.enum) : undefined);
  if (def) attrs.push(def);
  if (c.column.unique && !id) attrs.push('@unique');
  if (
    !def &&
    c.column.generated &&
    /^updated_?at$/i.test(c.name) &&
    (c.type.kind === 'datetime' || c.type.kind === 'timestamptz')
  ) {
    attrs.push('@updatedAt');
  }
  if (field !== c.name) attrs.push(`@map(${dq(c.name)})`);
  if (t.db) attrs.push(`@db.${t.db}`);
  const rows = ['  ' + field, type, attrs.join(' ') + trailing(notes)];
  if (c.column.comment) info.lines.push([`  /// ${oneLine(c.column.comment)}`]);
  return rows;
}

function defaultAttr(c: GenColumn, prismaType: string, list: boolean, enumIdents: Map<string, string> | undefined): string | undefined {
  const integer = c.type.kind === 'smallint' || c.type.kind === 'integer' || c.type.kind === 'bigint';
  if (c.autoIncrement && integer && !c.type.array) return '@default(autoincrement())';
  const d: GenDefault | undefined = c.default;
  if (!d || c.type.array) {
    if (d?.kind === 'expression') return `@default(dbgenerated(${dq(d.sql)}))`;
    // Lists (PostgreSQL) take a list default; elsewhere the array is a Json column holding `[]`.
    if (d?.kind === 'emptyArray') return list ? '@default([])' : `@default(${dq('[]')})`;
    return undefined;
  }
  switch (d.kind) {
    case 'now':
      return prismaType === 'DateTime' ? '@default(now())' : `@default(dbgenerated(${dq('now()')}))`;
    case 'uuid':
      return d.expression ? `@default(dbgenerated(${dq(d.expression)}))` : prismaType === 'String' ? '@default(uuid())' : undefined;
    case 'json':
      return prismaType === 'Json' ? `@default(${dq(d.text)})` : `@default(dbgenerated(${dq(`'${d.text.replace(/'/g, "''")}'`)}))`;
    case 'emptyArray':
    case 'unsupported':
      return undefined;
    case 'string':
      if (enumIdents) {
        const ident = enumIdents.get(d.value);
        return ident ? `@default(${ident})` : undefined;
      }
      if (prismaType === 'Boolean' || prismaType === 'Int' || prismaType === 'BigInt' || prismaType === 'Float' || prismaType === 'Decimal') {
        return `@default(dbgenerated(${dq(`'${d.value.replace(/'/g, "''")}'`)}))`;
      }
      return `@default(${dq(d.value)})`;
    case 'number':
      return prismaType === 'String' ? `@default(${dq(d.text)})` : `@default(${d.text})`;
    case 'boolean':
      return prismaType === 'Boolean' ? `@default(${d.value})` : `@default(dbgenerated(${dq(String(d.value))}))`;
    case 'null':
      return undefined;
    case 'expression':
      return `@default(dbgenerated(${dq(d.sql)}))`;
  }
}

interface PrismaType {
  type: string;
  db?: string;
  /** `[]` may be appended (native list). */
  list: boolean;
  notes: string[];
}

function precisionOf(raw: string, fallback: number): number {
  const m = /\(\s*(\d+)\s*\)/.exec(raw);
  return m ? Number(m[1]) : fallback;
}

function scalar(c: GenColumn, p: Provider, enumNames: Map<GenEnum, string>): PrismaType {
  const t = c.type;
  const pg = p === 'postgresql' || p === 'cockroachdb';
  const my = p === 'mysql';
  const ms = p === 'sqlserver';
  const lite = p === 'sqlite';
  const notes: string[] = [];
  const listOk = pg;
  const r = (type: string, db?: string): PrismaType => ({ type, ...(db && !lite ? { db } : {}), list: listOk, notes });
  if (t.array && !listOk) {
    notes.push(`array column: ${p} has no list type, stored as JSON`);
    return { type: 'Json', list: false, notes };
  }
  const prismaRaw = /^(?:String|Int|BigInt|Float|Decimal|Boolean|DateTime|Json|Bytes)$/.test(t.raw.trim());
  switch (t.kind) {
    case 'string':
      if (t.length) return r('String', ms ? `NVarChar(${t.length})` : `VarChar(${t.length})`);
      if (prismaRaw) return r('String');
      return r('String', pg ? 'VarChar' : my ? 'VarChar(255)' : undefined);
    case 'text':
      if (my) return r('String', /^longtext/i.test(t.raw) ? 'LongText' : /^mediumtext/i.test(t.raw) ? 'MediumText' : 'Text');
      return r('String', ms ? 'NVarChar(Max)' : undefined);
    case 'char':
      return r('String', `${ms ? 'NChar' : 'Char'}(${t.length ?? 1})`);
    case 'smallint':
      return r('Int', 'SmallInt');
    case 'integer':
      return r('Int');
    case 'bigint':
      return r('BigInt');
    case 'float':
      return r('Float', my ? 'Float' : 'Real');
    case 'double':
      return r('Float');
    case 'decimal':
      if (t.precision !== undefined) return r('Decimal', `Decimal(${t.precision}, ${t.scale ?? 0})`);
      return r('Decimal', pg ? 'Decimal' : undefined);
    case 'boolean':
      return r('Boolean');
    case 'date':
      return r('DateTime', 'Date');
    case 'time':
      return r('DateTime', ms ? 'Time' : `Time(${precisionOf(t.raw, pg ? 6 : 0)})`);
    case 'datetime':
      if (prismaRaw) return r('DateTime');
      if (pg) return r('DateTime', `Timestamp(${precisionOf(t.raw, 6)})`);
      if (my) return r('DateTime', /^timestamp/i.test(t.raw) ? `Timestamp(${precisionOf(t.raw, 0)})` : `DateTime(${precisionOf(t.raw, 0)})`);
      return r('DateTime', ms ? 'DateTime2' : undefined);
    case 'timestamptz':
      if (prismaRaw) return r('DateTime');
      if (pg) return r('DateTime', `Timestamptz(${precisionOf(t.raw, 6)})`);
      return r('DateTime', ms ? 'DateTimeOffset' : my ? `DateTime(${precisionOf(t.raw, 0)})` : undefined);
    case 'interval':
      notes.push('interval has no Prisma type');
      return r('Unsupported("interval")');
    case 'uuid':
      return r('String', pg ? 'Uuid' : my ? 'Char(36)' : ms ? 'UniqueIdentifier' : undefined);
    case 'json':
      // Prisma's Json is jsonb on PostgreSQL: only a column of the textual json type needs @db.Json.
      return r('Json', pg && c.plainJson ? 'Json' : undefined);
    case 'binary':
      return r('Bytes');
    case 'enum':
      if (c.enum) return r(enumNames.get(c.enum)!);
      return r('String');
    case 'objectid':
      return r('String');
    case 'unknown': {
      const raw = c.column.type.trim();
      if (raw && /^[A-Za-z][\w ]*(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?$/.test(raw) && !lite) return { type: `Unsupported(${dq(raw)})`, list: listOk, notes };
      return r('String');
    }
  }
}
