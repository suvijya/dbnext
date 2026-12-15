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

import { dialectForEngine, logicalType, type LogicalType, type SqlDialect } from '../logicalType';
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
  /**
   * Generated uuid. With `expression`: a database function (`gen_random_uuid()`). Without: generated
   * by the application (Prisma `uuid()`, `uuid.uuid4`, `crypto.randomUUID()`); `guessed` when the
   * source only says the value is generated (a Prisma `String` id: `uuid()` or `cuid()`).
   */
  | { kind: 'uuid'; expression?: string; guessed?: boolean }
  /** A string literal (the value, unquoted). */
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: number; text: string }
  | { kind: 'boolean'; value: boolean }
  /** A JSON document of a `json` column (`{}`, `[]`), as compact JSON text. */
  | { kind: 'json'; text: string }
  /** An empty list of an array column (`'{}'`, Rails `default: []`, Prisma `@default([])`). */
  | { kind: 'emptyArray' }
  | { kind: 'null' }
  /** A SQL expression: written in SQL DDL, or explicitly as SQL in an ORM (`dbgenerated("…")`, `sa.text("…")`). */
  | { kind: 'expression'; sql: string }
  /** Not translatable (an application function, unrecognised code): a TODO is added to the column. */
  | { kind: 'unsupported'; text: string; reason: string };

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
  /**
   * `json` columns: the source declares the textual `json` type (`json`, `sa.JSON`, Rails `t.json`)
   * rather than `jsonb` / an unspecified JSON type (Prisma `Json` is `jsonb` on PostgreSQL).
   */
  plainJson: boolean;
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
  const syntax = defaultSyntax(e);
  const columns: GenColumn[] = e.columns.map((c) => {
    const type = logicalType(c, { model, sources: e.sources, engine: e.engine });
    const col: GenColumn = { column: c, name: c.name, type, plainJson: isPlainJson(type, e.sources), autoIncrement: type.autoIncrement, todos: [] };
    if (type.kind === 'enum') {
      const en = enumOf(type.enumId);
      if (en) col.enum = en;
      else col.todos.push(`enum ${type.enumId ?? (c.type || '')} has no known values: generated as text`.replace(/\s+:/, ':'));
    } else if (type.kind === 'unknown') {
      col.todos.push(c.type.trim() ? `unknown type "${c.type.trim()}": mapped to text` : 'type not declared in the source: mapped to text');
    }
    if (c.provenance?.derivation === 'implied') col.todos.push('column implied by an ORM association, not declared in the source');
    const def = normalizeDefault(c, col, syntax);
    if (def) col.default = def;
    if (def?.kind === 'expression' && /^\s*nextval\s*\(/i.test(def.sql)) {
      col.autoIncrement = true;
      delete col.default;
    }
    if (def?.kind === 'unsupported') col.todos.push(`default ${oneLine(def.text)} not generated (${def.reason})`);
    if (def?.kind === 'uuid' && def.guessed) {
      col.todos.push('Prisma generates this value in the application with uuid() or cuid() (the scan does not record which): generated as a uuid, verify');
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
      return { column, name: names[i], type: { ...target.type, autoIncrement: false }, plainJson: target.plainJson, autoIncrement: false, todos: [] };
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
/** Uuids generated in application code (lower case, spaces and a trailing `()` removed). */
const APP_UUID = new Set(
  `uuid4 uuid.uuid4 uuid.uuid1 uuid_v4 uuidv4 uuid.v4 uuid.randomuuid randomuuid crypto.randomuuid datatypes.uuidv4 datatypes.uuidv1
   sequelize.uuidv4 sequelize.uuidv1 guid.newguid uuid.new_v4 uuid.new uuid.newv4 uuid.newstring`.split(/\s+/),
);
/** Other values an ORM generates in the application: no database default and no portable equivalent. */
const APP_GENERATED = new Set(['cuid', 'cuid2', 'nanoid', 'ulid', 'objectid', 'auto', 'createid']);
/** SQL keywords that are expressions, not strings, even where an ORM stores defaults without quotes. */
const SQL_KEYWORDS = /^(?:current_date|current_time|localtime|current_user|session_user|current_schema|current_role)$/i;
/** Kinds whose ORM defaults may be stored without their quotes (`default: "draft"` → `draft`). */
const LITERAL_KINDS = new Set(['string', 'text', 'char', 'enum', 'unknown']);

/**
 * How a column default is written in the source. The rule mirrors `parseDefault` in sqlgen.ts: in SQL
 * (DDL, a live catalog) text that is not a literal is an expression of the database; ORMs store most
 * string defaults WITHOUT their quotes (Prisma `@default("draft")`, Rails `default: "draft"`,
 * Sequelize `defaultValue: 'draft'` are all `draft`), so there a bare word is a string, and only
 * explicitly wrapped SQL (`dbgenerated("…")`, `sa.text("…")`, `sql\`…\``, `() => '…'`) is SQL.
 */
export interface DefaultSyntax {
  /** Read from SQL: unrecognised text is a SQL expression. */
  sql: boolean;
  /**
   * Read from a Prisma schema: the parser keeps `@default("…")` values without quotes and marks
   * `dbgenerated(…)`, `now()`, `uuid()`, `cuid()`… as `generated`.
   */
  prisma: boolean;
  /** Read from a Prisma schema only (no SQL migration merged in): a String default is always a string. */
  prismaOnly?: boolean;
}

/** `DefaultSyntax` of the columns of `e` (sqlgen's `isNative` without the engine check: codegen keeps the engine). */
export function defaultSyntax(e: Pick<Entity, 'sources'>): DefaultSyntax {
  const prisma = (s: SourceKind) => s === 'prisma' || s === 'zenstack';
  return { sql: e.sources.length > 0 && e.sources.every((s) => s === 'sql'), prisma: e.sources.some(prisma), prismaOnly: e.sources.length > 0 && e.sources.every(prisma) };
}

/**
 * `json` columns of the textual `json` type rather than `jsonb`. Prisma's (and ZenStack's) `Json`
 * scalar is `jsonb` on PostgreSQL; elsewhere a type spelled `json` (`sa.JSON`, `t.json`, `DataTypes.JSON`)
 * is the `json` type.
 */
export function isPlainJson(t: LogicalType, sources: readonly SourceKind[]): boolean {
  if (t.kind !== 'json') return false;
  const raw = t.raw.trim();
  if (raw === 'Json' && (sources.includes('prisma') || sources.includes('zenstack'))) return false;
  return /^json$/i.test(raw);
}

/** SQL written inside an ORM wrapper (copied from sqlgen.ts `unwrapSql`, plus Laravel `DB::raw` and Ruby `-> { "…" }`). */
function unwrapSql(s: string): string | undefined {
  const m =
    /^(?:dbgenerated|(?:sa\.|sqlalchemy\.)?text|(?:sequelize\.)?literal|knex\.raw|db\.raw|DB::raw|raw)\s*\(\s*(["'`])([\s\S]*)\1\s*\)$/i.exec(s) ??
    /^\(\s*\)\s*=>\s*(["'`])([\s\S]*)\1$/.exec(s) ??
    /^->\s*\{\s*(["'])([\s\S]*)\1\s*\}$/.exec(s) ??
    /^sql\s*(`)([\s\S]*)`$/.exec(s);
  return m && !m[2].includes('${') ? m[2] : undefined;
}

/**
 * Normalises `column.default` (SQL, ORM or language literal) for `col`. `syntax` says whether
 * unrecognised text is SQL (DDL) or an ORM literal; the default (SQL) suits models read from DDL.
 */
export function normalizeDefault(c: Column, col: Pick<GenColumn, 'type' | 'enum'>, syntax: DefaultSyntax = { sql: true, prisma: false }): GenDefault | undefined {
  const t = col.type;
  const raw = c.default;
  if (raw === undefined) {
    if (!c.generated || t.array || t.autoIncrement) return undefined;
    if (t.kind === 'uuid') return { kind: 'uuid' };
    // Prisma `@default(uuid())` / `@default(cuid())` on a String: the parser records `generated` only.
    if (syntax.prisma && (t.kind === 'string' || t.kind === 'text' || t.kind === 'char')) return { kind: 'uuid', guessed: true };
    return undefined;
  }
  const stringLike = (t.kind === 'string' || t.kind === 'text' || t.kind === 'char') && !t.array;
  // Prisma literals: the parser removed the quotes of `@default("…")`, and a String field only takes strings.
  if (syntax.prismaOnly && !c.generated && stringLike) return { kind: 'string', value: raw };
  let s = raw.trim();
  if (!s) return !syntax.sql && LITERAL_KINDS.has(t.kind) && !t.array ? { kind: 'string', value: '' } : undefined;
  // `dbgenerated()` / `now()` of a Prisma schema are SQL.
  let sql = syntax.sql || (syntax.prisma && !!c.generated);
  // Strip PostgreSQL casts (`'pending'::order_status`), wrapping parentheses (`(now())`, `(0)`) and SQL wrappers.
  for (let i = 0; i < 4; i++) {
    const before = s;
    s = s.replace(/::\s*[\w ."]+(?:\[\])?(?:\(\d+(?:,\s*\d+)?\))?$/i, '').trim();
    if (/^\((.*)\)$/s.test(s) && balanced(s.slice(1, -1))) s = s.slice(1, -1).trim();
    const wrapped = unwrapSql(s);
    if (wrapped !== undefined) {
      s = wrapped.trim();
      sql = true;
    }
    if (s === before) break;
  }
  return refineDefault(classify(s, raw.trim(), col, sql, syntax), t);
}

function classify(s: string, raw: string, col: Pick<GenColumn, 'type' | 'enum'>, sql: boolean, syntax: DefaultSyntax): GenDefault {
  const t = col.type;
  // Factories: `() => crypto.randomUUID()`, `() => uuidv4()`, Python `lambda: str(uuid.uuid4())`.
  const factory = !sql ? /^(?:\(\s*\)\s*=>|lambda\s*:)\s*([\s\S]+)$/.exec(s) : null;
  const code = factory ? factory[1].trim().replace(/^str\s*\(([\s\S]*)\)$/, '$1').trim() : s;
  const key = code.toLowerCase().replace(/\s+/g, '');
  const call = key.replace(/\(\d*\)$/, '');
  if (NOW.test(code)) return { kind: 'now' };
  // `uuid()` is a database function in SQL (MySQL) but Prisma's application-side generator.
  if (UUID_EXPR.test(code)) return factory || (syntax.prisma && !sql && /^uuid\s*\(/i.test(code)) ? { kind: 'uuid' } : { kind: 'uuid', expression: code };
  if (APP_UUID.has(call)) return { kind: 'uuid' };
  if (APP_GENERATED.has(call) && call !== key) return { kind: 'unsupported', text: raw, reason: 'generated by the application' };
  if (factory) return { kind: 'unsupported', text: raw, reason: 'computed by application code' };
  if (/^(?:null|none|nil|undefined)$/i.test(s)) return { kind: 'null' };
  if (/^(?:true|false)$/i.test(s)) return { kind: 'boolean', value: /^true$/i.test(s) };
  // SQLAlchemy `server_default=sa.true()` / `sa.false()`.
  const saBool = /^(?:(?:sa|sqlalchemy|sql|expression)\.)+(true|false)\s*\(\s*\)$/i.exec(s);
  if (saBool) return { kind: 'boolean', value: saBool[1].toLowerCase() === 'true' };
  if (t.kind === 'boolean' && /^(?:'[tf01]'|[01]|b'[01]')$/i.test(s)) return { kind: 'boolean', value: /[t1]/i.test(s) };
  const quoted = /^(['"])((?:\\.|(?!\1).|\1\1)*)\1$/s.exec(s) ?? (!sql ? /^(`)([^`$\\]*)`$/.exec(s) : null);
  if (quoted) {
    const q = quoted[1];
    let value = quoted[2].split(q + q).join(q);
    // Backslash escapes are code (`"it\"s"`); in SQL a backslash is a plain character.
    if (!sql || q === '"') value = value.replace(/\\(['"\\])/g, '$1');
    if (isNumeric(t) && /^-?\d+(?:\.\d+)?$/.test(value)) return { kind: 'number', value: Number(value), text: value };
    if (t.kind === 'boolean' && /^(?:true|false|t|f)$/i.test(value)) return { kind: 'boolean', value: /^t/i.test(value) };
    return { kind: 'string', value };
  }
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(s)) {
    if (t.kind === 'boolean' && /^[01]$/.test(s)) return { kind: 'boolean', value: s === '1' };
    return { kind: 'number', value: Number(s), text: s };
  }
  // Bare enum values (Prisma `@default(USER)`, Ruby `:draft`, Python `Status.DRAFT`).
  if (col.enum) {
    const bare = s.replace(/^:/, '').replace(/^[A-Za-z_]\w*\./, '');
    const hit = col.enum.values.find((v) => v === bare) ?? col.enum.values.find((v) => v.toLowerCase() === bare.toLowerCase());
    if (hit !== undefined) return { kind: 'string', value: hit };
  }
  if (sql || SQL_KEYWORDS.test(s) || /^nextval\s*\(/i.test(s)) return { kind: 'expression', sql: s };
  // ORM literals stored without quotes.
  if (t.kind === 'json' && !t.array) {
    if (/^(?:dict|object|map|hash|\{\})$/.test(call) || s === '{}') return { kind: 'json', text: '{}' };
    if (/^(?:list|array|\[\])$/.test(call) || s === '[]') return { kind: 'json', text: '[]' };
    const json = jsonText(s);
    if (json !== undefined) return { kind: 'json', text: json };
  }
  if (t.array && (/^(?:list|array|\[\]|\{\})$/.test(call) || s === '[]' || s === '{}')) return { kind: 'emptyArray' };
  if (LITERAL_KINDS.has(t.kind) && !t.array) {
    // A bare word is a string the ORM stored without quotes, unless it looks like code
    // (`Status.DRAFT`, `uuid.uuid4`, a call, a Ruby symbol).
    // Prisma keeps any string literal unquoted (`it's "quoted"`).
    if ((syntax.prisma && !/\w\(/.test(s)) || (/^[\w .@/:+-]+$/.test(s) && !/\w\(/.test(s) && !/^:/.test(s) && !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(s))) {
      return { kind: 'string', value: s };
    }
  }
  return { kind: 'unsupported', text: raw, reason: 'not a recognised literal' };
}

/** Adapts a default to the column type: JSON documents, empty arrays, numbers / booleans of text columns. */
function refineDefault(d: GenDefault, t: LogicalType): GenDefault {
  const stringLike = (t.kind === 'string' || t.kind === 'text' || t.kind === 'char') && !t.array;
  if (t.array) {
    if (d.kind === 'string' && (d.value === '{}' || d.value === '[]')) return { kind: 'emptyArray' };
    if (d.kind === 'expression' && /^array\s*\[\s*\]$/i.test(d.sql)) return { kind: 'emptyArray' };
    if (d.kind === 'json' && d.text === '[]') return { kind: 'emptyArray' };
    return d;
  }
  if (t.kind === 'json' && d.kind === 'string') {
    const json = jsonText(d.value);
    if (json !== undefined) return { kind: 'json', text: json };
  }
  if (stringLike && d.kind === 'number') return { kind: 'string', value: d.text };
  if (stringLike && d.kind === 'boolean') return { kind: 'string', value: String(d.value) };
  return d;
}

/** Compact JSON text of a JSON document (`{ "a": 1 }` → `{"a":1}`), `undefined` when `s` is not one. */
function jsonText(s: string): string | undefined {
  if (!/^\s*[[{]/.test(s)) return undefined;
  try {
    return JSON.stringify(JSON.parse(s));
  } catch {
    return undefined;
  }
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
  const declared = declaredModelName(t);
  if (declared) return declared;
  const model = t.entity.modelNames.map((m) => shortName(m)).find((m) => /^[A-Za-z_]\w*$/.test(m));
  const from = model ?? t.name;
  const name = pascalCase(singularize(from)) || pascalCase(from);
  return identifier(name || 'Table', 'T');
}

/** The class / model name the source declares for `t` (an ORM model name usable as a class name), if any. */
export function declaredModelName(t: GenTable): string | undefined {
  const model = t.entity.modelNames.map((m) => shortName(m)).find((m) => /^[A-Za-z_]\w*$/.test(m));
  return model && /^[A-Z]/.test(model) ? model : undefined;
}

const isPrismaSource = (k: SourceKind) => k === 'prisma' || k === 'zenstack';

/** Prisma's own model name of a table read from a Prisma schema, kept verbatim (`model user_role_log`). */
export function prismaModelName(t: GenTable): string | undefined {
  if (!t.entity.sources.some(isPrismaSource)) return undefined;
  return t.entity.modelNames.map((m) => shortName(m)).find((m) => /^[A-Za-z][A-Za-z0-9_]*$/.test(m));
}

/**
 * Prisma's own name of an enum (`enum Role { … @@map("user_role") }` → `Role`): the model keeps the
 * database name only, but the Prisma fields that use the enum are typed with its Prisma name.
 */
export function prismaEnumName(en: GenEnum, model: SchemaModel): string | undefined {
  for (const e of model.entities) {
    if (!e.sources.some(isPrismaSource)) continue;
    for (const c of e.columns) {
      const type = c.type.trim();
      if (c.enumRef === en.def.id && /^[A-Za-z][A-Za-z0-9_]*$/.test(type)) return type;
    }
  }
  return undefined;
}

/** Type / class name of an enum: the name a Prisma schema declares, else the PascalCase of the database name. */
export function enumBaseName(en: GenEnum, model: SchemaModel, fallbackPrefix = 'E'): { base: string; declared: boolean } {
  const declared = prismaEnumName(en, model);
  if (declared) return { base: declared, declared: true };
  return { base: identifier(pascalCase(en.name) || en.name || 'Enum', fallbackPrefix), declared: false };
}

export interface NameRequest<K> {
  key: K;
  base: string;
  /** The source declares this name (an ORM model / enum name): it is allocated before derived names. */
  declared: boolean;
  alternatives?: readonly string[];
}

/**
 * Unique names in `scope`, the names the source declares first: a name derived from a table name
 * never takes the name of a model the source declares (table `user_role_log` would otherwise take
 * `UserRoleLog` and the real `model UserRoleLog` would become `UserRoleLog2`). Order is otherwise kept.
 */
export function takeNames<K>(scope: Scope, requests: readonly NameRequest<K>[]): Map<K, string> {
  const out = new Map<K, string>();
  for (const declared of [true, false]) {
    for (const r of requests) if (r.declared === declared) out.set(r.key, scope.take(r.base, r.alternatives));
  }
  return out;
}

/** Model-name requests for `tables` (declared ORM names first, see `takeNames`). */
export function modelNameRequests(tables: readonly GenTable[]): NameRequest<GenTable>[] {
  return tables.map((t) => ({ key: t, base: modelBaseName(t), declared: !!declaredModelName(t) }));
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

/** Other control characters and line separators, escaped as `\uXXXX` (valid in JS, TS and Python strings). */
const CONTROL = new RegExp(`[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f\\u2028\\u2029]`, 'g');
const escapeControl = (s: string) => s.replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Escapes a string for a double-quoted literal in JS / TS / Python / Prisma. */
export function dq(value: string): string {
  return `"${escapeControl(value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t'))}"`;
}

/** Escapes a string for a single-quoted JS / TS literal. */
export function sq(value: string): string {
  return `'${escapeControl(value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t'))}'`;
}

/**
 * Python docstring (`"""…"""`, line breaks kept) that stays valid whatever the text holds: every
 * backslash and double quote is escaped, so a trailing `"`, a trailing `\` or a `"""` inside cannot
 * end the string early.
 */
export function pyDocstring(text: string): string {
  const body = escapeControl(text.replace(/\r\n?/g, '\n').replace(/\\/g, '\\\\').replace(/"/g, '\\"'));
  return `"""${body}"""`;
}

/** Python literal of a JSON value (`{"a": true, "b": null}` → `{"a": True, "b": None}`). */
export function pyLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'None';
  if (typeof value === 'string') return dq(value);
  if (Array.isArray(value)) return `[${value.map(pyLiteral).join(', ')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .map(([k, v]) => `${dq(k)}: ${pyLiteral(v)}`)
    .join(', ')}}`;
}

/** Comment text made safe for a single-line comment. */
export function oneLine(text: string): string {
  return text.replace(CONTROL, ' ').replace(/\s+/g, ' ').replace(/\*\//g, '* /').trim();
}

/** Pads lines of a table-like block to aligned columns (Prisma style). Single-cell rows (comments) are not aligned. */
export function align(rows: string[][]): string[] {
  const widths: number[] = [];
  for (const r of rows) if (r.length > 1) r.forEach((cell, i) => (widths[i] = Math.max(widths[i] ?? 0, cell.length)));
  return rows.map((r) => r.map((cell, i) => (i === r.length - 1 ? cell : cell.padEnd(widths[i]))).join(' ').trimEnd());
}
