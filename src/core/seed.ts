/**
 * Seed data generator: realistic, referentially valid sample rows for a scanned schema, as SQL
 * INSERT statements (PostgreSQL, MySQL, SQLite, SQL Server) or as JSON fixtures.
 *
 * Everything is derived from the model alone (no database connection, nothing is executed) and is
 * deterministic: the same model, options and `seed` always give the same text, so a seed file can
 * be regenerated and diffed. Each column and foreign key draws from its own random stream (derived
 * from the seed and the names), so adding a column or a table does not reshuffle the others.
 *
 * How the data stays valid:
 *  - tables are inserted parents first (topological order of the foreign keys). A cycle is broken at
 *    a nullable foreign key: those rows are inserted with NULL and completed by UPDATEs at the end.
 *    A cycle of NOT NULL keys cannot be ordered: the script then defers the checks where the dialect
 *    allows it (SQLite `defer_foreign_keys`, MySQL `FOREIGN_KEY_CHECKS`, PostgreSQL `SET CONSTRAINTS
 *    ALL DEFERRED`, which only affects DEFERRABLE constraints) and says so in a warning;
 *  - integer keys are explicit and numbered from 1 so children can point at them; sequences and
 *    AUTO_INCREMENT counters are moved past them afterwards (IDENTITY_INSERT on SQL Server);
 *  - foreign key values are copied from generated parent rows with a skewed distribution (a few
 *    parents get many children); primary keys and unique columns / indexes are checked row by row,
 *    case- and accent-insensitively like the default MySQL and SQL Server collations; join tables and
 *    one-to-one keys get distinct parents, capped at the number of possible combinations; a self
 *    reference only points at earlier rows;
 *  - values stay inside their type: integers by width and sign, decimals by precision and scale,
 *    strings by length, dates between 1900 and 2099. A unique column with fewer possible values
 *    than rows (a boolean, an enum, a tinyint) caps its table, with a warning;
 *  - tables and columns are named and quoted like the DDL generator (sqlgen.ts) creates them.
 *
 * Values follow the logical type (logicalType.ts) and column-name heuristics (e-mail, names, slug,
 * prices, timestamps…) built on the offline word lists of seedWords.ts. Contact data only uses
 * reserved ranges (example.com, .test, 555-01xx, documentation IP and MAC blocks) and secrets are
 * obvious placeholders, so a seed file can never reach a real person, host or account: values cut
 * to a column's length lose characters before their domain, never of it.
 *
 * Pure TypeScript without Node or VS Code APIs: runs in the extension host, the web build and the CLI.
 */

import { qualifiedName } from './format';
import { dialectForModel, logicalType, type LogicalType, type SqlDialect } from './logicalType';
import type { Column, Entity, Relation, SchemaModel } from './model';
import { words } from './naming';
import * as W from './seedWords';
import { SqlWriter } from './sqlgen';

/** Identifier quoting shared with the DDL generator, so INSERTs name tables and columns exactly as `toDdl` creates them. */
export { quoteIdent } from './sqlgen';

export type SeedFormat = 'sql' | 'json';

export interface SeedOptions {
  /**
   * Rows per table: one number for every table, or a map from table (entity id, name or
   * `schema.name`, case-insensitive) to a count in which the key `*` sets the default for the others.
   * Default 10, at most `MAX_SEED_ROWS`. Join tables, one-to-one keys and unique columns with few
   * possible values can get fewer rows (reported in `warnings`).
   */
  rows?: number | Readonly<Record<string, number>>;
  /** Random seed (integer). The same seed gives the same data. Default 1. */
  seed?: number;
  /** SQL dialect. Default: `dialectForModel(model)`. Ignored by the JSON format. */
  dialect?: SqlDialect;
  /** `sql` (default): one INSERT script. `json`: `{ "<table>": [ {column: value, …}, … ] }`. */
  format?: SeedFormat;
  /** Only these entities, plus the tables their NOT NULL foreign keys need. Default: every table. */
  entityIds?: readonly string[];
  /**
   * "Today" for generated dates (created_at within the two years before it, birth dates…).
   * Default 2026-01-01: fixed, so that a seed always reproduces the same file.
   */
  now?: Date;
  /** Rows per INSERT statement. Default 100; SQL Server accepts at most 1000. */
  batchSize?: number;
}

export interface SeedTable {
  id: string;
  /** Qualified table name (`schema.name`). */
  name: string;
  rows: number;
}

export interface SeedResult {
  /** The SQL script or the JSON document. */
  text: string;
  /** What the user should know: skipped entities, capped tables, cycles, guessed values. Also in the SQL header. */
  warnings: string[];
  /** Seeded tables, in insert order. */
  tables: SeedTable[];
  dialect: SqlDialect;
  format: SeedFormat;
}

export const DEFAULT_SEED_ROWS = 10;
export const MAX_SEED_ROWS = 100_000;
const DEFAULT_NOW = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const YEAR = 365 * DAY;
/** Probability that an optional (nullable) foreign key is NULL. */
const OPTIONAL_FK_NULL = 0.15;
/** Probability that a nullable plain column is NULL (unless a heuristic says otherwise). */
const DEFAULT_NULL = 0.1;

