/**
 * Shared analysis for the code generators ("Generate code from schema").
 *
 * `analyzeSchema()` turns a resolved `SchemaModel` (whatever technology it was read from) into a
 * small intermediate form that every target renders: the tables to generate with their logical
 * column types and normalised defaults, primary keys, unique constraints and indexes, the foreign
 * keys between generated tables (with both ends, so ORMs can declare back-relations), many-to-many
 * relations with their join table (synthesised when the source only names it, e.g. a Prisma
 * implicit `_CategoryToPost`), and TODO notes for everything the generated code cannot state with
 * certainty. Generated code must map the SAME database: table and column names are never changed,
 * only the identifiers used in code are.
 *
 * Pure TypeScript (model.ts, logicalType.ts, naming.ts only): runs in the extension host, the web
 * build and the CLI.
 */

import { logicalType, dialectForEngine, type LogicalType, type SqlDialect } from '../logicalType';
import type { Column, EngineId, Entity, EnumDef, Relation, SchemaModel, SourceKind } from '../model';
import { SOURCE_LABELS } from '../model';
import { pascalCase, singularize, shortName, snakeCase } from '../naming';

export interface CodegenOptions {
  /**
   * Generate only these entity ids (a saved view, the visible tables of the map). Foreign keys to
   * tables outside the subset become plain columns with a TODO comment.
   */
  entityIds?: readonly string[];
}

/** Normalised column default. */
export type GenDefault =
  /** Current timestamp (`now()`, `CURRENT_TIMESTAMP`, Prisma `now()`…). */
  | { kind: 'now' }
  /** Database generated uuid: `expression` is the SQL when the source states one (`gen_random_uuid()`). */
  | { kind: 'uuid'; expression?: string }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number; text: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'null' }
  /** Any other database expression, as written in the source. */
  | { kind: 'expression'; sql: string };

export type ReferentialAction = 'CASCADE' | 'SET NULL' | 'SET DEFAULT' | 'RESTRICT' | 'NO ACTION';

export interface GenEnum {
  def: EnumDef;
  /** Database name of the enum type (`EnumDef.name`). */
  name: string;
  values: string[];
}

export interface GenColumn {
  column: Column;
  /** Database column name (`column.name`). */
  name: string;
  type: LogicalType;
  /** Set when `type.kind` is `enum` and the enum's values are known. */
  enum?: GenEnum;
  default?: GenDefault;
  /** The value is produced by the database (identity / serial / auto-increment). */
  autoIncrement: boolean;
  /** Notes to emit next to the column. */
  todos: string[];
}

export interface GenIndex {
  name?: string;
  columns: string[];
}

export interface GenTable {
  entity: Entity;
  /** Database table name. */
  name: string;
  schema?: string;
  columns: GenColumn[];
  /** Primary key column names, in column order. */
  primaryKey: string[];
  /** Multi-column unique constraints, and single-column ones not flagged on the column. */
  uniques: GenIndex[];
  /** Non-unique indexes. */
  indexes: GenIndex[];
  /** Foreign keys declared by this table (to generated tables). */
  outgoing: GenForeignKey[];
  /** Foreign keys of other generated tables (and of this one, for self references) that point here. */
  incoming: GenForeignKey[];
  /** Many-to-many relations this table is an end of. */
  manyToMany: GenManyToMany[];
  /** This table is the pure join table of a many-to-many relation (only the two foreign keys). */
  joinOf?: GenManyToMany;
  /** Not in the source: the join table a many-to-many relation only names (Prisma implicit m2m, Rails habtm…). */
  synthetic?: boolean;
  todos: string[];
}

export interface GenForeignKey {
  relation?: Relation;
  from: GenTable;
  to: GenTable;
  fromColumns: string[];
  toColumns: string[];
  /** One-to-one: declared so AND the foreign key columns are unique (ORMs would add a unique constraint otherwise). */
  oneToOne: boolean;
  /** Some foreign key column is nullable. */
  optional: boolean;
  onDelete?: ReferentialAction;
  onUpdate?: ReferentialAction;
  /** Guessed from naming conventions: no constraint or association declares it. */
  inferred: boolean;
  /** Database constraint / association name from the source. */
  name?: string;
  /** Other foreign keys exist between the same two tables (either direction): ORMs need names to tell them apart. */
  ambiguous: boolean;
  /** Referenced columns are the target's primary key. */
  toPrimaryKey: boolean;
}