const DIALECT_LABELS: Readonly<Record<SqlDialect, string>> = {
  postgresql: 'PostgreSQL',
  mysql: 'MySQL / MariaDB',
  sqlite: 'SQLite',
  sqlserver: 'SQL Server',
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Values and randomness
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A generated value, rendered per dialect only at the end (the same rows feed SQL and JSON). */
type Value =
  | null
  | boolean
  | number
  | string
  | { k: 'dec'; v: string }
  | { k: 'date'; v: string }
  | { k: 'time'; v: string }
  | { k: 'ts'; ms: number; tz: boolean }
  | { k: 'json'; v: unknown }
  | { k: 'bin'; hex: string }
  | { k: 'arr'; items: Value[] }
  | { k: 'ivl'; seconds: number };

const HEX = '0123456789abcdef';

/** FNV-1a with a final avalanche: turns a name into a well spread 32-bit seed. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** mulberry32: tiny, fast and good enough for sample data (not for anything secret). */
class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  /** Integer in [min, max]. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
  hex(n: number): string {
    let s = '';
    for (let i = 0; i < n; i++) s += HEX[Math.floor(this.next() * 16)];
    return s;
  }
  /** Random (version 4) UUID drawn from this stream, so it is reproducible. */
  uuid(): string {
    const h = this.hex(32).split('');
    h[12] = '4';
    h[16] = '89ab'[Math.floor(this.next() * 4)];
    const s = h.join('');
    return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
  }
  /** Index in [0, n) skewed towards 0: a few parents get many children, like real data. */
  skewed(n: number): number {
    const u = this.next();
    return Math.min(n - 1, Math.floor((this.chance(0.3) ? u : u * u) * n));
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Plans
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Row {
  values: Value[];
  /** Position of the row in the table (0-based). */
  index: number;
}

type Gen = (row: Row) => Value;

interface Col {
  col: Column;
  lt: LogicalType;
  /** Lower-case words of the name: `createdAt` → `['created', 'at']`. */
  tokens: string[];
  rng: Rng;
  /** 1: independent; 2: reads stage-1 values of the row (updated_at, email…); 3: reads stage 2 (slug). */
  stage: 1 | 2 | 3;
  gen: Gen;
  nullRate: number;
  /** Longest string the column accepts. */
  maxLen?: number;
  fk?: Fk;
  /** Single-column integer primary key, numbered from 1. */
  intKey?: boolean;
  /** Counter used to make colliding values unique (`-2`, `-3`…). */
  bump: number;
  /** Largest number accepted so far (unique integer columns continue from it). */
  maxNum: number;
  /** Values the column's type accepts: integers by width and sign, decimals by precision and scale. */
  bounds?: Bounds;
  /** E-mail, URL or host name: shortened and made unique without touching its reserved domain. */
  shape?: Shape;
  /** NULL is an acceptable value when nothing else fits (nullable, and not a SQL Server unique column). */
  nullOk: boolean;
  /** Every value of the type, in a fixed order (cached; `null`: too many to list or not enumerable). */
  domain?: Domain | null;
  /** Next position in `domain` that a unique column out of fresh values tries. */
  cursor: number;
}

interface Bounds {
  lo: number;
  hi: number;
  /** Digits after the point (0 for integers). */
  scale: number;
}

type Shape = 'email' | 'url' | 'host';

/** The values a column can hold, enumerable one by one (`at(0)`, `at(1)`…, `size` of them). */
interface Domain {
  size: number;
  at(k: number): Value;
}

type FkMode = 'insert' | 'update' | 'direct' | 'none';

interface Fk {
  rel: Relation;
  child: Table;
  parent: Table;
  cols: number[];
  parentCols: number[];
  /** Every column is nullable: the key may be NULL. */
  nullable: boolean;
  self: boolean;
  /**
   * `insert`: value chosen when the row is generated (parent already has rows);
   * `update`: cycle broken here: inserted as NULL, set by an UPDATE once the parent rows exist;
   * `direct`: NOT NULL cycle: inserted with a value of a parent row inserted later (checks deferred);
   * `none`: cycle broken here but the row cannot be addressed by an UPDATE: stays NULL.
   */
  mode: FkMode;
  /** Part of a unique constraint made only of foreign keys: values come from a distinct sampler. */
  combo?: Combo;
  /** A one-column key holding a list of references (`tag_ids uuid[]`, Mongoose `[ObjectId]`). */
  array: boolean;
  rng: Rng;
  /** Rotates the skewed distribution so the "popular" parents differ per foreign key. */
  offset: number;
  /** Parent rows whose referenced columns are all non-null (self references: grows while generating). */
  eligible?: number[];
}

interface Constraint {
  cols: number[];
  seen: Set<string>;
  /** Unique by construction (the sequential integer key): never checked. */
  trusted: boolean;
}

/** Distinct combinations of parent rows for a unique constraint made only of foreign keys. */
interface Combo {
  fks: Fk[];
  sampler?: Sampler;
}

interface Table {
  entity: Entity;
  label: string;
  cols: Col[];
  /** Computed columns that are not inserted. */
  skipped: string[];
  fks: Fk[];
  uniques: Constraint[];
  target: number;
  rows: Value[][];
  /** Columns that identify a row in UPDATE statements (primary key, else a NOT NULL unique key). */
  address?: number[];
  /** The integer key is generated by the database (serial / identity / AUTO_INCREMENT). */
  identity: boolean;
  nextInt: number;
  roles: Partial<Record<Role, number>>;
}

type Role = 'first' | 'last' | 'full' | 'title' | 'created' | 'start';

interface Ctx {
  model: SchemaModel;
  seed: number;
  now: number;
  dialect: SqlDialect;
  format: SeedFormat;
  /** Rows per INSERT statement. */
  batch: number;
  warnings: string[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Entry point
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Generates seed data for `model`. Never throws on odd models; problems end up in `warnings`. */
export function generateSeed(model: SchemaModel, options: SeedOptions = {}): SeedResult {
  const lines: string[] = [];
  const result = writeSeed(model, options, (line) => lines.push(line));
  return { text: `${lines.join('\n')}\n`, ...result };
}

/**
 * `generateSeed` for large outputs: the text goes to `write` one line at a time (without its line
 * break) instead of being built as one string, so a file of any size can be streamed to disk.
 * The rows themselves are still held in memory (children pick their parents among them).
 */
export function writeSeed(model: SchemaModel, options: SeedOptions, write: (line: string) => void): Omit<SeedResult, 'text'> {
  const ctx = context(model, options);
  const entities = selectEntities(model, options.entityIds, ctx);
  const tables = entities.map((e) => planTable(e, rowsFor(e, options.rows), ctx));
  const byId = new Map(tables.map((t) => [t.entity.id, t]));
  for (const t of tables) planForeignKeys(t, byId, ctx);
  for (const t of tables) planConstraints(t, ctx);
  const order = orderTables(tables, ctx);
  for (const t of order) generateRows(t, ctx);
  fillDeferred(order, ctx);

  if (ctx.format === 'json') renderJson(order, write);
  else renderSql(order, ctx, write);
  return {
    warnings: ctx.warnings,
    tables: order.map((t) => ({ id: t.entity.id, name: t.label, rows: t.rows.length })),
    dialect: ctx.dialect,
    format: ctx.format,
  };
}

function context(model: SchemaModel, options: SeedOptions): Ctx {
  const format: SeedFormat = options.format === 'json' ? 'json' : 'sql';
  const dialect = options.dialect ?? dialectForModel(model);
  const seed = Number.isFinite(options.seed) ? Math.trunc(options.seed as number) : 1;
  const nowMs = options.now && Number.isFinite(options.now.getTime()) ? options.now.getTime() : DEFAULT_NOW;
  const batch = Math.max(1, Math.min(dialect === 'sqlserver' ? 1000 : 10_000, Math.floor(options.batchSize ?? 100) || 100));
  return { model, seed, now: Math.floor(nowMs / 1000) * 1000, dialect, format, batch, warnings: [] };
}

export interface SeedEstimate {
  /** Tables that would be seeded (requested ones plus the parents their NOT NULL foreign keys need). */
  tables: number;
  /** Rows requested in total (an upper bound: unique constraints and join tables can cap tables). */
  rows: number;
  /** Rough size of the output in bytes. */
  bytes: number;
}

/**
 * Size of what `generateSeed` would produce, computed from the schema alone (fast, nothing is
 * generated): lets callers refuse sizes that would not fit in an editor or in memory up front.
 */
export function estimateSeed(model: SchemaModel, options: SeedOptions = {}): SeedEstimate {
  const ctx = context(model, options);
  const out: SeedEstimate = { tables: 0, rows: 0, bytes: 0 };
  for (const e of selectEntities(model, options.entityIds, ctx)) {
    const rows = rowsFor(e, options.rows);
    let row = ctx.format === 'json' ? 8 : 6;
    for (const c of e.columns) {
      row += valueWidth(logicalType(c, { model, sources: e.sources, engine: e.engine })) + 2 + (ctx.format === 'json' ? c.name.length + 10 : 0);
    }
    out.tables++;
    out.rows += rows;
    out.bytes += rows * row + TABLE_BYTES;
  }
  return out;
}

/**
 * What may be generated where a long synchronous run hurts: the VS Code extension host, which
 * blocks while generating and then holds the text in an editor. Larger seeds belong to the CLI,
 * which streams them to a file.
 */
export const INTERACTIVE_SEED_LIMITS: Readonly<{ rows: number; bytes: number }> = { rows: 50_000, bytes: 8 * 1024 * 1024 };

/** Largest rows-per-table count whose estimate stays within `limits` (`MAX_SEED_ROWS` when nothing is seeded). */
export function maxSeedRowsPerTable(model: SchemaModel, options: Omit<SeedOptions, 'rows'> = {}, limits = INTERACTIVE_SEED_LIMITS): number {
  const one = estimateSeed(model, { ...options, rows: 1 });
  if (!one.tables) return MAX_SEED_ROWS;
  const overhead = one.tables * TABLE_BYTES;
  const byRows = Math.floor(limits.rows / one.tables);
  const byBytes = Math.floor((limits.bytes - overhead) / Math.max(1, one.bytes - overhead));
  return Math.max(0, Math.min(MAX_SEED_ROWS, byRows, byBytes));
}

/** Header and statement text of one table in the output, besides its rows. */
const TABLE_BYTES = 200;

/** Typical rendered width of a generated value (measured on generated seeds, rounded up). */
function valueWidth(t: LogicalType): number {
  if (t.array) return 30;
  switch (t.kind) {
    case 'string':
      return Math.min(t.length ?? 24, 24) + 2;
    case 'char':
      return Math.min(t.length ?? 1, 40) + 2;
    case 'text':
      return 160;
    case 'smallint':
    case 'integer':
    case 'bigint':
    case 'boolean':
      return 5;
    case 'float':
    case 'double':
    case 'decimal':
      return 8;
    case 'date':
    case 'time':
      return 12;
    case 'datetime':
    case 'timestamptz':
      return 24;
    case 'uuid':
      return 39;
    case 'objectid':
      return 26;
    case 'json':
      return 40;
    case 'binary':
      return 36;
    default:
      return 20;
  }
}

function rowsFor(e: Entity, rows: SeedOptions['rows']): number {
  let n: number | undefined;
  if (typeof rows === 'number') n = rows;
  else if (rows) {
    const names = new Set([e.id, e.name, qualifiedName(e)].map((s) => s.toLowerCase()));
    for (const [k, v] of Object.entries(rows)) if (names.has(k.toLowerCase())) n = v;
    n ??= rows['*'];
  }
  if (n === undefined || !Number.isFinite(n)) n = DEFAULT_SEED_ROWS;
  return Math.max(0, Math.min(MAX_SEED_ROWS, Math.floor(n)));
}

function seedable(e: Entity, format: SeedFormat): boolean {
  if (e.external || e.kind === 'view' || !e.columns.length) return false;
  return e.kind === 'table' || (e.kind === 'collection' && format === 'json');
}

/** Requested entities (default all) plus, transitively, the parents their NOT NULL foreign keys require. */
function selectEntities(model: SchemaModel, ids: readonly string[] | undefined, ctx: Ctx): Entity[] {
  const skipped = { view: [] as string[], external: [] as string[], collection: [] as string[], empty: [] as string[] };
  const candidates = model.entities.filter((e) => {
    if (seedable(e, ctx.format)) return true;
    const name = qualifiedName(e);
    if (e.external) skipped.external.push(name);
    else if (e.kind === 'view') skipped.view.push(name);
    else if (e.kind === 'collection') skipped.collection.push(name);
    else skipped.empty.push(name);
    return false;
  });
  const list = (xs: string[]) => (xs.length > 6 ? `${xs.slice(0, 6).join(', ')} and ${xs.length - 6} more` : xs.join(', '));
  if (skipped.view.length) ctx.warnings.push(`Skipped ${plural(skipped.view.length, 'view')} (${list(skipped.view)}): views show rows of their tables.`);
  if (skipped.external.length) {
    ctx.warnings.push(`Skipped ${plural(skipped.external.length, 'external table')} not defined in this workspace (${list(skipped.external)}).`);
  }
  if (skipped.collection.length) {
    ctx.warnings.push(`Skipped ${plural(skipped.collection.length, 'document collection')} (${list(skipped.collection)}): use the JSON format for them.`);
  }
  if (skipped.empty.length) ctx.warnings.push(`Skipped ${plural(skipped.empty.length, 'table')} without known columns (${list(skipped.empty)}).`);

  if (!ids) return candidates;
  const known = new Map(candidates.map((e) => [e.id, e]));
  const chosen = new Set<Entity>();
  for (const id of ids) {
    const e = known.get(id);
    if (e) chosen.add(e);
    else ctx.warnings.push(`Table '${id}' cannot be seeded (not found, a view, external or a collection in SQL output).`);
  }
  const added: string[] = [];
  const queue = [...chosen];
  while (queue.length) {
    const e = queue.pop() as Entity;
    for (const r of model.relations) {
      if (r.from !== e.id || r.to === e.id || r.cardinality === 'many-to-many' || !r.fromColumns.length) continue;
      const required = r.fromColumns.every((n) => e.columns.find((c) => c.name === n)?.nullable === false);
      const parent = known.get(r.to);
      if (!required || !parent || chosen.has(parent)) continue;
      chosen.add(parent);
      queue.push(parent);
      added.push(`${qualifiedName(parent)} (needed by ${qualifiedName(e)}.${r.fromColumns.join(', ')})`);
    }
  }
  if (added.length) ctx.warnings.push(`Also seeded ${added.length === 1 ? 'a required parent table' : 'required parent tables'}: ${added.join('; ')}.`);
  return candidates.filter((e) => chosen.has(e));
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Table planning
// ─────────────────────────────────────────────────────────────────────────────────────────────

const INTEGER_KINDS = new Set(['smallint', 'integer', 'bigint']);
const SQL_ONLY_SOURCES = new Set(['sql', 'liquibase']);

function planTable(e: Entity, target: number, ctx: Ctx): Table {
  const t: Table = {
    entity: e,
    label: qualifiedName(e),
    cols: [],
    skipped: [],
    fks: [],
    uniques: [],
    target,
    rows: [],
    identity: false,
    nextInt: 1,
    roles: {},
  };
  const mssql = ctx.dialect === 'sqlserver' && ctx.format === 'sql';
  const pkCount = e.columns.filter((c) => c.primaryKey).length;
  for (const col of e.columns) {
    const lt = logicalType(col, { model: ctx.model, sources: e.sources, engine: e.engine });
    if (isComputed(e, col, lt)) {
      t.skipped.push(col.name);
      continue;
    }
    const c: Col = {
      col,
      lt,
      tokens: words(col.name).map((w) => w.toLowerCase()),
      rng: new Rng(hash32(`${ctx.seed}\u0000${e.id}\u0000${col.name}`)),
      stage: 1,
      gen: () => null,
      nullRate: 0,
      bump: 1,
      maxNum: 0,
      bounds: numericBounds(col, lt),
      // SQL Server unique constraints accept a single NULL: its unique columns stay filled (planConstraints).
      nullOk: col.nullable && !mssql,
      cursor: 0,
    };
    c.maxLen = maxLength(c, ctx.dialect);
    if (col.primaryKey && (INTEGER_KINDS.has(lt.kind) || (lt.kind === 'unknown' && !col.type.trim() && /^_?id$/i.test(col.name))) && !lt.array) {
      c.intKey = true;
      if (pkCount === 1) t.identity = lt.autoIncrement || !!col.generated || /\bnextval\s*\(|identity|autoincrement/i.test(`${col.default ?? ''} ${col.type}`);
    }
    t.cols.push(c);
  }
  if (t.skipped.length) ctx.warnings.push(`${t.label}: computed ${t.skipped.length === 1 ? 'column' : 'columns'} ${t.skipped.join(', ')} left to the database.`);
  // Roles let derived columns (slug, updated_at, email…) read the values they derive from.
  /** First column matching the patterns, earlier patterns first. */
  const find = (...res: RegExp[]) => {
    for (const re of res) {
      const i = t.cols.findIndex((c) => re.test(c.tokens.join('_')));
      if (i >= 0) return i;
    }
    return undefined;
  };
  t.roles = {
    first: find(/^(first_?name|firstname|given_name|fname|forename)$/),
    last: find(/^(last_?name|lastname|surname|family_name|lname)$/),
    full: find(/^(full_name|fullname|display_name)$/, /^name$/),
    title: find(/^(title|headline|subject|heading)$/, /^name$/),
    created: find(/^(created|inserted|registered|joined)(_(at|on|date|time))?$|^date_created$/),
    start: find(/^(start|starts|begin|begins|opens|valid_from|start_date|starts_on)(_(at|on|date|time))?$/),
  };
  for (const c of t.cols) {
    const plan = valueGen(t, c, ctx);
    c.gen = plan.gen;
    c.stage = plan.stage ?? 1;
    c.nullRate = c.col.nullable ? (plan.nullRate ?? DEFAULT_NULL) : 0;
    if (plan.shape) c.shape = plan.shape;
  }
  return t;
}

/** Integer range of a column by width and sign; the signed range whenever the sign is unclear. */
function intRange(col: Column, lt: LogicalType): [number, number] {
  const raw = col.type.trim();
  const word = (/^[A-Za-z_0-9]+/.exec(raw.split(/::|\.|\\/).filter(Boolean).pop() ?? raw)?.[0] ?? '').toLowerCase().replace(/_/g, '');
  const unsigned = /unsigned|positive/i.test(raw) || /^u(?:int|\d|long|short|byte)/.test(word);
  let lo: number;
  let hi: number;
  if (word === 'year') return [1901, 2155]; // MySQL YEAR
  if (lt.kind === 'smallint' && /^(?:tinyint|tinyinteger|tinyincrements|unsignedtinyint|int8|i8|u8|uint8|byte|sbyte|ubyte|nullbyte)$/.test(word)) {
    // MySQL TINYINT is -128..127, SQL Server's 0..255: 0..127 fits both.
    return [0, 127];
  } else if (lt.kind === 'integer' && /^(?:mediumint|mediuminteger|mediumincrements|unsignedmediumint)$/.test(word)) [lo, hi] = [-8_388_608, 8_388_607];
  else if (lt.kind === 'smallint') [lo, hi] = [-32_768, 32_767];
  else if (lt.kind === 'integer') [lo, hi] = [-2_147_483_648, 2_147_483_647];
  else [lo, hi] = [-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  return [unsigned ? 0 : lo, hi];
}

function numericBounds(col: Column, lt: LogicalType): Bounds | undefined {
  if (lt.array) return undefined;
  if (INTEGER_KINDS.has(lt.kind)) {
    const [lo, hi] = intRange(col, lt);
    return { lo, hi, scale: 0 };
  }
  if (lt.kind === 'decimal' && lt.precision !== undefined) {
    const scale = Math.min(lt.scale ?? 0, 12);
    const limit = Number((10 ** Math.max(0, lt.precision - scale) - 10 ** -scale).toFixed(scale));
    return { lo: -limit, hi: limit, scale };
  }
  return undefined;
}

/**
 * A column whose value the database computes. `generated` also marks identities, ORM-side
 * defaults (`@updatedAt`, `$defaultFn`) and key generators, which must be inserted (often NOT NULL
 * without a database default), so only these are skipped: a nullable generated column (skipping it
 * is always safe) and, in plain SQL DDL, a generated non-key column that is not an integer identity
 * (`GENERATED ALWAYS AS (…) STORED`).
 */
function isComputed(e: Entity, col: Column, lt: LogicalType): boolean {
  if (/^(rowversion|timestamp)$/i.test(col.type.trim()) && lt.kind === 'binary') return true; // SQL Server row versions
  if (!col.generated || col.primaryKey) return false;
  if (col.nullable && col.default === undefined) return true;
  const sqlOnly = e.sources.length > 0 && e.sources.every((s) => SQL_ONLY_SOURCES.has(s));
  return sqlOnly && !lt.autoIncrement && !INTEGER_KINDS.has(lt.kind) && col.default === undefined;
}

function maxLength(c: Col, dialect: SqlDialect): number | undefined {
  const { kind, length } = c.lt;
  if (kind === 'string') return length ?? (dialect === 'mysql' ? 191 : dialect === 'sqlserver' ? 255 : undefined);
  if (kind === 'char') return length ?? 1;
  if (kind === 'text') return length;
  return undefined;
}

function planForeignKeys(t: Table, byId: ReadonlyMap<string, Table>, ctx: Ctx): void {
  const rank = { 'foreign-key': 0, orm: 1, inferred: 2 } as const;
  const rels = ctx.model.relations
    .filter((r) => r.from === t.entity.id && r.cardinality !== 'many-to-many' && r.fromColumns.length > 0)
    .sort((a, b) => rank[a.kind] - rank[b.kind] || a.id.localeCompare(b.id));
  const colIndex = (table: Table, name: string) => {
    const i = table.cols.findIndex((c) => c.col.name === name);
    return i >= 0 ? i : table.cols.findIndex((c) => c.col.name.toLowerCase() === name.toLowerCase());
  };
  for (const rel of rels) {
    const cols = rel.fromColumns.map((n) => colIndex(t, n));
    if (cols.some((i) => i < 0) || cols.some((i) => t.cols[i].fk)) continue; // computed column or already part of a stronger key
    const parent = byId.get(rel.to);
    const nullable = cols.every((i) => t.cols[i].col.nullable);
    if (!parent) {
      const target = ctx.model.entities.find((e) => e.id === rel.to);
      if (!nullable) {
        ctx.warnings.push(
          `${t.label}.${rel.fromColumns.join(', ')} references ${target ? qualifiedName(target) : rel.to}, which is not seeded: its values may not match existing rows.`,
        );
      } else {
        for (const i of cols) t.cols[i].gen = () => null; // optional reference to an unseeded table
      }
      continue;
    }
    const toNames = rel.toColumns.length ? rel.toColumns : parent.cols.filter((c) => c.col.primaryKey).map((c) => c.col.name);
    const parentCols = toNames.map((n) => colIndex(parent, n));
    // A column "referencing" itself (`t.id -> t.id`, e.g. a merged one-to-one) holds for any value.
    if (parent === t && parentCols.some((i) => cols.includes(i))) continue;
    if (parentCols.length !== cols.length || parentCols.some((i) => i < 0)) {
      ctx.warnings.push(`${t.label}.${rel.fromColumns.join(', ')}: referenced columns of ${parent.label} are unknown; values are not linked.`);
      continue;
    }
    const fk: Fk = {
      rel,
      child: t,
      parent,
      cols,
      parentCols,
      nullable,
      self: parent === t,
      mode: 'insert',
      array: cols.length === 1 && t.cols[cols[0]].lt.array && !parent.cols[parentCols[0]].lt.array,
      rng: new Rng(hash32(`${ctx.seed}\u0000fk\u0000${t.entity.id}\u0000${rel.fromColumns.join(',')}`)),
      offset: hash32(`${rel.id}`) % 1_000_003,
    };
    for (const i of cols) {
      t.cols[i].fk = fk;
      t.cols[i].intKey = false;
    }
    t.fks.push(fk);
  }
  // An integer key that is also a foreign key (shared primary key) takes the parent's value.
  if (t.cols.some((c) => c.col.primaryKey && c.fk)) t.identity = false;
}

function planConstraints(t: Table, ctx: Ctx): void {
  const keys = new Set<string>();
  const add = (cols: number[]) => {
    if (!cols.length || cols.some((i) => i < 0)) return;
    const sorted = [...cols].sort((a, b) => a - b);
    const key = sorted.join(',');
    if (keys.has(key)) return;
    keys.add(key);
    t.uniques.push({ cols: sorted, seen: new Set(), trusted: sorted.length === 1 && !!t.cols[sorted[0]].intKey });
  };
  const idx = (name: string) => t.cols.findIndex((c) => c.col.name.toLowerCase() === name.toLowerCase());
  const pk = t.cols.flatMap((c, i) => (c.col.primaryKey ? [i] : []));
  const pkAll = t.entity.columns.filter((c) => c.primaryKey).length;
  if (pk.length && pk.length === pkAll) add(pk);
  for (let i = 0; i < t.cols.length; i++) if (t.cols[i].col.unique) add([i]);
  for (const ix of t.entity.indexes) if (ix.unique) add(ix.columns.map(idx));
  for (const fk of t.fks) if (fk.rel.cardinality === 'one-to-one') add(fk.cols);
  // Join tables get unique pairs even when no unique index is declared.
  if (t.entity.joinTable && t.fks.length >= 2) add(t.fks.flatMap((f) => f.cols));
  if (ctx.dialect === 'sqlserver' && ctx.format === 'sql') {
    // SQL Server unique constraints allow a single NULL: keep unique columns filled.
    for (const u of t.uniques) for (const i of u.cols) t.cols[i].nullRate = 0;
  }
  const notNull = (u: Constraint) => u.cols.every((i) => !t.cols[i].col.nullable);
  t.address = pk.length && pk.length === pkAll ? pk : t.uniques.find(notNull)?.cols;
  capToDomains(t, ctx);
}

/**
 * A unique column whose type has fewer values than the rows asked for (`smallint`, `date`, an
 * enum, a sequential `tinyint` key…) caps the table: generating more would need invalid values.
 */
function capToDomains(t: Table, ctx: Ctx): void {
  let cap = t.target;
  let why = '';
  const limit = (n: number, reason: string) => {
    if (n < cap) [cap, why] = [n, reason];
  };
  for (const c of t.cols) {
    if (c.intKey && c.bounds) limit(c.bounds.hi, `${c.col.name} (${c.col.type || c.lt.kind}) is numbered from 1 and stops at ${c.bounds.hi}`);
  }
  for (const u of t.uniques) {
    if (u.trusted || u.cols.length !== 1) continue;
    const c = t.cols[u.cols[0]];
    if (c.fk || c.intKey || c.nullOk) continue; // keys follow their parent; NULLs never collide
    const d = exactDomain(c, ctx);
    if (d) limit(d.size, `${c.col.name} (${c.col.type || c.lt.kind}, unique) has only ${d.size} possible ${d.size === 1 ? 'value' : 'values'}`);
  }
  if (cap < t.target) {
    ctx.warnings.push(`${t.label}: ${cap} ${cap === 1 ? 'row' : 'rows'} instead of ${t.target}: ${why}.`);
    t.target = cap;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Insert order
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Parents before children. Inside a cycle, foreign keys are kept greedily (NOT NULL declared keys
 * first, then inferred NOT NULL keys, then nullable keys) as long as they do not close a loop; the
 * others are deferred: nullable ones become UPDATEs, NOT NULL ones are inserted directly with checks
 * deferred.
 */
function orderTables(tables: Table[], ctx: Ctx): Table[] {
  const sorted = [...tables].sort((a, b) => a.label.localeCompare(b.label) || a.entity.id.localeCompare(b.entity.id));
  const edgesOf = (t: Table) => t.fks.filter((f) => !f.self);
  const sccs = stronglyConnected(sorted, (t) => edgesOf(t).map((f) => f.parent));
  const component = new Map<Table, number>();
  sccs.forEach((c, i) => c.forEach((t) => component.set(t, i)));

  const hard: string[] = [];
  for (const scc of sccs) {
    if (scc.length < 2) continue;
    const inside = scc.flatMap((t) => edgesOf(t).filter((f) => component.get(f.parent) === component.get(t)));
    const priority = (f: Fk) => (f.nullable ? 2 : f.rel.kind === 'inferred' ? 1 : 0);
    inside.sort((a, b) => priority(a) - priority(b) || a.child.label.localeCompare(b.child.label) || a.rel.id.localeCompare(b.rel.id));
    const kept: Fk[] = [];
    for (const f of inside) {
      if (!reaches(f.parent, f.child, kept)) kept.push(f);
      else if (f.nullable) f.mode = f.child.address ? 'update' : 'none';
      else {
        f.mode = 'direct';
        if (f.rel.kind !== 'inferred') hard.push(`${f.child.label}.${f.rel.fromColumns.join(', ')} -> ${f.parent.label}`);
      }
    }
    const names = scc.map((t) => t.label).join(', ');
    const updates = inside.filter((f) => f.mode === 'update');
    const none = inside.filter((f) => f.mode === 'none');
    if (updates.length) {
      ctx.warnings.push(
        `Cycle between ${names}: ${updates.map((f) => `${f.child.label}.${f.rel.fromColumns.join(', ')}`).join(', ')} inserted as NULL, then set by UPDATE statements.`,
      );
    }
    if (none.length) {
      ctx.warnings.push(`Cycle between ${names}: ${none.map((f) => `${f.child.label}.${f.rel.fromColumns.join(', ')}`).join(', ')} left NULL (the table has no key to update rows by).`);
    }
  }
  if (hard.length) {
    const how: Record<SqlDialect, string> = {
      sqlite: 'the script sets PRAGMA defer_foreign_keys so they are checked at COMMIT',
      mysql: 'the script turns FOREIGN_KEY_CHECKS off while inserting (the data is still consistent)',
      postgresql: 'the script runs SET CONSTRAINTS ALL DEFERRED, which only helps if these constraints are DEFERRABLE',
      sqlserver: 'SQL Server cannot defer them: disable the constraints (ALTER TABLE … NOCHECK CONSTRAINT) while loading',
    };
    ctx.warnings.push(
      `NOT NULL foreign keys form a cycle (${hard.join('; ')}): no insert order satisfies them; ${ctx.format === 'json' ? 'the values are still consistent' : how[ctx.dialect]}.`,
    );
  }

  // Kahn's algorithm over the kept edges, alphabetical among the tables that are ready.
  const deps = new Map<Table, Set<Table>>();
  const children = new Map<Table, Table[]>();
  for (const t of sorted) deps.set(t, new Set());
  for (const t of sorted) {
    for (const f of edgesOf(t)) {
      if (f.mode !== 'insert') continue;
      (deps.get(t) as Set<Table>).add(f.parent);
      const list = children.get(f.parent) ?? [];
      list.push(t);
      children.set(f.parent, list);
    }
  }
  const order: Table[] = [];
  const ready = sorted.filter((t) => (deps.get(t) as Set<Table>).size === 0);
  const done = new Set<Table>();
  while (ready.length) {
    const t = ready.shift() as Table;
    order.push(t);
    done.add(t);
    for (const c of children.get(t) ?? []) {
      const d = deps.get(c) as Set<Table>;
      d.delete(t);
      if (d.size === 0 && !done.has(c) && !ready.includes(c)) {
        ready.push(c);
        ready.sort((a, b) => sorted.indexOf(a) - sorted.indexOf(b));
      }
    }
  }
  // Unreachable unless the cycle breaking above missed an edge: keep every table anyway.
  for (const t of sorted) if (!done.has(t)) order.push(t);
  return order;
}

/** Whether `to` is reachable from `from` following the `kept` child -> parent edges. */
function reaches(from: Table, to: Table, kept: readonly Fk[]): boolean {
  if (from === to) return true;
  const seen = new Set<Table>([from]);
  const stack = [from];
  while (stack.length) {
    const t = stack.pop() as Table;
    for (const f of kept) {
      if (f.child !== t || seen.has(f.parent)) continue;
      if (f.parent === to) return true;
      seen.add(f.parent);
      stack.push(f.parent);
    }
  }
  return false;
}

/** Tarjan's strongly connected components (iterative, so deep chains cannot overflow the stack). */
function stronglyConnected<T>(nodes: readonly T[], next: (n: T) => T[]): T[][] {
  const index = new Map<T, number>();
  const low = new Map<T, number>();
  const onStack = new Set<T>();
  const stack: T[] = [];
  const out: T[][] = [];
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work: { node: T; edges: T[]; i: number }[] = [{ node: root, edges: next(root), i: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1];
      if (top.i < top.edges.length) {
        const w = top.edges[top.i++];
        if (!index.has(w)) {
          index.set(w, counter);
          low.set(w, counter++);
          stack.push(w);
          onStack.add(w);
          work.push({ node: w, edges: next(w), i: 0 });
        } else if (onStack.has(w)) {
          low.set(top.node, Math.min(low.get(top.node) as number, index.get(w) as number));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].node;
        low.set(parent, Math.min(low.get(parent) as number, low.get(top.node) as number));
      }
      if (low.get(top.node) === index.get(top.node)) {
        const comp: T[] = [];
        let w: T;
        do {
          w = stack.pop() as T;
          onStack.delete(w);
          comp.push(w);
        } while (w !== top.node);
        out.push(comp);
      }
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Row generation
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Distinct tuples of parent row positions. Small spaces are shuffled up front; large ones are
 * sampled with rejection (collisions are rare when the space is at least twice the demand).
 */
class Sampler {
  private readonly used = new Set<string>();
  private readonly all?: number[][];
  private pos = 0;
  readonly total: number;
  constructor(
    private readonly sizes: number[],
    demand: number,
    private readonly rng: Rng,
  ) {
    this.total = sizes.reduce((a, b) => a * b, 1);
    if (this.total <= Math.max(2 * demand, 64) && this.total <= 2_000_000) {
      const all: number[][] = [];
      for (let k = 0; k < this.total; k++) {
        const tuple: number[] = [];
        let rest = k;
        for (const s of sizes) {
          tuple.push(rest % s);
          rest = Math.floor(rest / s);
        }
        all.push(tuple);
      }
      for (let i = all.length - 1; i > 0; i--) {
        const j = Math.floor(rng.next() * (i + 1));
        [all[i], all[j]] = [all[j], all[i]];
      }
      this.all = all;
    }
  }
  next(): number[] | undefined {
    if (this.all) return this.all[this.pos++];
    for (let attempt = 0; attempt < 1000; attempt++) {
      const tuple = this.sizes.map((s) => Math.floor(this.rng.next() * s));
      const key = tuple.join(',');
      if (this.used.has(key)) continue;
      this.used.add(key);
      return tuple;
    }
    return undefined;
  }
}

function eligibleRows(fk: Fk): number[] {
  if (!fk.eligible) {
    fk.eligible = [];
    fk.parent.rows.forEach((r, i) => {
      if (fk.parentCols.every((c) => r[c] !== null)) (fk.eligible as number[]).push(i);
    });
  }
  return fk.eligible;
}

/** Skewed pick among `n` rows, rotated per foreign key. */
function pickIndex(fk: Fk, n: number): number {
  const k = fk.rng.skewed(n);
  const stride = n % 7919 === 0 ? 104_729 : 7919;
  return (k * stride + fk.offset) % n;
}

function copyParent(fk: Fk, values: Value[], parentRow: Value[] | undefined): void {
  fk.cols.forEach((c, j) => {
    values[c] = parentRow ? parentRow[fk.parentCols[j]] : null;
  });
}

/** Chooses the parent of a regular (non-self, non-deferred, non-combo) foreign key. False: impossible. */
function assignFk(fk: Fk, values: Value[]): boolean {
  const rows = eligibleRows(fk);
  if (fk.array) {
    const n = rows.length ? fk.rng.int(fk.nullable ? 0 : 1, Math.min(3, rows.length)) : 0;
    const picked = new Set<number>();
    for (let i = 0; i < n * 3 && picked.size < n; i++) picked.add(rows[pickIndex(fk, rows.length)]);
    values[fk.cols[0]] = { k: 'arr', items: [...picked].map((p) => fk.parent.rows[p][fk.parentCols[0]]) };
    return rows.length > 0 || fk.nullable;
  }
  if (!rows.length || (fk.nullable && fk.rng.chance(OPTIONAL_FK_NULL))) {
    copyParent(fk, values, undefined);
    return fk.nullable;
  }
  copyParent(fk, values, fk.parent.rows[rows[pickIndex(fk, rows.length)]]);
  return true;
}

/** Self reference: points at an earlier row (a chain when unique), the row itself when NOT NULL and first. */
function assignSelf(fk: Fk, values: Value[], unique: boolean, ctx: Ctx): void {
  const rows = fk.eligible ?? (fk.eligible = []);
  if (!rows.length) {
    if (fk.nullable) copyParent(fk, values, undefined);
    else if (fk.parentCols.every((c) => values[c] !== null)) copyParent(fk, values, values);
    else for (const c of fk.cols) values[c] = fallbackValue(fk.child.cols[c], ctx); // the referenced value is not a key: cannot link
    return;
  }
  if (unique) {
    copyParent(fk, values, fk.child.rows[rows[rows.length - 1]]);
    return;
  }
  if (fk.nullable && fk.rng.chance(0.3)) copyParent(fk, values, undefined);
  else copyParent(fk, values, fk.child.rows[rows[pickIndex(fk, rows.length)]]);
}

function generateRows(t: Table, ctx: Ctx): void {
  if (t.target === 0) return;
  // Unique constraints made only of regular foreign keys: distinct parent combinations.
  for (const u of t.uniques) {
    const fks = [...new Set(u.cols.map((i) => t.cols[i].fk))];
    if (fks.some((f) => !f || f.self || f.mode !== 'insert' || f.combo || f.array)) continue;
    const list = fks as Fk[];
    if (list.flatMap((f) => f.cols).length !== u.cols.length) continue;
    const combo: Combo = { fks: list };
    combo.sampler = new Sampler(
      list.map((f) => eligibleRows(f).length),
      t.target,
      new Rng(hash32(`${ctx.seed}\u0000combo\u0000${t.entity.id}\u0000${u.cols.join(',')}`)),
    );
    for (const f of list) f.combo = combo;
  }
  const combos = [...new Set(t.fks.flatMap((f) => (f.combo ? [f.combo] : [])))];
  const uniqueSelf = new Set(t.fks.filter((f) => f.self && t.uniques.some((u) => f.cols.every((c) => u.cols.includes(c)) && u.cols.length === f.cols.length)));
  const byStage = [1, 2, 3].map((s) => t.cols.flatMap((c, i) => (!c.fk && c.stage === s ? [i] : [])));
  const derived = [...byStage[1], ...byStage[2]];

  const plain = (values: Value[], i: number, index: number) => {
    const c = t.cols[i];
    if (c.intKey) {
      values[i] = t.nextInt;
      return;
    }
    let v = c.nullRate > 0 && c.rng.chance(c.nullRate) ? null : c.gen({ values, index });
    if (v === null && !c.col.nullable) v = fallbackValue(c, ctx);
    values[i] = fitValue(c, v);
  };

  let exhausted: string | undefined;
  let failures = 0;
  let skippedRows = 0;
  while (t.rows.length < t.target) {
    const index = t.rows.length;
    const values: Value[] = new Array<Value>(t.cols.length).fill(null);
    let possible = true;
    for (const combo of combos) {
      const tuple = combo.sampler?.next();
      const allNullable = combo.fks.every((f) => f.nullable) && !(ctx.dialect === 'sqlserver' && ctx.format === 'sql');
      if (!tuple) {
        if (!allNullable) {
          possible = false;
          exhausted = `every combination of ${combo.fks.map((f) => f.parent.label).join(' × ')} is used`;
          break;
        }
        for (const f of combo.fks) copyParent(f, values, undefined);
        continue;
      }
      combo.fks.forEach((f, j) => copyParent(f, values, f.parent.rows[eligibleRows(f)[tuple[j]]]));
    }
    if (!possible) break;
    for (const fk of t.fks) {
      if (fk.self || fk.combo || fk.mode !== 'insert') continue;
      if (!assignFk(fk, values)) {
        possible = false;
        exhausted = `${fk.parent.label} has no rows to reference`;
        break;
      }
    }
    if (!possible) break;
    for (const stage of byStage) for (const i of stage) plain(values, i, index);
    for (const fk of t.fks) if (fk.self && fk.mode === 'insert') assignSelf(fk, values, uniqueSelf.has(fk), ctx);

    let { keys, violated } = check(t, values);
    for (let attempt = 0; violated.length && attempt < 12; attempt++) {
      const redo = new Set(violated.flatMap((u) => u.cols));
      for (const fk of t.fks) {
        if (fk.mode === 'insert' && !fk.combo && fk.cols.some((c) => redo.has(c))) {
          if (fk.self) assignSelf(fk, values, uniqueSelf.has(fk), ctx);
          else assignFk(fk, values);
        }
      }
      for (const i of redo) if (!t.cols[i].fk && !t.cols[i].intKey) plain(values, i, index);
      for (const i of derived) if (!redo.has(i)) plain(values, i, index);
      ({ keys, violated } = check(t, values));
    }
    for (let attempt = 0; violated.length && attempt < 6; attempt++) {
      for (const u of violated) uniquify(t, u, values, ctx);
      ({ keys, violated } = check(t, values));
    }
    if (violated.length) {
      skippedRows++;
      if (++failures > 50) {
        exhausted = `no more unique values for ${violated[0].cols.map((i) => t.cols[i].col.name).join(', ')}`;
        break;
      }
      continue;
    }
    failures = 0;
    t.uniques.forEach((u, k) => {
      if (keys[k] !== undefined) u.seen.add(keys[k] as string);
    });
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (typeof v === 'number' && v > t.cols[i].maxNum) t.cols[i].maxNum = v;
    }
    if (t.cols.some((c) => c.intKey)) t.nextInt++;
    t.rows.push(values);
    for (const fk of t.fks) if (fk.self && fk.parentCols.every((c) => values[c] !== null)) (fk.eligible ??= []).push(index);
  }
  if (t.rows.length < t.target) {
    ctx.warnings.push(`${t.label}: generated ${t.rows.length} of ${t.target} rows (${exhausted ?? `${skippedRows} rows hit unique constraints`}).`);
  }
}

function uniqueKey(u: Constraint, values: Value[]): string | undefined {
  const parts: string[] = [];
  for (const i of u.cols) {
    const v = values[i];
    if (v === null) return undefined; // NULLs never collide (SQL Server unique columns are kept non-null)
    parts.push(keyPart(v));
  }
  return parts.join('\u0001');
}

function keyPart(v: Value): string {
  return typeof v === 'string' ? foldKey(v) : JSON.stringify(v);
}

/** Case-, accent- and trailing-space-insensitive, like MySQL's and SQL Server's default collations. */
function foldKey(s: string): string {
  return asciiFold(s).toLowerCase().trimEnd();
}

/** Keys of the row for each unique constraint (undefined: not checked) and the constraints it violates. */
function check(t: Table, values: Value[]): { keys: (string | undefined)[]; violated: Constraint[] } {
  const keys = t.uniques.map((u) => (u.trusted ? undefined : uniqueKey(u, values)));
  return { keys, violated: t.uniques.filter((u, k) => keys[k] !== undefined && u.seen.has(keys[k] as string)) };
}

/**
 * Makes one plain column of a violated constraint distinct, always within the column's type: a `-2`
 * suffix (inside the local part of an e-mail, the path of a URL), the next integer… When the cheap
 * successor is taken or out of range, the column's whole domain is walked. A domain with no value
 * left gives NULL when the column allows it; otherwise the row stays in violation and is dropped
 * (the table then ends with fewer rows and a note).
 */
function uniquify(t: Table, u: Constraint, values: Value[], ctx: Ctx): void {
  const i = [...u.cols].reverse().find((c) => !t.cols[c].fk && !t.cols[c].intKey);
  if (i === undefined) return;
  const c = t.cols[i];
  const free = (x: Value): boolean => {
    const saved = values[i];
    values[i] = x;
    const key = uniqueKey(u, values);
    values[i] = saved;
    return key === undefined || !u.seen.has(key);
  };
  const next = successor(c, values[i]);
  if (next !== undefined && free(next)) {
    values[i] = next;
    return;
  }
  const domain = domainOf(c, ctx);
  if (!domain) {
    if (next !== undefined) values[i] = next; // still taken: the next attempt tries the next suffix
    return;
  }
  if (u.cols.length === 1) {
    // Positions before the cursor are taken for good (values are never released).
    for (; c.cursor < domain.size; c.cursor++) {
      const x = domain.at(c.cursor);
      if (free(x)) {
        values[i] = x;
        return;
      }
    }
  } else {
    for (let attempt = 0; attempt < 32; attempt++) {
      const x = domain.at(Math.floor(c.rng.next() * domain.size));
      if (free(x)) {
        values[i] = x;
        return;
      }
    }
  }
  if (c.nullOk) values[i] = null;
}

/** A different value close to `v` (same type, same range), or undefined when there is no cheap one. */
function successor(c: Col, v: Value): Value | undefined {
  if (typeof v === 'string') {
    if (c.lt.kind === 'enum') return undefined;
    const n = ++c.bump;
    const max = c.maxLen ?? Infinity;
    if (c.shape) return shaped(c.shape, v, max, c.shape === 'email' ? String(n) : `-${n}`) ?? (c.nullOk ? null : placeholder(c.shape, max, n));
    const suffix = `-${n}`;
    return suffix.length < max ? `${v.slice(0, max - suffix.length)}${suffix}` : undefined;
  }
  if (typeof v === 'number') {
    if (!c.bounds) return v + ++c.bump / 100;
    const n = Math.max(v, c.maxNum) + 1;
    return Number.isInteger(n) && n <= c.bounds.hi ? n : undefined;
  }
  if (v && typeof v === 'object') {
    if (v.k === 'dec' && !c.bounds) {
      const scale = v.v.includes('.') ? v.v.length - v.v.indexOf('.') - 1 : 0;
      return { k: 'dec', v: (Number(v.v) + ++c.bump / 10 ** scale).toFixed(scale) };
    }
    if (v.k === 'ts') return { ...v, ms: v.ms - ++c.bump * 60_000 };
  }
  return undefined;
}

const FIRST_DAY = Date.UTC(1900, 0, 1);
const LAST_DAY = Date.UTC(2099, 11, 31);

/**
 * Every value of the column's type that a seed may use, in a fixed order: integers from 1 up then
 * down from 0, decimals from 0 by their last digit, days from today backwards to 1900 then forward
 * to 2099, times of day by the second, enum values, booleans, and short strings (base-36 codes up to
 * the column length). Undefined for types without a practical enumeration (unbounded strings, uuids…).
 */
function domainOf(c: Col, ctx: Ctx): Domain | undefined {
  if (c.domain !== undefined) return c.domain ?? undefined;
  let d = exactDomain(c, ctx);
  if (!d && !c.lt.array && !c.shape && ['string', 'char', 'text', 'unknown'].includes(c.lt.kind) && c.maxLen !== undefined && c.lt.kind !== 'enum') {
    const max = Math.min(c.maxLen, 10);
    d = { size: Math.min(36 ** max, Number.MAX_SAFE_INTEGER) - 1, at: (k) => (k + 1).toString(36) };
  }
  c.domain = d ?? null;
  return d;
}

/** Domains that list exactly the values the type accepts (used to cap a table up front). */
function exactDomain(c: Col, ctx: Ctx): Domain | undefined {
  const { lt } = c;
  if (lt.array) return undefined;
  if (lt.kind === 'boolean') return { size: 2, at: (k) => k === 1 };
  if (lt.kind === 'enum') {
    const values = enumValues(c, ctx);
    return values.length ? { size: values.length, at: (k) => values[k] } : undefined;
  }
  if (c.bounds) {
    const { lo, hi, scale } = c.bounds;
    const unit = 10 ** scale;
    const top = Math.round(hi * unit);
    const bottom = Math.round(lo * unit);
    const start = Math.max(bottom, Math.min(scale ? 0 : 1, top));
    const up = top - start + 1;
    const size = Math.min(top - bottom + 1, Number.MAX_SAFE_INTEGER);
    const at = (k: number) => (k < up ? start + k : start - 1 - (k - up));
    return scale ? { size, at: (k) => ({ k: 'dec', v: (at(k) / unit).toFixed(scale) }) } : { size, at };
  }
  if (lt.kind === 'date') {
    const today = Math.floor(ctx.now / DAY) * DAY;
    const back = Math.round((today - FIRST_DAY) / DAY);
    const size = back + 1 + Math.max(0, Math.round((LAST_DAY - today) / DAY));
    return { size, at: (k) => ({ k: 'date', v: isoDate(k <= back ? today - k * DAY : today + (k - back) * DAY) }) };
  }
  if (lt.kind === 'time') return { size: 86_400, at: (k) => ({ k: 'time', v: isoTime(k * 1000) }) };
  return undefined;
}

/** Fills the foreign keys deferred to break cycles, now that every parent has its rows. */
function fillDeferred(order: Table[], ctx: Ctx): void {
  for (const t of order) {
    for (const fk of t.fks) {
      if (fk.mode !== 'update' && fk.mode !== 'direct') continue;
      const rows = eligibleRows(fk);
      const unique = t.uniques.some((u) => u.cols.length === fk.cols.length && fk.cols.every((c) => u.cols.includes(c)));
      const sampler = unique ? new Sampler([rows.length], t.rows.length, fk.rng) : undefined;
      // Distinct parent rows can still share a value when the referenced columns are not a key.
      const used = new Set<string>();
      const distinct = (): number | undefined => {
        for (let p = sampler?.next(); p !== undefined; p = sampler?.next()) {
          const key = fk.parentCols.map((c) => keyPart(fk.parent.rows[rows[p[0]]][c])).join('\u0001');
          if (used.has(key)) continue;
          used.add(key);
          return p[0];
        }
        return undefined;
      };
      let missing = 0;
      let repeated = 0;
      for (const values of t.rows) {
        if (!rows.length) {
          missing++;
          continue;
        }
        if (fk.nullable && fk.rng.chance(OPTIONAL_FK_NULL)) continue;
        const pick = sampler ? distinct() : pickIndex(fk, rows.length);
        if (pick === undefined) {
          if (!fk.nullable) {
            repeated++;
            copyParent(fk, values, fk.parent.rows[rows[pickIndex(fk, rows.length)]]);
          }
          continue;
        }
        copyParent(fk, values, fk.parent.rows[rows[pick]]);
      }
      if (missing && !fk.nullable) {
        ctx.warnings.push(`${t.label}.${fk.rel.fromColumns.join(', ')}: ${fk.parent.label} has no rows, so these NOT NULL references stay empty.`);
      }
      if (repeated) {
        ctx.warnings.push(`${t.label}.${fk.rel.fromColumns.join(', ')}: ${fk.parent.label} has too few distinct values for this unique reference; ${plural(repeated, 'value')} repeat.`);
      }
    }
  }
}

/** Value for a NOT NULL column whose generator produced NULL (e.g. a reference to an unseeded table). */
function fallbackValue(c: Col, ctx: Ctx): Value {
  switch (c.lt.kind) {
    case 'smallint':
    case 'integer':
    case 'bigint': {
      const n = c.rng.int(1, 100);
      return c.bounds ? Math.min(c.bounds.hi, Math.max(c.bounds.lo, n)) : n;
    }
    case 'float':
    case 'double':
      return 1;
    case 'decimal':
      return { k: 'dec', v: c.bounds ? Math.min(1, c.bounds.hi).toFixed(c.bounds.scale) : '1' };
    case 'boolean':
      return false;
    case 'uuid':
      return c.rng.uuid();
    case 'date':
      return { k: 'date', v: isoDate(ctx.now) };
    case 'time':
      return { k: 'time', v: '12:00:00' };
    case 'datetime':
    case 'timestamptz':
      return { k: 'ts', ms: ctx.now, tz: c.lt.kind === 'timestamptz' };
    case 'json':
      return { k: 'json', v: {} };
    case 'enum':
      return enumValues(c, ctx)[0] ?? 'n/a';
    default:
      return fitValue(c, 'n/a');
  }
}

/** Cuts strings to the column length, at a word boundary when one is close. */
function fit(v: Value, max: number): Value {
  if (typeof v !== 'string' || v.length <= max) return v;
  const cut = v.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() || cut;
}

/**
 * A generated value cut to the column length. E-mail addresses, URLs and host names lose characters
 * of their local part, path or first label, never of their domain: cutting `x@example.com` to
 * `x@example.co` would name a real domain. When even a short reserved form (`a@x.test`,
 * `https://x.test/`, `a.test`) does not fit, the value is NULL, or a placeholder without any domain.
 */
function fitValue(c: Col, v: Value): Value {
  if (typeof v !== 'string' || c.maxLen === undefined || v.length <= c.maxLen) return v;
  if (!c.shape) return fit(v, c.maxLen);
  return shaped(c.shape, v, c.maxLen, '') ?? (c.nullOk ? null : placeholder(c.shape, c.maxLen));
}

/** Reserved names (RFC 2606, RFC 6761) short enough for narrow columns. */
const SHORT_EMAIL_DOMAIN = 'x.test';
const SHORT_ORIGIN = 'https://x.test';
const SHORT_HOST_DOMAIN = 'test';

/**
 * `v` (an e-mail address, URL or host name) within `max` characters with `suffix` added to its
 * local part, path or first label; its domain is kept, or replaced by a shorter reserved one.
 */
function shaped(shape: Shape, v: string, max: number, suffix: string): string | undefined {
  if (shape === 'email') {
    const at = v.lastIndexOf('@');
    const local = at > 0 ? v.slice(0, at) : v;
    const domain = at > 0 ? v.slice(at + 1) : 'example.com';
    for (const d of [domain, SHORT_EMAIL_DOMAIN]) {
      const room = max - d.length - 1 - suffix.length;
      if (room < 0) continue;
      const head = local.slice(0, room).replace(/\.+$/, '');
      if (head || suffix) return `${head}${suffix}@${d}`;
    }
    return undefined;
  }
  if (shape === 'url') {
    const m = /^([a-z][a-z0-9+.-]*:\/\/[^/]*)\/?(.*)$/i.exec(v);
    const path = m ? m[2] : '';
    for (const origin of [m ? m[1] : 'https://example.com', SHORT_ORIGIN]) {
      const room = max - origin.length - 1 - suffix.length;
      if (room >= 0) return `${origin}/${path.slice(0, room)}${suffix}`;
    }
    return undefined;
  }
  const dot = v.indexOf('.');
  const label = dot > 0 ? v.slice(0, dot) : v;
  for (const d of [dot > 0 ? v.slice(dot + 1) : 'example.com', SHORT_HOST_DOMAIN]) {
    const room = max - d.length - 1 - suffix.length;
    if (room < 0) continue;
    const head = label.slice(0, room).replace(/-+$/, '');
    if (head || suffix) return `${head}${head ? suffix : suffix.replace(/^-/, '')}.${d}`;
  }
  return undefined;
}

/** A NOT NULL value too narrow for any reserved e-mail / URL / host: nothing that could reach anyone. */
function placeholder(shape: Shape, max: number, n?: number): string {
  const id = n === undefined ? '' : n.toString(36);
  const text = shape === 'url' ? `/${id}` : id || 'n/a';
  return text.slice(0, max);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Value heuristics
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface GenPlan {
  gen: Gen;
  stage?: 1 | 2 | 3;
  nullRate?: number;
  /** The values are e-mail addresses, URLs or host names (see `fitValue`). */
  shape?: Shape;
}

const PERSON_TABLES = /^(users?|people|persons?|customers?|members?|employees?|authors?|contacts?|students?|teachers?|patients?|profiles?|admins?|staff|clients?|drivers?|guests?|players?|owners?)$/;
const COMPANY_TABLES = /^(compan(y|ies)|organi[sz]ations?|orgs?|accounts?|teams?|tenants?|vendors?|suppliers?|brands?|workspaces?|businesses|business|merchants?|partners?|stores?|shops?)$/;
const PRODUCT_TABLES = /^(products?|items?|goods|skus?|variants?|articles?|listings?|offers?|plans?|services?|courses?)$/;
const TAG_TABLES = /^(categor(y|ies)|tags?|labels?|genres?|topics?|groups?|departments?|channels?|collections?)$/;
const ADDRESS_HINT = /^(city|town|zip|zipcode|postal_code|postcode|address|street|country|address_line1|line1)$/;

function valueGen(t: Table, c: Col, ctx: Ctx): GenPlan {
  const { lt } = c;
  const r = c.rng;
  const tk = c.tokens;
  const key = tk.join('_');
  const has = (...ws: string[]) => ws.some((w) => tk.includes(w));
  const tableWord = (words(t.entity.name).pop() ?? t.entity.name).toLowerCase();
  const nullable = c.col.nullable;
  const val = (f: () => Value): Gen => () => f();

  if (c.intKey) return { gen: () => t.nextInt };

  // Lists that are not references: a few scalar values of the element type.
  if (lt.array) {
    const element: Col = { ...c, lt: { ...lt, array: false } };
    const inner = valueGen(t, element, ctx);
    const tags = has('tags', 'tag', 'labels', 'keywords', 'categories', 'topics');
    return {
      gen: (row) => {
        const n = r.int(0, 3);
        const items: Value[] = [];
        const seen = new Set<string>();
        for (let i = 0; i < n * 3 && items.length < n; i++) {
          const v = tags && (lt.kind === 'string' || lt.kind === 'text') ? r.pick(W.TAG_WORDS) : inner.gen(row);
          const k = JSON.stringify(v);
          if (!seen.has(k)) {
            seen.add(k);
            items.push(v);
          }
        }
        return { k: 'arr', items };
      },
      stage: inner.stage,
    };
  }

  switch (lt.kind) {
    case 'enum': {
      const values = enumValues(c, ctx);
      if (values.length) {
        const def = defaultWord(c.col);
        return { gen: val(() => (def && values.includes(def) && r.chance(0.4) ? def : r.pick(values))) };
      }
      ctx.warnings.push(`${t.label}.${c.col.name}: enum values are unknown; using generic words.`);
      return textGen(t, c, tableWord, key, has);
    }
    case 'boolean':
      return { gen: val(() => r.chance(trueRate(tk, c.col.default))) };
    case 'smallint':
    case 'integer':
    case 'bigint':
      return integerGen(c, ctx, tk, key, has);
    case 'float':
    case 'double':
    case 'decimal':
      return decimalGen(c, key, has);
    case 'date':
    case 'datetime':
    case 'timestamptz':
    case 'time':
      return timeGen(t, c, ctx, tk, has, nullable);
    case 'interval':
      return { gen: val(() => ({ k: 'ivl', seconds: r.int(1, 48) * 900 })) };
    case 'uuid':
      return { gen: val(() => r.uuid()) };
    case 'objectid':
      return { gen: val(() => r.hex(24)) };
    case 'json':
      return { gen: val(() => ({ k: 'json', v: jsonValue(r, has) })) };
    case 'binary': {
      const n = Math.min(lt.length ?? 16, 16);
      return { gen: val(() => ({ k: 'bin', hex: r.hex(n * 2) })) };
    }
    case 'unknown': {
      const raw = lt.raw.toLowerCase();
      if (/range$/.test(raw)) return { gen: val(() => `[${r.int(1, 50)},${r.int(51, 100)})`) };
      if (/^point$/.test(raw)) return { gen: val(() => `(${r.int(-180, 180)},${r.int(-90, 90)})`) };
      if (!raw.trim() && /(^|_)id$/.test(key)) return { gen: val(() => r.int(1, 1000)) };
      if (raw.trim() && !nullable) ctx.warnings.push(`${t.label}.${c.col.name}: type '${lt.raw}' is not recognised; text values may need adjusting.`);
      return textGen(t, c, tableWord, key, has);
    }
    default:
      return textGen(t, c, tableWord, key, has);
  }
}

function enumValues(c: Col, ctx: Ctx): string[] {
  if (c.lt.enumId) {
    const e = ctx.model.enums.find((x) => x.id === c.lt.enumId);
    if (e?.values.length) return e.values;
  }
  const inline = /^\s*(?:enum|set)\s*\(([\s\S]*)\)\s*$/i.exec(c.col.type);
  if (!inline) return [];
  return [...inline[1].matchAll(/'((?:[^']|'')*)'|"((?:[^"]|"")*)"/g)].map((m) => (m[1] ?? m[2].replace(/""/g, '"')).replace(/''/g, "'"));
}

/** Plain word default (`'pending'::character varying`, `"free"`, `draft`), or undefined. */
function defaultWord(col: Column): string | undefined {
  const d = col.default?.trim();
  if (!d) return undefined;
  const m = /^(?:'([^']*)'|"([^"]*)"|([A-Za-z][\w-]*))(?:::[\w\s"]+)?$/.exec(d);
  const v = m?.[1] ?? m?.[2] ?? m?.[3];
  return v && !/^(null|true|false|current_\w+|now)$/i.test(v) ? v : undefined;
}

function trueRate(tk: string[], def: string | undefined): number {
  const name = tk.join('_');
  if (/(^|_)(admin|staff|superuser|deleted|archived|banned|blocked|locked|suspended|private|featured|test|spam|flagged|hidden|disabled|draft|sandbox|internal)$/.test(name)) return 0.1;
  if (/(^|_)(active|enabled|verified|published|visible|confirmed|approved|available|in_stock|subscribed|accepted|valid|public|opted_in|consent|paid|completed)$/.test(name)) return 0.8;
  if (tk[0] === 'has') return 0.5;
  if (def && /^(true|1|'t'|b'1')$/i.test(def.trim())) return 0.8;
  if (def && /^(false|0|'f'|b'0')$/i.test(def.trim())) return 0.2;
  return 0.5;
}

function integerGen(c: Col, ctx: Ctx, tk: string[], key: string, has: (...ws: string[]) => boolean): GenPlan {
  const r = c.rng;
  // The column's type bounds every value (tinyint counts stay under 128, unsigned ones above -1).
  const [min, max] = c.bounds ? [c.bounds.lo, c.bounds.hi] : intRange(c.col, c.lt);
  const range = (from: number, to: number, skew = 1): GenPlan => {
    const lo = Math.max(min, Math.min(from, max));
    const hi = Math.max(lo, Math.min(to, max));
    return { gen: () => lo + Math.floor(r.next() ** skew * (hi - lo + 1)) };
  };
  if ((tk[0] === 'is' || tk[0] === 'has') && min <= 0) return { gen: () => (r.chance(trueRate(tk, c.col.default)) ? 1 : 0) };
  if (has('cents')) return range(99, 99_999, 2);
  if (has('price', 'amount', 'total', 'cost', 'subtotal', 'balance', 'fee', 'revenue', 'budget')) return range(1, 5000, 2);
  if (has('salary')) return range(30_000, 200_000);
  if (has('quantity', 'qty')) return range(1, 10, 2);
  if (has('stock', 'inventory')) return range(0, 500);
  if (has('count', 'views', 'likes', 'clicks', 'visits', 'downloads', 'followers', 'votes', 'shares')) return range(0, 1000, 3);
  if (has('rating', 'stars')) return range(1, 5);
  if (has('score', 'percent', 'percentage', 'progress')) return range(0, 100);
  if (has('age')) return range(18, 80);
  if (has('year')) return range(new Date(ctx.now).getUTCFullYear() - 30, new Date(ctx.now).getUTCFullYear());
  if (has('month')) return range(1, 12);
  if (has('day')) return range(1, 28);
  if (has('hour')) return range(0, 23);
  if (has('minute')) return range(0, 59);
  if (/^(position|sort|sort_order|display_order|order|ordering|rank|sequence|seq|idx|index|priority)$/.test(key)) return { gen: (row) => Math.max(min, Math.min(max, row.index + 1)) };
  if (has('seconds', 'secs', 'duration')) return range(30, 7200);
  if (has('minutes', 'mins')) return range(5, 240);
  if (has('ms', 'millis', 'milliseconds', 'latency')) return range(10, 5000, 2);
  if (has('width', 'height')) return range(100, 2000);
  if (has('size', 'bytes', 'filesize')) return range(1000, 5_000_000, 2);
  if (has('version', 'revision')) return range(0, 5);
  if (has('port')) return range(1024, 65_535);
  if (has('level', 'tier')) return range(1, 5);
  if (has('lat', 'latitude', 'lng', 'lon', 'longitude')) return range(-90, 90);
  return c.lt.kind === 'smallint' ? range(1, 100) : range(1, 1000);
}

function decimalGen(c: Col, key: string, has: (...ws: string[]) => boolean): GenPlan {
  const r = c.rng;
  const { precision, kind } = c.lt;
  // `numeric(10)` has scale 0; an unsized decimal gets cents.
  let scale = c.lt.scale ?? (precision !== undefined ? 0 : 2);
  // A declared precision fixes the scale (`numeric(9)` holds integers): values must not round onto each other.
  const free = (s: number) => (precision !== undefined ? scale : (c.lt.scale ?? s));
  let lo = 0;
  let hi = 1000;
  let skew = 1;
  if (has('lat', 'latitude')) [lo, hi, scale] = [-90, 90, free(6)];
  else if (has('lng', 'lon', 'longitude')) [lo, hi, scale] = [-180, 180, free(6)];
  else if (has('salary')) [lo, hi] = [30_000, 200_000];
  else if (has('tax', 'discount', 'percent', 'percentage')) [lo, hi] = [0, 30];
  else if (has('price', 'amount', 'total', 'cost', 'subtotal', 'balance', 'fee', 'revenue', 'budget', 'value')) [lo, hi, skew] = [1, 1000, 2];
  else if (has('rating', 'stars')) [lo, hi, scale] = [1, 5, free(1)];
  else if (has('score')) [lo, hi] = [0, 100];
  else if (has('rate', 'ratio', 'probability', 'share', 'fraction')) [lo, hi, scale] = [0, 1, free(4)];
  else if (has('weight', 'height', 'width', 'length', 'depth', 'distance', 'size')) [lo, hi] = [0.1, 100];
  else if (key === 'x' || key === 'y' || key === 'z') [lo, hi] = [-100, 100];
  if (precision !== undefined) {
    const limit = 10 ** Math.max(0, precision - scale) - 10 ** -scale;
    hi = Math.min(hi, limit);
    lo = Math.max(lo, -limit);
    if (lo > hi) lo = 0;
  }
  return {
    gen: () => {
      const x = lo + r.next() ** skew * (hi - lo);
      const fixed = Math.min(hi, Math.max(lo, Number(x.toFixed(scale)))).toFixed(scale);
      return kind === 'decimal' ? { k: 'dec', v: fixed } : Number(fixed);
    },
  };
}

function timeGen(t: Table, c: Col, ctx: Ctx, tk: string[], has: (...ws: string[]) => boolean, nullable: boolean): GenPlan {
  const r = c.rng;
  const now = ctx.now;
  const kind = c.lt.kind;
  const wrap = (ms: number): Value => {
    const s = Math.floor(ms / 1000) * 1000;
    if (kind === 'date') return { k: 'date', v: isoDate(s) };
    if (kind === 'time') return { k: 'time', v: isoTime(s) };
    return { k: 'ts', ms: s, tz: kind === 'timestamptz' };
  };
  const msOf = (v: Value | undefined): number | undefined => {
    if (v && typeof v === 'object' && v.k === 'ts') return v.ms;
    if (v && typeof v === 'object' && v.k === 'date') return Date.parse(`${v.v}T00:00:00Z`);
    return undefined;
  };
  const roleValue = (role: Role, row: Row) => {
    const i = t.roles[role];
    return i === undefined || t.cols[i] === c ? undefined : msOf(row.values[i]);
  };
  const past = (from = now - 2 * YEAR) => from + r.next() * (now - from);
  const name = tk.join('_');

  if (kind === 'time') return { gen: () => ({ k: 'time', v: `${pad(r.int(8, 19))}:${pad(r.pick([0, 15, 30, 45]))}:00` }) };
  if (/^(created|inserted|registered|joined|signed_up|date_created)(_|$)/.test(name)) return { gen: () => wrap(past()) };
  if (/^(updated|modified|changed|last_modified|date_updated)(_|$)/.test(name)) {
    return { gen: (row) => wrap(past(roleValue('created', row))), stage: 2 };
  }
  if (has('deleted', 'removed', 'archived', 'cancelled', 'canceled', 'discarded', 'banned', 'revoked')) {
    return { gen: (row) => wrap(past(roleValue('created', row))), stage: 2, nullRate: 0.9 };
  }
  if (has('birth', 'birthday', 'dob', 'born', 'birthdate')) return { gen: () => wrap(now - (18 + r.next() * 57) * YEAR) };
  if (has('expires', 'expiry', 'expiration', 'due', 'deadline', 'until', 'renews')) return { gen: () => wrap(now + r.next() * YEAR) };
  if (has('end', 'ends', 'ended', 'finish', 'finished', 'closes', 'stop')) {
    return {
      gen: (row) => {
        const start = roleValue('start', row);
        return wrap(start !== undefined ? start + (1 + r.next() * 24 * 14) * 3_600_000 : now - 180 * DAY + r.next() * YEAR);
      },
      stage: 2,
    };
  }
  if (has('start', 'starts', 'started', 'begin', 'begins', 'opens', 'scheduled', 'event', 'appointment')) return { gen: () => wrap(now - 180 * DAY + r.next() * YEAR) };
  if (has('published', 'confirmed', 'verified', 'login', 'sign', 'seen', 'completed', 'paid', 'shipped', 'delivered', 'sent', 'read', 'accepted', 'approved', 'processed', 'last')) {
    return { gen: (row) => wrap(past(roleValue('created', row))), stage: 2, nullRate: nullable ? 0.2 : 0 };
  }
  return { gen: () => wrap(past()) };
}

function jsonValue(r: Rng, has: (...ws: string[]) => boolean): unknown {
  if (has('settings', 'preferences', 'prefs', 'config', 'configuration', 'options')) {
    return { theme: r.pick(['light', 'dark', 'system']), notifications: r.chance(0.7), language: r.pick(W.LANGUAGES) };
  }
  if (has('tags', 'labels', 'keywords')) return [...new Set([r.pick(W.TAG_WORDS), r.pick(W.TAG_WORDS)])];
  if (has('address', 'location')) return { city: r.pick(W.CITIES), country: r.pick(W.COUNTRIES)[1] };
  if (has('metadata', 'meta', 'data', 'attributes', 'properties', 'extra', 'payload', 'context', 'details')) {
    return r.chance(0.4) ? {} : { source: r.pick(['web', 'mobile', 'api', 'import']), version: r.int(1, 3) };
  }
  return r.chance(0.5) ? {} : { note: r.pick(W.LOREM) };
}

/** Strings and anything without a better rule. */
function textGen(t: Table, c: Col, tableWord: string, key: string, has: (...ws: string[]) => boolean): GenPlan {
  const r = c.rng;
  const tk = c.tokens;
  const isText = c.lt.kind === 'text';
  const limit = c.maxLen;
  const roleText = (role: Role, row: Row): string | undefined => {
    const i = t.roles[role];
    const v = i === undefined || t.cols[i] === c ? undefined : row.values[i];
    return typeof v === 'string' ? v : undefined;
  };
  const personTable = PERSON_TABLES.test(tableWord);
  const full = t.roles.full;
  const fullIsPerson = full !== undefined && (personTable || /^(full_name|fullname|display_name)$/.test(t.cols[full].tokens.join('_')));
  /** First and last name of the row: its name columns when it has some, else random. */
  const person = (row: Row): string[] => {
    const first = roleText('first', row);
    const lastName = roleText('last', row);
    if (first === undefined && lastName === undefined && fullIsPerson) {
      const parts = (roleText('full', row) ?? '').split(' ');
      if (parts.length > 1) return [parts[0], parts.slice(1).join(' ')];
    }
    return [first ?? r.pick(W.FIRST_NAMES), lastName ?? r.pick(W.LAST_NAMES)];
  };
  const choose = (list: readonly string[]): GenPlan => {
    const def = defaultWord(c.col);
    return { gen: () => (def && r.chance(0.4) ? def : r.pick(list)) };
  };
  const code = (prefix: string, digits: number) => `${prefix}-${String(r.int(0, 10 ** digits - 1)).padStart(digits, '0')}`;
  const last = tk[tk.length - 1] ?? '';

  /** Links under example.com: `https://example.com/<table or images>/<row>[.png]`. */
  const urlPlan = (): GenPlan => {
    const image = has('avatar', 'image', 'photo', 'picture', 'thumbnail', 'logo', 'icon', 'cover', 'banner');
    const folder = image ? `${slugify(tk.find((w) => w !== 'url' && w !== 'uri') ?? 'image', '-')}s` : slugify(t.entity.name, '-') || 'pages';
    return { gen: (row) => `https://example.com/${folder}/${row.index + 1}${image ? `.${r.pick(['png', 'jpg'])}` : ''}`, shape: 'url' };
  };
  const hostPlan = (): GenPlan => ({ gen: () => `${r.pick(W.TAG_WORDS)}.example.com`, shape: 'host' });
  const rawType = (/^[a-z0-9]+/i.exec(c.col.type.trim())?.[0] ?? '').toLowerCase();

  if (has('password', 'passwd', 'pwd')) return { gen: () => 'not-a-real-password-hash' };
  if (has('token', 'secret', 'salt', 'nonce', 'otp', 'digest', 'signature') || /api_?key|private_key|access_key/.test(key)) {
    return { gen: () => `fake_${last || 'token'}_${r.hex(24)}` };
  }
  // Network names and addresses before the e-mail and postal rules: `ip_address`, `mac_address`,
  // `email_domain` and `website_address` are not e-mails or streets (PostgreSQL inet rejects a street),
  // while `ip_country` stays a country. Documentation ranges only (RFC 5737, RFC 3849, RFC 7042).
  if (rawType === 'cidr') return { gen: () => `${r.pick(W.IP_PREFIXES)}.0/24` };
  if (rawType === 'macaddr' || rawType === 'macaddr8' || /^(?:mac|mac_addr(?:ess)?|.+_mac|.+_mac_addr(?:ess)?)$/.test(key)) return { gen: () => `00:00:5e:00:53:${r.hex(2)}` };
  if (has('ipv6')) return { gen: () => `2001:db8::${r.hex(4).replace(/^0+(?=.)/, '')}` };
  if (rawType === 'inet' || /(?:^|_)(?:ip|ipv4)$/.test(key) || /(?:^|_)ip_?addr(?:ess)?(?:_|$)/.test(key)) return { gen: () => `${r.pick(W.IP_PREFIXES)}.${r.int(1, 254)}` };
  if (/(?:^|_)(?:domain|hostname|host|fqdn)$/.test(key)) return hostPlan();
  if (/(?:^|_)(?:url|uri|href|link|website|homepage|web_address|website_address)$/.test(key)) return urlPlan();
  if (has('email', 'mail')) {
    return {
      gen: (row) => {
        const [first, lastName] = person(row);
        const local = `${slugify(first, '')}.${slugify(lastName, '')}`.replace(/^\.|\.$/g, '') || 'user';
        return `${local}${r.chance(0.5) ? r.int(1, 99) : ''}@${r.pick(W.EMAIL_DOMAINS)}`;
      },
      stage: 3,
      shape: 'email',
    };
  }
  if (/^(first_?name|firstname|given_name|fname|forename|middle_name)$/.test(key)) return { gen: () => r.pick(W.FIRST_NAMES), nullRate: key === 'middle_name' ? 0.6 : undefined };
  if (/^(last_?name|lastname|surname|family_name|lname)$/.test(key)) return { gen: () => r.pick(W.LAST_NAMES) };
  if (/^(username|user_name|login|handle|nickname|nick|screen_name|account_name)$/.test(key)) {
    return {
      gen: (row) => {
        const [first, lastName] = person(row);
        return `${slugify(first, '')}${r.chance(0.5) ? '_' : ''}${slugify(lastName, '').slice(0, r.int(1, 8))}${r.chance(0.6) ? r.int(1, 999) : ''}`;
      },
      stage: 3,
    };
  }
  if (/^(full_name|fullname|display_name|contact_name|customer_name|author_name|billing_name|shipping_name|recipient|recipient_name|owner_name|author|person)$/.test(key) || (key === 'name' && personTable)) {
    return { gen: (row) => person(row).join(' '), stage: 2 };
  }
  if (/^(company|company_name|organization|organisation|organization_name|org_name|employer|business_name|vendor|supplier|brand)$/.test(key) || (key === 'name' && COMPANY_TABLES.test(tableWord))) {
    return { gen: () => `${r.pick(W.COMPANY_WORDS)} ${r.pick(W.COMPANY_SUFFIXES)}` };
  }
  if (/^(job_title|occupation|job|position|designation)$/.test(key)) return { gen: () => r.pick(W.JOB_TITLES) };
  if (has('city', 'town')) return { gen: () => r.pick(W.CITIES) };
  if (has('country')) {
    const len = limit;
    if (has('code', 'iso', 'iso2', 'iso3') || (len !== undefined && len <= 3)) return { gen: () => r.pick(W.COUNTRIES)[len === 3 || has('iso3') ? 2 : 1] };
    return { gen: () => r.pick(W.COUNTRIES)[0] };
  }
  if (has('province', 'region', 'county') || (has('state') && t.cols.some((o) => ADDRESS_HINT.test(o.tokens.join('_'))))) return { gen: () => r.pick(W.STATES) };
  if (has('zip', 'zipcode', 'postal', 'postcode')) return { gen: () => String(r.int(10_000, 99_999)) };
  if (/^(address_line2|address2|line2|apartment|suite|unit)$/.test(key)) return { gen: () => `Apt ${r.int(1, 40)}`, nullRate: 0.6 };
  if (has('address', 'street') || key === 'line1' || key === 'address_line1') {
    return { gen: () => `${r.int(1, 9999)} ${r.pick(W.STREETS)} ${r.pick(W.STREET_SUFFIXES)}` };
  }
  if (has('phone', 'mobile', 'telephone', 'tel', 'fax', 'cell')) return { gen: () => `+1-${r.int(201, 989)}-555-01${pad(r.int(0, 99))}` };
  if (has('ip', 'ipv4')) return { gen: () => `${r.pick(W.IP_PREFIXES)}.${r.int(1, 254)}` };
  if (has('url', 'uri', 'website', 'homepage', 'link', 'href', 'site', 'avatar', 'image', 'photo', 'picture', 'thumbnail', 'logo', 'icon', 'cover', 'banner')) {
    return urlPlan();
  }
  if (has('color', 'colour') || key === 'hex') return { gen: () => `#${r.hex(6)}` };
  if (has('currency')) return { gen: () => r.pick(W.CURRENCIES) };
  if (has('locale')) return { gen: () => r.pick(W.LOCALES) };
  if (has('language', 'lang')) return { gen: () => r.pick(W.LANGUAGES) };
  if (has('timezone', 'tz') || key === 'time_zone') return { gen: () => r.pick(W.TIMEZONES) };
  if (has('mime') || /^(content_type|media_type|file_type)$/.test(key)) return { gen: () => r.pick(W.MIME_TYPES) };
  if (/^(file_?name|filename|original_filename|path|file_path|filepath|storage_key|object_key)$/.test(key)) {
    return {
      gen: () => {
        const mime = r.pick(W.MIME_TYPES);
        const file = `${r.pick(W.TAG_WORDS)}-${r.int(1, 999)}.${W.FILE_EXTENSIONS[mime]}`;
        return has('path', 'key') ? `uploads/${r.int(2020, 2026)}/${file}` : file;
      },
    };
  }
  if (/^(user_agent|useragent|ua)$/.test(key)) return { gen: () => r.pick(W.USER_AGENTS) };
  if (has('domain', 'hostname', 'host')) return hostPlan();
  if (has('version')) return { gen: () => `${r.int(0, 3)}.${r.int(0, 20)}.${r.int(0, 30)}` };
  if (has('uuid', 'guid') || (c.col.primaryKey && /^_?id$/.test(key))) {
    const len = limit;
    return { gen: () => (len === undefined || len >= 36 ? r.uuid() : r.hex(Math.min(len, 24))) };
  }
  if (has('isbn', 'isbn13', 'ean', 'upc', 'gtin')) {
    const digits = Math.min(limit ?? 13, has('upc') ? 12 : has('gtin') ? 14 : 13);
    return { gen: () => `${digits === 13 && has('isbn', 'isbn13') ? '978' : ''}${digitString(r, digits)}`.slice(0, digits) };
  }
  if (has('sku', 'barcode', 'serial', 'code', 'reference', 'ref', 'number', 'confirmation', 'tracking') && !has('phone')) {
    const prefix = has('sku') ? 'SKU' : has('order') ? 'ORD' : has('invoice') ? 'INV' : asciiFold(tableWord).replace(/[^a-z]/g, '').slice(0, 3).toUpperCase() || 'REF';
    // Short code columns (`char(3)`): random upper-case letters fill the space better than a cut prefix.
    if (limit !== undefined && limit < prefix.length + 5) return { gen: () => upperCode(r, Math.min(limit, 12)) };
    return { gen: () => code(prefix, 6) };
  }
  if (has('title', 'headline', 'subject', 'heading', 'caption') || (key === 'name' && /^(posts?|articles?|pages?|books?|movies?|songs?|albums?|events?|projects?|tasks?|issues?|tickets?|lessons?|chapters?|courses?)$/.test(tableWord))) {
    return { gen: () => titleCase(sentence(r, 3, 7, false)) };
  }
  if (has('slug', 'permalink')) {
    return {
      gen: (row) => {
        const base = roleText('title', row) ?? roleText('full', row) ?? sentence(r, 2, 4, false);
        return slugify(base, '-') || `item-${row.index + 1}`;
      },
      stage: 3,
    };
  }
  if (has('body', 'content', 'text', 'markdown', 'html')) {
    return { gen: () => (isText ? paragraphs(r, r.int(1, 3)) : paragraph(r, 1, limit)) };
  }
  if (has('description', 'bio', 'about', 'summary', 'notes', 'note', 'comment', 'message', 'excerpt', 'details', 'review', 'remarks', 'instructions', 'abstract', 'reason', 'feedback')) {
    return { gen: () => paragraph(r, isText ? r.int(1, 3) : 1, limit) };
  }
  if (has('status', 'state')) return choose(/^(orders?|payments?|invoices?|shipments?|transactions?|purchases?|refunds?)$/.test(tableWord) ? W.ORDER_STATUS_WORDS : W.STATUS_WORDS);
  if (has('role')) return choose(W.ROLE_WORDS);
  if (has('priority', 'severity')) return choose(W.PRIORITY_WORDS);
  if (has('plan', 'subscription', 'tier')) return choose(W.PLAN_WORDS);
  if (has('gender', 'sex')) return choose(W.GENDER_WORDS);
  if (has('level')) return choose(['beginner', 'intermediate', 'advanced']);
  if (has('type', 'kind', 'category', 'variant', 'mode', 'channel', 'source', 'provider', 'method')) return choose(W.TYPE_WORDS);
  if (has('tags', 'keywords', 'labels')) return { gen: () => [...new Set([r.pick(W.TAG_WORDS), r.pick(W.TAG_WORDS), r.pick(W.TAG_WORDS)])].join(',') };
  if (key === 'name' || last === 'name' || key === 'label') {
    if (PRODUCT_TABLES.test(tableWord)) return { gen: () => `${r.pick(W.PRODUCT_ADJECTIVES)} ${r.pick(W.PRODUCT_NOUNS)}` };
    if (/^departments?$/.test(tableWord)) return { gen: () => r.pick(W.DEPARTMENTS) };
    if (TAG_TABLES.test(tableWord)) return { gen: () => capitalizeWord(r.pick(W.TAG_WORDS)) };
    if (/^(cit(y|ies)|towns?)$/.test(tableWord)) return { gen: () => r.pick(W.CITIES) };
    if (/^(countr(y|ies))$/.test(tableWord)) return { gen: () => r.pick(W.COUNTRIES)[0] };
    return { gen: () => `${r.pick(W.PRODUCT_ADJECTIVES)} ${capitalizeWord(r.pick(W.TAG_WORDS))}` };
  }
  if (isText) return { gen: () => paragraph(r, r.int(1, 2), limit) };
  const len = limit;
  if (len !== undefined && (len <= 4 || (c.lt.kind === 'char' && len <= 16))) return { gen: () => upperCode(r, len) };
  return { gen: () => sentence(r, 2, 3, false) };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Text helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

function sentence(r: Rng, min: number, max: number, period = true): string {
  const n = r.int(min, max);
  const ws: string[] = [];
  for (let i = 0; i < n; i++) ws.push(r.pick(W.LOREM));
  const s = ws.join(' ');
  return period ? `${capitalizeWord(s)}.` : s;
}

function paragraph(r: Rng, sentences: number, limit?: number): string {
  const out: string[] = [];
  for (let i = 0; i < sentences; i++) out.push(sentence(r, 5, 12));
  const text = out.join(' ');
  return limit !== undefined && text.length > limit ? (fit(text, limit) as string) : text;
}

function paragraphs(r: Rng, n: number): string {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(paragraph(r, r.int(2, 4)));
  return out.join('\n\n');
}

function digitString(r: Rng, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += String(r.int(0, 9));
  return s;
}

/** `KXQ` (letters only up to 3 characters, like country or warehouse codes), `Q7KX2M` beyond. */
function upperCode(r: Rng, n: number): string {
  const chars = n <= 3 ? 'ABCDEFGHIJKLMNOPQRSTUVWXYZ' : 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < n; i++) s += chars[Math.floor(r.next() * chars.length)];
  return s;
}

function capitalizeWord(s: string): string {
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}

function titleCase(s: string): string {
  return s
    .split(' ')
    .map((w, i) => (i === 0 || w.length > 3 ? capitalizeWord(w) : w))
    .join(' ');
}

const FOLD: Record<string, string> = { ø: 'o', Ø: 'O', æ: 'ae', Æ: 'AE', ß: 'ss', ł: 'l', Ł: 'L', đ: 'd', Đ: 'D', þ: 'th', œ: 'oe', Œ: 'OE' };

function asciiFold(s: string): string {
  if (!/[^\u0000-\u007f]/.test(s)) return s;
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[øØæÆßłŁđĐþœŒ]/g, (ch) => FOLD[ch] ?? ch);
}

/** `Søren O'Brien` → `soren-obrien` (separator `-`), `sorenobrien` (separator ''). */
function slugify(s: string, sep: string): string {
  const base = asciiFold(s)
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return base.split(' ').filter(Boolean).join(sep).slice(0, 80).replace(/-+$/, '');
}

function pad(n: number, w = 2): string {
  return String(n).padStart(w, '0');
}

function isoDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function isoTime(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// JSON output
// ─────────────────────────────────────────────────────────────────────────────────────────────

function toJson(v: Value): unknown {
  if (v === null || typeof v !== 'object') return v;
  switch (v.k) {
    case 'dec':
      return Number(v.v);
    case 'date':
    case 'time':
      return v.v;
    case 'ts':
      return v.tz ? new Date(v.ms).toISOString() : `${isoDate(v.ms)}T${isoTime(v.ms)}`;
    case 'json':
      return v.v;
    case 'bin':
      return v.hex;
    case 'arr':
      return v.items.map(toJson);
    case 'ivl':
      return durationText(v.seconds);
  }
}

/**
 * `{ "<table>": [ {column: value, …}, … ] }`, written row by row: the same text as
 * `JSON.stringify(document, null, 2)` without building the document (or the text) in one piece.
 */
function renderJson(order: Table[], line: (text: string) => void): void {
  // Later duplicates of a label replace earlier ones in an object literal: keep the last, in the first one's place.
  const last = new Map<string, Table>();
  for (const t of order) last.set(t.label, t);
  // Like an object, integer-like keys first in ascending order.
  const index = (s: string) => (/^(?:0|[1-9]\d{0,9})$/.test(s) && Number(s) < 4294967295 ? Number(s) : -1);
  const tables = [...last.values()].sort((a, b) => {
    const x = index(a.label);
    const y = index(b.label);
    return x >= 0 && y >= 0 ? x - y : x >= 0 ? -1 : y >= 0 ? 1 : 0;
  });
  if (!tables.length) {
    line('{}');
    return;
  }
  line('{');
  tables.forEach((t, k) => {
    const close = k === tables.length - 1 ? '' : ',';
    const key = JSON.stringify(t.label);
    if (!t.rows.length) {
      line(`  ${key}: []${close}`);
      return;
    }
    line(`  ${key}: [`);
    t.rows.forEach((row, j) => {
      const o: Record<string, unknown> = {};
      t.cols.forEach((c, i) => {
        o[c.col.name] = toJson(row[i]);
      });
      line(`    ${JSON.stringify(o, null, 2).replace(/\n/g, '\n    ')}${j === t.rows.length - 1 ? '' : ','}`);
    });
    line(`  ]${close}`);
  });
  line('}');
}

function durationText(seconds: number): string {
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor((seconds % 3600) / 60))}:${pad(seconds % 60)}`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL output
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * String literal for `dialect`. Newlines, carriage returns and tabs survive (escapes in PostgreSQL
 * and MySQL, `char()` concatenation in SQLite and SQL Server); other control characters are dropped.
 */
export function sqlString(s: string, dialect: SqlDialect): string {
  if (!/[\u0000-\u001f\u007f'\\]/.test(s)) return dialect === 'sqlserver' ? `N'${s}'` : `'${s}'`;
  const clean = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  switch (dialect) {
    case 'postgresql':
      if (!/[\n\r\t]/.test(clean)) return `'${clean.replace(/'/g, "''")}'`;
      return `E'${clean.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
    case 'mysql':
      return `'${clean.replace(/\\/g, '\\\\').replace(/'/g, "''").replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')}'`;
    case 'sqlite':
    case 'sqlserver': {
      const prefix = dialect === 'sqlserver' ? 'N' : '';
      const char = dialect === 'sqlserver' ? 'NCHAR' : 'char';
      const parts = clean.split(/([\n\r\t])/).filter((p, i) => p !== '' || i === 0);
      const out = parts.map((p) => (/^[\n\r\t]$/.test(p) ? `${char}(${p.charCodeAt(0)})` : `${prefix}'${p.replace(/'/g, "''")}'`));
      return out.join(dialect === 'sqlserver' ? ' + ' : ' || ');
    }
  }
}

function sqlValue(v: Value, dialect: SqlDialect): string {
  if (v === null) return 'NULL';
  if (typeof v === 'boolean') return dialect === 'sqlite' || dialect === 'sqlserver' ? (v ? '1' : '0') : v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'string') return sqlString(v, dialect);
  switch (v.k) {
    case 'dec':
      return v.v;
    case 'date':
    case 'time':
      return `'${v.v}'`;
    case 'ts': {
      const date = isoDate(v.ms);
      const time = isoTime(v.ms);
      if (dialect === 'sqlserver') return `'${date}T${time}${v.tz ? '+00:00' : ''}'`;
      return `'${date} ${time}${v.tz && dialect === 'postgresql' ? '+00' : ''}'`;
    }
    case 'json':
      return sqlString(JSON.stringify(v.v), dialect);
    case 'bin':
      if (dialect === 'postgresql') return `'\\x${v.hex}'`;
      return dialect === 'sqlserver' ? `0x${v.hex}` : `X'${v.hex}'`;
    case 'ivl':
      return dialect === 'postgresql' ? `'${v.seconds} seconds'` : `'${durationText(v.seconds)}'`;
    case 'arr':
      if (dialect === 'postgresql') return sqlString(`{${v.items.map(pgArrayItem).join(',')}}`, dialect);
      return sqlString(JSON.stringify(toJson(v)), dialect);
  }
}