export interface GenManyToMany {
  relation: Relation;
  a: GenTable;
  b: GenTable;
  /** The join table (a generated table, possibly synthetic). */
  join: GenTable;
  /** Foreign key of the join table to `a` / `b`. */
  aKey: GenForeignKey;
  bKey: GenForeignKey;
  /** The join table holds only the two foreign keys. */
  pure: boolean;
  /** The join table's columns were guessed (synthetic join table of a non-Prisma source). */
  guessed: boolean;
}

export interface GenSchema {
  model: SchemaModel;
  dialect: SqlDialect;
  /** Engine of the generated tables (most common), when known. */
  engine?: EngineId;
  tables: GenTable[];
  /** Synthetic join tables (also listed in `tables`). */
  enums: GenEnum[];
  /** Included views (any target may skip them). */
  views: Entity[];
  /** Included document collections. */
  collections: Entity[];
  /** Technologies the generated entities were read from, as display labels. */
  sourceLabels: string[];
  sourceKinds: SourceKind[];
  /** `entityIds` was given: number of entities in the whole model. */
  subsetOf?: number;
  /** Notes about the schema as a whole. */
  todos: string[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Analysis
// ─────────────────────────────────────────────────────────────────────────────────────────────

const ACTIONS: ReadonlySet<string> = new Set(['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT', 'NO ACTION']);

/** `Cascade`, `SetNull`, `set_null`, `cascade`, `SET NULL` → `CASCADE` / `SET NULL`; `undefined` for unknown actions. */
export function referentialAction(value: string | undefined): ReferentialAction | undefined {
  if (!value) return undefined;
  const v = value
    .trim()
    .replace(/^['"`]|['"`]$/g, '')
    .replace(/^(?:models\.|sa\.)/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_\-\s]+/g, ' ')
    .toUpperCase();
  if (v === 'PROTECT') return 'RESTRICT';
  if (v === 'DO NOTHING' || v === 'NOACTION') return 'NO ACTION';
  return ACTIONS.has(v) ? (v as ReferentialAction) : undefined;
}

/** The relation is declared by a Prisma schema only (no SQL foreign key declaration merged in). */
export function prismaManaged(r: Relation | undefined): boolean {
  return !!r && r.kind === 'orm' && r.sources.includes('prisma');
}

/**
 * Referential actions the database actually has. A Prisma relation without `onDelete` / `onUpdate`
 * creates its foreign key with Prisma's defaults (Restrict, or SetNull when optional; Cascade on
 * update), so those are made explicit for the other targets. Otherwise a missing action is NO ACTION.
 */
export function relationActions(r: Relation, optional: boolean): { onDelete?: ReferentialAction; onUpdate?: ReferentialAction } {
  const onDelete = referentialAction(r.onDelete) ?? (prismaManaged(r) && !r.onDelete ? (optional ? 'SET NULL' : 'RESTRICT') : undefined);
  const onUpdate = referentialAction(r.onUpdate) ?? (prismaManaged(r) && !r.onUpdate ? 'CASCADE' : undefined);
  return { ...(onDelete ? { onDelete } : {}), ...(onUpdate ? { onUpdate } : {}) };
}

/** Builds the intermediate form generators render. Never throws on odd models. */
export function analyzeSchema(model: SchemaModel, options: CodegenOptions = {}): GenSchema {
  const subset = options.entityIds ? new Set(options.entityIds) : undefined;
  const included = model.entities.filter((e) => !subset || subset.has(e.id));
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const enumById = new Map(model.enums.map((e) => [e.id, e]));
  const genEnums = new Map<string, GenEnum>();
  const enumOf = (id: string | undefined): GenEnum | undefined => {
    const def = id ? enumById.get(id) : undefined;
    if (!def || !def.values.length) return undefined;
    let g = genEnums.get(def.id);
    if (!g) genEnums.set(def.id, (g = { def, name: def.name, values: [...def.values] }));
    return g;
  };

  const schemaTodos: string[] = [];
  const tables: GenTable[] = [];
  const tableById = new Map<string, GenTable>();
  for (const e of included) {
    if (e.kind !== 'table' || e.external) continue;
    const t = buildTable(model, e, enumOf);
    tables.push(t);
    tableById.set(e.id, t);
  }

  // Foreign keys between generated tables; dangling ones become TODOs on their columns.
  const fks: GenForeignKey[] = [];
  for (const r of model.relations) {
    if (r.cardinality === 'many-to-many' || !r.fromColumns.length) continue;
    const from = tableById.get(r.from);
    if (!from) continue;
    const to = tableById.get(r.to);
    const target = byId.get(r.to);
    const fromCols = r.fromColumns.map((c) => findColumn(from, c));
    if (fromCols.some((c) => !c)) {
      from.todos.push(`relation to ${target?.name ?? r.to} uses columns (${r.fromColumns.join(', ')}) that are not all known: not generated`);
      continue;
    }
    if (!to) {
      const why = !target
        ? 'which is not in the schema'
        : target.external
          ? 'which is not defined in the workspace'
          : target.kind !== 'table'
            ? `which is a ${target.kind}`
            : 'which is outside the generated subset';
      const what = `${qualified(target) ?? r.to}${r.toColumns.length ? `(${r.toColumns.join(', ')})` : ''}`;
      for (const c of fromCols) c!.todos.push(`references ${what}, ${why}: kept as a plain column`);
      continue;
    }
    const toColumns = r.toColumns.length ? r.toColumns : to.primaryKey;
    const toCols = toColumns.map((c) => findColumn(to, c));
    if (!toColumns.length || toCols.some((c) => !c) || toCols.length !== fromCols.length) {
      for (const c of fromCols) c!.todos.push(`references ${to.name}(${toColumns.join(', ') || '?'}), whose key is not known: kept as a plain column`);
      continue;
    }
    const fromNames = fromCols.map((c) => c!.name);
    const toNames = toCols.map((c) => c!.name);
    const declaredOneToOne = r.cardinality === 'one-to-one';
    const unique = isUniqueSet(from, fromNames);
    const optional = fromCols.some((c) => c!.column.nullable);
    const fk: GenForeignKey = {
      relation: r,
      from,
      to,
      fromColumns: fromNames,
      toColumns: toNames,
      oneToOne: declaredOneToOne && unique,
      optional,
      ...relationActions(r, optional),
      inferred: r.kind === 'inferred',
      ambiguous: false,
      toPrimaryKey: sameSet(toNames, to.primaryKey),
    };
    if (r.name) fk.name = r.name;
    if (declaredOneToOne && !unique) {
      from.todos.push(`the one-to-one relation to ${to.name} is generated as many-to-one: (${fromNames.join(', ')}) has no unique constraint`);
    }
    if (r.onDelete && !fk.onDelete) from.todos.push(`unknown ON DELETE action "${r.onDelete}" of (${fromNames.join(', ')}) not generated`);
    if (fk.inferred) {
      for (const c of fromCols) c!.todos.push(`relation to ${to.name} is inferred from the column name (no foreign key declared): verify`);
    }
    if (!fk.toPrimaryKey && !isUniqueSet(to, toNames)) {
      from.todos.push(`(${fromNames.join(', ')}) references ${to.name}(${toNames.join(', ')}), which is not a declared key`);
    }
    if (fks.some((o) => o.from === from && sameList(o.fromColumns, fk.fromColumns) && o.to === to)) continue;
    fks.push(fk);
  }

  // Many-to-many relations (resolved with or without an explicit join table).
  const m2ms: GenManyToMany[] = [];
  for (const r of model.relations) {
    if (r.cardinality !== 'many-to-many') continue;
    const a = tableById.get(r.from);
    const b = tableById.get(r.to);
    if (!a || !b) {
      const inside = a ?? b;
      const other = byId.get(a ? r.to : r.from);
      if (inside) inside.todos.push(`many-to-many relation with ${other?.name ?? (a ? r.to : r.from)}${r.throughName ? ` (through ${r.throughName})` : ''} is outside the generated subset`);
      continue;
    }
    if (r.through) {
      const join = tableById.get(r.through);
      if (!join) {
        a.todos.push(`many-to-many relation with ${b.name} through ${r.throughName ?? r.through}, which is not generated`);
        continue;
      }
      const m = explicitJoin(r, a, b, join, fks);
      if (m) m2ms.push(m);
      continue;
    }
    const m = syntheticJoin(r, a, b, fks);
    tables.push(m.join);
    tableById.set(m.join.entity.id, m.join);
    m2ms.push(m);
  }

  for (const fk of fks) {
    fk.from.outgoing.push(fk);
    fk.to.incoming.push(fk);
  }
  for (const fk of fks) {
    fk.ambiguous = fks.some((o) => o !== fk && ((o.from === fk.from && o.to === fk.to) || (o.from === fk.to && o.to === fk.from)));
  }
  for (const m of m2ms) {
    m.a.manyToMany.push(m);
    if (m.b !== m.a) m.b.manyToMany.push(m);
    if (m.pure) m.join.joinOf = m;
  }

  const views = included.filter((e) => e.kind === 'view');
  const collections = included.filter((e) => e.kind === 'collection');
  if (!subset) for (const def of model.enums) enumOf(def.id);

  const engineCounts = new Map<EngineId, number>();
  for (const t of tables) if (t.entity.engine) engineCounts.set(t.entity.engine, (engineCounts.get(t.entity.engine) ?? 0) + 1);
  let engine: EngineId | undefined;
  for (const [id, n] of engineCounts) if (!engine || n > (engineCounts.get(engine) ?? 0)) engine = id;
  engine ??= model.engines.find((e) => dialectForEngine(e.id))?.id;
  const dialect = dialectForEngine(engine) ?? 'postgresql';
  if (!dialectForEngine(engine)) schemaTodos.push('the database engine is not known: PostgreSQL types are assumed');

  const kinds: SourceKind[] = [];
  for (const e of included) for (const k of e.sources) if (!kinds.includes(k)) kinds.push(k);

  return {
    model,
    dialect,
    ...(engine ? { engine } : {}),
    tables,
    enums: [...genEnums.values()].sort((x, y) => x.name.localeCompare(y.name)),
    views,
    collections,
    sourceLabels: kinds.map((k) => SOURCE_LABELS[k] ?? k),
    sourceKinds: kinds,
    ...(subset ? { subsetOf: model.entities.length } : {}),
    todos: schemaTodos,
  };
}

function qualified(e: Entity | undefined): string | undefined {
  return e ? (e.schema ? `${e.schema}.${e.name}` : e.name) : undefined;
}

function buildTable(model: SchemaModel, e: Entity, enumOf: (id: string | undefined) => GenEnum | undefined): GenTable {
  const todos: string[] = [];
  const columns: GenColumn[] = e.columns.map((c) => {
    const type = logicalType(c, { model, sources: e.sources, engine: e.engine });
    const col: GenColumn = { column: c, name: c.name, type, autoIncrement: type.autoIncrement, todos: [] };
    if (type.kind === 'enum') {
      const en = enumOf(type.enumId);
      if (en) col.enum = en;
      else col.todos.push(`enum ${type.enumId ?? (c.type || '')} has no known values: generated as text`.replace(/\s+:/, ':'));
    } else if (type.kind === 'unknown') {
      col.todos.push(c.type.trim() ? `unknown type "${c.type.trim()}": mapped to text` : 'type not declared in the source: mapped to text');
    }
    if (c.provenance?.derivation === 'implied') col.todos.push('column implied by an ORM association, not declared in the source');
    const def = normalizeDefault(c, col);
    if (def) col.default = def;
    if (def?.kind === 'expression' && /^\s*nextval\s*\(/i.test(def.sql)) {
      col.autoIncrement = true;
      delete col.default;
    }
    return col;
  });
  const primaryKey = columns.filter((c) => c.column.primaryKey).map((c) => c.name);
  const t: GenTable = {
    entity: e,
    name: e.name,
    ...(e.schema ? { schema: e.schema } : {}),
    columns,
    primaryKey,
    uniques: [],
    indexes: [],
    outgoing: [],
    incoming: [],
    manyToMany: [],
    todos,
  };
  if (e.provenance?.derivation === 'guessed') {
    todos.push(`table name "${e.name}" is derived from the model name by the ORM's naming convention: verify`);
  }
  if (!primaryKey.length) todos.push('the table has no primary key');

  const seen = new Set<string>([key(primaryKey)]);
  for (const c of columns) if (c.column.unique) seen.add(`u:${key([c.name])}`);
  for (const ix of e.indexes) {
    const cols = ix.columns.map((n) => findColumn(t, n)?.name);
    if (!cols.length || cols.some((n) => !n)) {
      todos.push(`index ${ix.name ? `${ix.name} ` : ''}on (${ix.columns.join(', ')}) refers to unknown columns: not generated`);
      continue;
    }
    const names = cols as string[];
    const k = `${ix.unique ? 'u' : 'i'}:${key(names)}`;
    if (seen.has(k) || (ix.unique && seen.has(key(names)))) continue;
    seen.add(k);
    (ix.unique ? t.uniques : t.indexes).push({ ...(ix.name ? { name: ix.name } : {}), columns: names });
  }
  return t;
}

function key(cols: readonly string[]): string {
  return cols.map((c) => c.toLowerCase()).join('\u0000');
}

/** Case-sensitive match first, then case-insensitive. */
export function findColumn(t: GenTable, name: string): GenColumn | undefined {
  return t.columns.find((c) => c.name === name) ?? t.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.length > 0 && a.every((x) => b.includes(x));
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/** The columns are the primary key, a unique column or a unique constraint of `t`. */
export function isUniqueSet(t: GenTable, cols: readonly string[]): boolean {
  if (sameSet(cols, t.primaryKey)) return true;
  if (cols.length === 1 && findColumn(t, cols[0])?.column.unique) return true;
  return t.uniques.some((u) => sameSet(u.columns, cols));
}

function explicitJoin(r: Relation, a: GenTable, b: GenTable, join: GenTable, fks: GenForeignKey[]): GenManyToMany | undefined {
  const keys = fks.filter((f) => f.from === join);
  const aKey = keys.find((f) => f.to === a);
  const bKey = keys.find((f) => f.to === b && f !== aKey);
  if (!aKey || !bKey) return undefined;
  const fkCols = new Set([...aKey.fromColumns, ...bKey.fromColumns]);
  const pure = keys.length === 2 && join.columns.every((c) => fkCols.has(c.name));
  return { relation: r, a, b, join, aKey, bKey, pure, guessed: false };
}

/**
 * Join table of a many-to-many relation whose table is not in the model. Prisma implicit relations
 * use `_<Name>(A, B)` where A references the model whose name sorts first; other ORMs' tables
 * (Rails habtm, Django auto m2m, TypeORM @JoinTable) are guessed as `<a>_id` / `<b>_id`.
 */
function syntheticJoin(r: Relation, a: GenTable, b: GenTable, fks: GenForeignKey[]): GenManyToMany {
  const prismaName = (t: GenTable) => (t.entity.sources.includes('prisma') ? shortName(t.entity.modelNames[0] ?? '') : '');
  const throughName = r.throughName ?? '';
  const prisma = r.sources.includes('prisma') && /^_/.test(throughName) && !!prismaName(a) && !!prismaName(b);
  let first = a;
  let second = b;
  if (prisma && prismaName(b) < prismaName(a)) [first, second] = [b, a];
  const name = throughName || `${a.name}_${b.name}`;
  const firstKey = r.from === first.entity.id ? r.fromColumns : r.toColumns;
  const secondKey = r.from === first.entity.id ? r.toColumns : r.fromColumns;
  const keyOf = (t: GenTable, cols: readonly string[]) => (cols.length && cols.every((c) => findColumn(t, c)) ? cols.map((c) => findColumn(t, c)!.name) : t.primaryKey);
  const firstCols = keyOf(first, firstKey);
  const secondCols = keyOf(second, secondKey);
  const base = (t: GenTable) => snakeCase(shortName(t.entity.modelNames[0] ?? '') || singularize(t.name)) || 'item';
  const colNames = (t: GenTable, cols: string[], prefix: string, letter: string): string[] => {
    if (prisma) return cols.length === 1 ? [letter] : cols.map((c) => `${letter}_${c}`);
    const stem = first === second ? `${prefix}_${base(t)}` : base(t);
    return cols.map((c) => `${stem}_${c}`);
  };
  const firstNames = colNames(first, firstCols, 'from', 'A');
  const secondNames = colNames(second, secondCols, 'to', 'B');

  const entity: Entity = {
    id: `${name.toLowerCase()}#join`,
    name,
    kind: 'table',
    modelNames: [],
    columns: [],
    indexes: [],
    sources: [...r.sources],
    files: [],
    ...(a.entity.engine ? { engine: a.entity.engine } : {}),
    joinTable: true,
  };
  const keyColumns = (t: GenTable, refs: string[], names: string[]): GenColumn[] =>
    refs.map((ref, i) => {
      const target = findColumn(t, ref)!;
      const column: Column = { name: names[i], type: target.column.type, nullable: false, primaryKey: true, unique: false };
      return { column, name: names[i], type: { ...target.type, autoIncrement: false }, autoIncrement: false, todos: [] };
    });
  const columns = [...keyColumns(first, firstCols, firstNames), ...keyColumns(second, secondCols, secondNames)];
  entity.columns = columns.map((c) => c.column);
  const join: GenTable = {
    entity,
    name,
    ...(a.schema ? { schema: a.schema } : {}),
    columns,
    primaryKey: columns.map((c) => c.name),
    uniques: [],
    indexes: prisma ? [{ name: `${name}_B_index`, columns: secondNames }] : [],
    outgoing: [],
    incoming: [],
    manyToMany: [],
    synthetic: true,
    todos: [],
  };
  if (!prisma) {
    join.todos.push(
      `join table of the many-to-many relation between ${a.name} and ${b.name}, not declared in the source: ${throughName ? 'its columns are' : 'its name and columns are'} guessed`,
    );
  }
  const mk = (to: GenTable, fromColumns: string[], toColumns: string[]): GenForeignKey => ({
    from: join,
    to,
    fromColumns,
    toColumns,
    oneToOne: false,
    optional: false,
    onDelete: 'CASCADE',
    // Prisma's implicit join tables cascade both ways.
    ...(prisma ? { onUpdate: 'CASCADE' as const } : {}),
    inferred: false,
    ambiguous: false,
    toPrimaryKey: sameSet(toColumns, to.primaryKey),
  });
  const firstFk = mk(first, firstNames, firstCols);
  const secondFk = mk(second, secondNames, secondCols);
  fks.push(firstFk, secondFk);
  return {
    relation: r,
    a: first,
    b: second,
    join,
    aKey: firstFk,
    bKey: secondFk,
    pure: true,
    guessed: !prisma,
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────────────────────────────────────

const NOW = /^(?:now\s*\(\s*\)|current_timestamp(?:\s*\(\s*\d*\s*\))?|localtimestamp(?:\s*\(\s*\d*\s*\))?|getdate\s*\(\s*\)|sysdatetime\s*\(\s*\)|sysdate|statement_timestamp\s*\(\s*\)|transaction_timestamp\s*\(\s*\)|clock_timestamp\s*\(\s*\)|datetime\s*\(\s*'now'\s*\)|timezone\s*\(\s*'utc'\s*,\s*now\s*\(\s*\)\s*\)|(?:func|sa\.func|db\.func)\.now\s*\(\s*\)|sql`now\(\)`|timezone\.now|datetime\.(?:datetime\.)?(?:now|utcnow))$/i;
const UUID_EXPR = /^(?:gen_random_uuid|uuid_generate_v[14]|uuid_generate_v1mc|newid|newsequentialid|uuid|uuidv[47])\s*\(\s*\)$/i;

/** Normalises `column.default` (SQL, ORM or language literal) for `col`. */
export function normalizeDefault(c: Column, col: Pick<GenColumn, 'type' | 'enum'>): GenDefault | undefined {
  const raw = c.default?.trim();
  if (raw === undefined || raw === '') {
    if (c.generated && col.type.kind === 'uuid' && !c.default) return { kind: 'uuid' };
    return undefined;
  }
  // Strip PostgreSQL casts (`'pending'::order_status`) and wrapping parentheses (`(now())`, `(0)`).
  let s = raw;
  for (let i = 0; i < 3; i++) {
    const before = s;
    s = s.replace(/::\s*[\w ."]+(?:\[\])?(?:\(\d+(?:,\s*\d+)?\))?$/i, '').trim();
    if (/^\((.*)\)$/s.test(s) && balanced(s.slice(1, -1))) s = s.slice(1, -1).trim();
    const text = /^(?:sa\.)?text\s*\(\s*(['"])(.*)\1\s*\)$/s.exec(s);
    if (text) s = text[2].trim();
    const sqlTag = /^sql`(.*)`$/s.exec(s);
    if (sqlTag) s = sqlTag[1].trim();
    // TypeORM raw SQL defaults: `default: () => 'CURRENT_TIMESTAMP'`.
    const arrow = /^\(\s*\)\s*=>\s*(['"`])(.*)\1$/s.exec(s);
    if (arrow) s = arrow[2].trim();
    if (s === before) break;
  }
  if (NOW.test(s)) return { kind: 'now' };
  if (UUID_EXPR.test(s)) return { kind: 'uuid', expression: s };
  if (/^(?:null|none|nil)$/i.test(s)) return { kind: 'null' };
  if (/^(?:true|false)$/i.test(s)) return { kind: 'boolean', value: /^true$/i.test(s) };
  if (col.type.kind === 'boolean' && /^(?:'[tf01]'|[01]|b'[01]')$/i.test(s)) return { kind: 'boolean', value: /[t1]/i.test(s) };
  const quoted = /^(['"])((?:\\.|(?!\1).|\1\1)*)\1$/s.exec(s);
  if (quoted) {
    const q = quoted[1];
    const value = quoted[2].split(q + q).join(q).replace(/\\(['"\\])/g, '$1');
    if (isNumeric(col.type) && /^-?\d+(?:\.\d+)?$/.test(value)) return { kind: 'number', value: Number(value), text: value };
    if (col.type.kind === 'boolean' && /^(?:true|false|t|f)$/i.test(value)) return { kind: 'boolean', value: /^t/i.test(value) };
    return { kind: 'string', value };
  }
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) {
    if (col.type.kind === 'boolean' && /^[01]$/.test(s)) return { kind: 'boolean', value: s === '1' };
    return { kind: 'number', value: Number(s), text: s };
  }
  // Bare enum values (Prisma `@default(USER)`, Ruby `:draft`, Python `Status.DRAFT`).
  if (col.enum) {
    const bare = s.replace(/^:/, '').replace(/^[A-Za-z_]\w*\./, '');
    const hit = col.enum.values.find((v) => v === bare) ?? col.enum.values.find((v) => v.toLowerCase() === bare.toLowerCase());
    if (hit !== undefined) return { kind: 'string', value: hit };
  }
  return { kind: 'expression', sql: s };
}

function balanced(s: string): boolean {
  let depth = 0;
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function isNumeric(t: LogicalType): boolean {
  return ['smallint', 'integer', 'bigint', 'float', 'double', 'decimal'].includes(t.kind);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Identifiers
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Hands out unique identifiers inside one namespace (a module, a class body). Names are compared
 * case-sensitively unless `caseInsensitive` (Prisma models / enums share one namespace with
 * case-insensitive table names on some engines).
 */
export class Scope {
  private readonly used = new Set<string>();

  constructor(
    private readonly reserved: ReadonlySet<string> = new Set(),
    /** Turns a reserved word into a usable identifier (`class` → `class_`). */
    private readonly escape: (name: string) => string = (n) => `${n}_`,
    private readonly caseInsensitive = false,
  ) {}

  private norm(name: string): string {
    return this.caseInsensitive ? name.toLowerCase() : name;
  }

  has(name: string): boolean {
    return this.used.has(this.norm(name));
  }

  /** Marks `name` as taken (imports, generated helpers). */
  claim(name: string): void {
    this.used.add(this.norm(name));
  }

  /** `base` when free, else the first free alternative, else `base2`, `base3`… */
  take(base: string, alternatives: readonly string[] = []): string {
    const ok = (n: string) => !!n && !this.reserved.has(n) && !this.has(n);
    let pick = [base, ...alternatives].find(ok);
    if (!pick) {
      const stem = this.reserved.has(base) ? this.escape(base) : base;
      pick = ok(stem) ? stem : undefined;
      for (let i = 2; !pick; i++) if (ok(`${stem}${i}`)) pick = `${stem}${i}`;
    }
    this.claim(pick);
    return pick;
  }
}

/** Makes `name` a valid identifier: invalid characters become `_`, a leading digit gets `prefix`. */
export function identifier(name: string, prefix = '_'): string {
  let s = name.replace(/[^A-Za-z0-9_]/g, '_');
  if (!s || /^_*$/.test(s)) s = `${prefix}${s}` || prefix;
  if (/^\d/.test(s)) s = `${prefix}${s}`;
  return s;
}

/**
 * Class / model name for a table: the ORM model name the source already uses (`User` for table
 * `users`), else the PascalCase singular of the table name (`order_items` → `OrderItem`).
 */
export function modelBaseName(t: GenTable): string {
  const model = t.entity.modelNames.map((m) => shortName(m)).find((m) => /^[A-Za-z_]\w*$/.test(m));
  if (model && /^[A-Z]/.test(model)) return model;
  const from = model ?? t.name;
  const name = pascalCase(singularize(from)) || pascalCase(from);
  return identifier(name || 'Table', 'T');
}

/** Field name stem of a foreign key on its holder: `customer_id` → `customer`, `authorId` → `author`, else the target model. */
export function relationStem(fk: GenForeignKey, targetModel: string): string {
  if (fk.fromColumns.length === 1) {
    const c = fk.fromColumns[0];
    const stripped = c.replace(/(?:_id|Id|_ID|ID|_fk|_key|_uuid|Uuid)$/, '');
    if (stripped && stripped !== c && /[A-Za-z]/.test(stripped)) return stripped;
  }
  return targetModel;
}

/** First line of the header comment. */
export function headerLines(s: GenSchema, targetLabel: string): string[] {
  const sources = s.sourceLabels.length ? s.sourceLabels.join(', ') : 'the workspace schema';
  const lines = [
    `Generated by DBNext from ${sources}: ${s.tables.filter((t) => !t.synthetic).length} tables as ${targetLabel}.`,
    'Review before use. Table and column names are mapped to the existing database, which is not changed.',
  ];
  if (s.subsetOf !== undefined) lines.push(`Subset: ${s.tables.filter((t) => !t.synthetic).length + s.views.length + s.collections.length} of ${s.subsetOf} entities (saved view / visible tables).`);
  return lines;
}

/** TODO lines about entities a relational target does not generate. */
export function skippedTodos(s: GenSchema, what: string): string[] {
  const out: string[] = [];
  for (const v of s.views) out.push(`view ${qualified(v)} is not generated (${what} maps tables; declare views by hand)`);
  for (const c of s.collections) out.push(`document collection ${qualified(c)} is not generated (not a relational table)`);
  return out;
}

/** Escapes a string for a double-quoted literal in JS / TS / Python / Prisma. */
export function dq(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}"`;
}

/** Escapes a string for a single-quoted JS / TS literal. */
export function sq(value: string): string {
  return `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
}

/** Comment text made safe for a single-line comment. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\*\//g, '* /').trim();
}

/** Pads lines of a table-like block to aligned columns (Prisma style). Single-cell rows (comments) are not aligned. */
export function align(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const r of rows) if (r.length > 1) r.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join(' ').trimEnd());
}