/** Element of a PostgreSQL array literal (`{1,"two",NULL}`). */
function pgArrayItem(v: Value): string {
  if (v === null) return 'NULL';
  if (typeof v === 'boolean') return v ? 't' : 'f';
  if (typeof v === 'number') return String(v);
  let text: string;
  if (typeof v === 'string') text = v;
  else if (v.k === 'dec') return v.v;
  else if (v.k === 'ts') text = `${isoDate(v.ms)} ${isoTime(v.ms)}${v.tz ? '+00' : ''}`;
  else if (v.k === 'bin') text = `\\x${v.hex}`;
  else if (v.k === 'ivl') text = `${v.seconds} seconds`;
  else {
    const j = toJson(v);
    text = typeof j === 'string' ? j : JSON.stringify(j);
  }
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function commentText(s: string): string {
  return s.replace(/[\r\n]+/g, ' ');
}

function wrapList(prefix: string, items: string[], width = 100): string[] {
  const lines: string[] = [];
  let line = prefix;
  for (const [i, item] of items.entries()) {
    const piece = `${item}${i < items.length - 1 ? ',' : ''}`;
    if (line.length + piece.length + 1 > width && line !== prefix) {
      lines.push(line);
      line = `--   ${piece}`;
    } else line += ` ${piece}`;
  }
  lines.push(line);
  return lines;
}

function renderSql(order: Table[], ctx: Ctx, line: (text: string) => void): void {
  const d = ctx.dialect;
  // Table and column names exactly as the DDL generator writes them (quoting, SQLite schema prefixes).
  const w = new SqlWriter(ctx.model, d);
  const ident = (name: string) => w.ident(name);
  const tableName = (t: Table) => w.table(t.entity);
  const out = { push: (...lines: string[]) => lines.forEach(line) };
  const total = order.reduce((n, t) => n + t.rows.length, 0);
  out.push(`-- Seed data for ${commentText(ctx.model.workspaceName || 'this workspace')}, generated by DBNext (https://github.com/suvijya/dbnext).`);
  out.push('-- For local development only: every value is fictional (example.com e-mails, 555-01xx phone numbers,');
  out.push('-- documentation IP addresses, placeholder secrets). Never load it into a production database.');
  out.push(`-- Dialect: ${DIALECT_LABELS[d]} | seed: ${ctx.seed} | reference date: ${isoDate(ctx.now)} | ${plural(order.length, 'table')}, ${plural(total, 'row')}`);
  out.push('-- The same seed, options and schema always produce this exact file.');
  if (order.length) out.push(...wrapList('-- Rows:', order.map((t) => `${commentText(t.label)} ${t.rows.length}`)));
  if (ctx.warnings.length) {
    out.push('--', '-- Notes:');
    for (const warning of ctx.warnings) out.push(`--   - ${commentText(warning)}`);
  }
  out.push('');

  const direct = order.some((t) => t.fks.some((f) => f.mode === 'direct'));
  if (d === 'sqlserver') out.push('SET XACT_ABORT ON;', 'BEGIN TRANSACTION;');
  else out.push(d === 'mysql' ? 'START TRANSACTION;' : 'BEGIN;');
  if (direct) {
    if (d === 'sqlite') out.push('PRAGMA defer_foreign_keys = ON;');
    else if (d === 'mysql') out.push('SET FOREIGN_KEY_CHECKS = 0;');
    else if (d === 'postgresql') out.push('SET CONSTRAINTS ALL DEFERRED;');
  }

  const batch = ctx.batch;
  for (const t of order) {
    out.push('');
    const name = tableName(t);
    out.push(`-- ${commentText(t.label)}: ${plural(t.rows.length, 'row')}`);
    if (!t.rows.length || !t.cols.length) continue;
    const columns = t.cols.map((c) => ident(c.col.name)).join(', ');
    const deferred = t.cols.map((c) => c.fk?.mode === 'update' || c.fk?.mode === 'none');
    const identityInsert = d === 'sqlserver' && t.identity;
    if (identityInsert) out.push(`SET IDENTITY_INSERT ${name} ON;`);
    const override = d === 'postgresql' && t.identity ? ' OVERRIDING SYSTEM VALUE' : '';
    for (let start = 0; start < t.rows.length; start += batch) {
      const end = Math.min(t.rows.length, start + batch);
      out.push(`INSERT INTO ${name} (${columns})${override} VALUES`);
      for (let j = start; j < end; j++) {
        const values = t.rows[j].map((v, i) => (deferred[i] ? 'NULL' : sqlValue(v, d))).join(', ');
        out.push(`  (${values})${j === end - 1 ? ';' : ','}`);
      }
    }
    if (identityInsert) out.push(`SET IDENTITY_INSERT ${name} OFF;`);
  }

  let updates = 0;
  for (const t of order) {
    const fks = t.fks.filter((f) => f.mode === 'update');
    if (!fks.length || !t.address) continue;
    const name = tableName(t);
    const address = t.address;
    for (const row of t.rows) {
      const sets = fks.flatMap((f) => f.cols).filter((i) => row[i] !== null);
      if (!sets.length) continue;
      if (!updates++) out.push('', '-- Foreign keys of cyclic references, now that every row exists');
      const assign = sets.map((i) => `${ident(t.cols[i].col.name)} = ${sqlValue(row[i], d)}`).join(', ');
      const where = address.map((i) => `${ident(t.cols[i].col.name)} = ${sqlValue(row[i], d)}`).join(' AND ');
      out.push(`UPDATE ${name} SET ${assign} WHERE ${where};`);
    }
  }
  if (direct && d === 'mysql') out.push('', 'SET FOREIGN_KEY_CHECKS = 1;');

  const identities = order.filter((t) => t.identity && t.rows.length);
  if (d === 'postgresql' && identities.length) {
    out.push('', '-- Move sequences / identities past the explicit keys');
    for (const t of identities) {
      const key = t.cols.find((c) => c.intKey) as Col;
      const name = tableName(t);
      const column = ident(key.col.name);
      out.push(`SELECT setval(pg_get_serial_sequence(${sqlString(name, d)}, ${sqlString(key.col.name, d)}), (SELECT MAX(${column}) FROM ${name}));`);
    }
  }
  out.push('', d === 'sqlserver' ? 'COMMIT TRANSACTION;' : 'COMMIT;');
  if (d === 'mysql' && identities.length) {
    // ALTER TABLE commits implicitly, so it runs after the transaction.
    out.push('', '-- Move AUTO_INCREMENT counters past the explicit keys');
    for (const t of identities) out.push(`ALTER TABLE ${tableName(t)} AUTO_INCREMENT = ${t.nextInt};`);
  }
}
