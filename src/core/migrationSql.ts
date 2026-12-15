/**
 * Migration scripts from a schema diff: the ALTER / CREATE / DROP statements that turn the `before`
 * schema into the `after` one (`up`), and back (`down`), for one SQL dialect.
 *
 * The diff (`diffSchemas`) says which tables changed; the two models give the details (column
 * definitions, constraint and index names, enum values). Everything is generated text that DBNext
 * never runs, so the script is written to fail loudly rather than do something surprising:
 *  - statements that lose data carry `-- WARNING: destroys data`;
 *  - a removed and an added column (or table) that look like a rename get a commented RENAME
 *    suggestion and the DROP is left commented out, so running the script as is keeps the data;
 *  - constraint names that are not declared in the source are guessed from the engine's default
 *    naming (PostgreSQL `posts_author_id_fkey`, MySQL `posts_ibfk_1`) and reported as warnings, or
 *    looked up in the catalog at run time (SQL Server, whose default names are random);
 *  - SQLite changes that ALTER TABLE cannot express use the table rebuild documented at
 *    https://www.sqlite.org/lang_altertable.html#otheralter.
 *
 * Pure TypeScript, no Node or VS Code APIs.
 */

import { diffSchemas, diffSummaryText, isEmptyDiff, relationKey, type SchemaDiff } from './diff';
import { sameLogicalType, typeDifference, type LogicalType, type SqlDialect } from './logicalType';
import type { Column, Entity, EnumDef, IndexDef, Relation, SchemaModel } from './model';
import {
  SQL_DIALECT_LABELS,
  SqlWriter,
  commentOut,
  commentText,
  createTablesSql,
  declaredFkName,
  dependencyOrder,
  fitName,
  isConstraintRelation,
  isSqlTable,
} from './sqlgen';

export interface MigrationOptions {
  dialect: SqlDialect;
  /** Display names of the two sides (`main`, `Working tree`, `live database shop`), written in the header. */
  labels?: { base: string; head: string };
  /** One sentence on what running `up` achieves, e.g. `Makes the live database match the code.` */
  purpose?: string;
}

export interface MigrationScript {
  /** Turns `before` into `after`. */
  up: string;
  /** Turns `after` back into `before`. Its own warnings are listed in its header. */
  down: string;
  /** What needs review in `up`: guessed names, probable renames, data loss, unsupported changes. */
  warnings: string[];
}

/** Migration from `before` to `after` (and back). `diff` must be `diffSchemas(before, after)`. */
export function diffToMigration(diff: SchemaDiff, before: SchemaModel, after: SchemaModel, options: MigrationOptions): MigrationScript {
  const labels = options.labels ?? { base: before.workspaceName || 'before', head: after.workspaceName || 'after' };
  const up = new MigrationBuilder(diff, before, after, options.dialect, 'up').build(labels, options.purpose);
  const down = new MigrationBuilder(diffSchemas(after, before), after, before, options.dialect, 'down').build(
    { base: labels.head, head: labels.base },
    options.purpose ? `Rollback of the up script: restores ${labels.base}.` : undefined,
  );
  return { up: up.sql, down: down.sql, warnings: up.warnings };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Planning helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

const PHASES = [
  ['dropFks', 'Drop foreign keys'],
  ['dropIndexes', 'Drop indexes and unique constraints'],
  ['schemas', 'Schemas'],
  ['enums', 'Enum types'],
  ['createTables', 'New tables'],
  ['alterTables', 'Changed tables'],
  ['addIndexes', 'New indexes and unique constraints'],
  ['addFks', 'New foreign keys'],
  ['dropTables', 'Dropped tables'],
  ['dropEnums', 'Dropped enum types'],
  ['notes', 'Not applied: review'],
] as const;
type Phase = (typeof PHASES)[number][0];

const DESTROYS = '-- WARNING: destroys data';

interface UniqueDef {
  columns: string[];
  /** Declared as a (named) unique index; otherwise a column's own UNIQUE constraint. */
  index?: IndexDef;
}

interface ColumnChange {
  b: Column;
  a: Column;
  tb: LogicalType;
  ta: LogicalType;
  /** `varchar(100) -> varchar(255)` when the type changes. */
  type?: string;
  nullable: boolean;
  default: boolean;
  identity: boolean;
  comment: boolean;
  /** The column's enum gained or lost values (MySQL inline enum, CHECK constraint). */
  enumValues: boolean;
}

interface TablePlan {
  before: Entity;
  after: Entity;
  added: Column[];
  removed: Column[];
  changed: ColumnChange[];
  /** Removed column → added column that probably is the same column renamed. */
  renames: Map<Column, Column>;
  pkChanged: boolean;
  uniquesAdded: UniqueDef[];
  uniquesRemoved: UniqueDef[];
  indexesAdded: IndexDef[];
  indexesRemoved: IndexDef[];
}

const lower = (s: string): string => s.toLowerCase();
const setKey = (cols: readonly string[]): string => cols.map(lower).sort().join(',');

function uniqueDefs(w: SqlWriter, e: Entity): Map<string, UniqueDef> {
  const out = new Map<string, UniqueDef>();
  for (const { index, skip } of w.usableIndexes(e)) if (index.unique && !skip) out.set(setKey(index.columns), { columns: index.columns, index });
  for (const c of e.columns) {
    if (c.unique && !c.primaryKey && !out.has(lower(c.name))) out.set(lower(c.name), { columns: [c.name] });
  }
  return out;
}

function plainIndexes(w: SqlWriter, e: Entity): Map<string, IndexDef> {
  const out = new Map<string, IndexDef>();
  for (const { index, skip } of w.usableIndexes(e)) if (!index.unique && !skip) out.set(index.columns.map(lower).join(','), index);
  return out;
}

/** Name likeness in [0, 1]: equal, containment, else bigram overlap (Dice). */
function similarity(a: string, b: string): number {
  const x = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const y = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (x === y) return 1;
  if (x && y && (x.includes(y) || y.includes(x))) return 0.8;
  const grams = (s: string) => {
    const m = new Map<string, number>();
    for (let i = 0; i < s.length - 1; i++) m.set(s.slice(i, i + 2), (m.get(s.slice(i, i + 2)) ?? 0) + 1);
    return m;
  };
  const gx = grams(x);
  const gy = grams(y);
  let common = 0;
  for (const [g, n] of gx) common += Math.min(n, gy.get(g) ?? 0);
  const total = Math.max(0, x.length - 1) + Math.max(0, y.length - 1);
  return total ? (2 * common) / total : 0;
}

const INT_RANK: Partial<Record<string, number>> = { smallint: 1, integer: 2, bigint: 3 };

/** Converting `a` to `b` keeps every value (no truncation, no failed cast). */
function isWidening(a: LogicalType, b: LogicalType): boolean {
  if (a.array !== b.array) return false;
  const ra = INT_RANK[a.kind];
  const rb = INT_RANK[b.kind];
  if (ra !== undefined && rb !== undefined) return rb >= ra;
  const textual = (k: string) => k === 'string' || k === 'char' || k === 'text';
  if (textual(a.kind) && textual(b.kind)) return b.kind === 'text' || b.length === undefined || (a.length !== undefined && b.length >= a.length);
  if (a.kind === 'enum' && textual(b.kind)) return b.kind === 'text' || b.length === undefined;
  if (a.kind === 'float' && b.kind === 'double') return true;
  if (a.kind === 'decimal' && b.kind === 'decimal') {
    return (b.precision === undefined || (a.precision !== undefined && b.precision >= a.precision)) && (b.scale === undefined || (a.scale !== undefined && b.scale >= a.scale));
  }
  if (a.kind === 'date') return b.kind === 'datetime' || b.kind === 'timestamptz';
  if (a.kind === 'datetime') return b.kind === 'timestamptz';
  return false;
}

/** The live database catalog reports some types generically (PostgreSQL `ARRAY`, `USER-DEFINED`): they cannot be compared. */
function genericCatalogType(c: Column): boolean {
  return /^(?:array|user-defined)$/i.test(c.type.trim());
}

/** PostgreSQL enum types of a model: used by a table column, or declared in SQL DDL (`CREATE TYPE`). */
function pgEnums(w: SqlWriter): Map<string, EnumDef> {
  const used = new Set(w.usedEnums(w.model.entities.filter(isSqlTable)).map((e) => e.id));
  return new Map(w.model.enums.filter((e) => used.has(e.id) || e.sources.includes('sql')).map((e) => [e.id, e]));
}

/** Default value literal that SQLite accepts in ALTER TABLE ADD COLUMN (no expressions, no CURRENT_*). */
function constantDefault(sql: string | undefined): boolean {
  return sql === undefined || /^(?:'(?:[^']|'')*'|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|true|false)$/i.test(sql);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// MigrationBuilder
// ─────────────────────────────────────────────────────────────────────────────────────────────

class MigrationBuilder {
  private readonly from: SqlWriter;
  private readonly to: SqlWriter;
  private readonly d: SqlDialect;
  private readonly out = new Map<Phase, string[]>();
  private readonly pre: string[] = [];
  private readonly warnings: string[] = [];
  private mssqlLookups = false;
  /** MySQL keys and indexes added inside a primary key change's ALTER TABLE (not again in step 7). */
  private readonly withPk = new Set<IndexDef | UniqueDef>();
  private sqliteDropColumn = false;

  constructor(
    private readonly diff: SchemaDiff,
    before: SchemaModel,
    after: SchemaModel,
    dialect: SqlDialect,
    private readonly direction: 'up' | 'down',
  ) {
    this.d = dialect;
    this.from = new SqlWriter(before, dialect);
    this.to = new SqlWriter(after, dialect);
  }

  private emit(phase: Phase, ...lines: string[]): void {
    const list = this.out.get(phase);
    if (list) list.push(...lines);
    else this.out.set(phase, [...lines]);
  }

  private warn(message: string): void {
    if (!this.warnings.includes(message)) this.warnings.push(message);
  }

  private note(text: string): string {
    return `-- ${commentText(text)}`;
  }

  /** `schema.table` for messages. */
  private label(e: Entity): string {
    const s = this.to.schemaOf(e) ?? this.from.schemaOf(e);
    return s ? `${s}.${e.name}` : e.name;
  }

  build(labels: { base: string; head: string }, purpose: string | undefined): { sql: string; warnings: string[] } {
    this.plan();
    const header = [
      `-- DBNext migration (${this.direction === 'up' ? 'up' : 'down: rollback of the up script'}), ${SQL_DIALECT_LABELS[this.d]}`,
      `-- From: ${commentText(labels.base)}`,
      `-- To:   ${commentText(labels.head)}`,
    ];
    if (purpose) header.push(`-- ${commentText(purpose)}`);
    header.push(`-- Changes: ${commentText(diffSummaryText(this.diff))}.`);
    header.push('-- Generated from a schema diff, not from your migration history: review before running. DBNext never runs it.');

    const body: string[] = [];
    for (const [phase, title] of PHASES) {
      const lines = this.out.get(phase);
      if (!lines?.length) continue;
      body.push(`-- ── ${title} ──`, '', ...lines.flatMap((l) => [l, '']));
    }
    const statements = PHASES.some(([p]) => p !== 'notes' && this.out.get(p)?.length) || this.pre.length > 0;

    if (this.d === 'mysql' && statements) header.push('-- MySQL commits every DDL statement on its own: if one fails, the statements before it stay applied.');
    if (this.d === 'sqlite' && this.sqliteDropColumn) header.push('-- ALTER TABLE … DROP COLUMN needs SQLite 3.35 or later.');
    if (this.warnings.length) {
      header.push('--', '-- Warnings:');
      for (const w of this.warnings) header.push(`--  * ${commentText(w)}`);
    }

    const lines = [...header, ''];
    if (!statements && isEmptyDiff(this.diff) && !body.length) {
      lines.push('-- No schema changes.');
      return { sql: `${lines.join('\n')}\n`, warnings: this.warnings };
    }
    if (this.pre.length) {
      lines.push('-- PostgreSQL adds enum values outside the transaction (a new value cannot be used by the transaction that adds it).', '');
      for (const p of this.pre) lines.push(p);
      lines.push('');
    }
    const [begin, end] = statements ? this.transaction() : [[], []];
    lines.push(...begin, ...body, ...end);
    return { sql: `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`, warnings: this.warnings };
  }

  private transaction(): [string[], string[]] {
    switch (this.d) {
      case 'postgresql':
        return [['BEGIN;', ''], ['COMMIT;']];
      case 'sqlserver':
        return [
          ['SET XACT_ABORT ON;', 'BEGIN TRANSACTION;', ...(this.mssqlLookups ? ['DECLARE @dbnext_name sysname, @dbnext_sql nvarchar(max);'] : []), ''],
          ['COMMIT TRANSACTION;'],
        ];
      case 'sqlite':
        // Steps 1-2 and 10-12 of https://www.sqlite.org/lang_altertable.html#otheralter. SQL has no IF,
        // so a temporary trigger turns a non-empty foreign_key_check into a ROLLBACK of the whole script.
        return [
          ['PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;', ''],
          [
            '-- ── Check foreign keys ──',
            '',
            '-- Lists the rows whose foreign keys no longer match, then rolls everything back if there are any.',
            'PRAGMA foreign_key_check;',
            'CREATE TEMP TABLE dbnext_fk_check (violations INTEGER);',
            'CREATE TEMP TRIGGER dbnext_fk_check_abort BEFORE INSERT ON dbnext_fk_check WHEN NEW.violations > 0',
            'BEGIN',
            "  SELECT RAISE(ROLLBACK, 'DBNext migration rolled back: foreign key violations (see PRAGMA foreign_key_check)');",
            'END;',
            'INSERT INTO dbnext_fk_check SELECT COUNT(*) FROM pragma_foreign_key_check;',
            'DROP TABLE dbnext_fk_check;',
            '',
            'COMMIT;',
            'PRAGMA foreign_keys = ON;',
          ],
        ];
      case 'mysql':
        return [[], []];
    }
  }

  // ── planning ──

  private plan(): void {
    const added: Entity[] = [];
    const removed: Entity[] = [];
    const changed: TablePlan[] = [];
    for (const ec of this.diff.entities) {
      const b = this.from.entity(ec.id);
      const a = this.to.entity(ec.id);
      if (isSqlTable(b) && isSqlTable(a)) {
        changed.push(this.tablePlan(b, a));
        if (ec.kindChange) this.emit('notes', this.note(`${this.label(a)}: ${ec.kindChange}`));
      } else if (isSqlTable(a)) added.push(a);
      else if (isSqlTable(b)) {
        if (!a) removed.push(b);
        else {
          this.warn(`${this.label(b)} is now ${a.external ? 'defined outside the workspace' : `a ${a.kind}`}: the table is not dropped.`);
          this.emit('notes', this.note(`${this.label(b)}: now ${a.external ? 'external' : `a ${a.kind}`}, table kept.`));
        }
      } else if (a?.kind === 'view' || b?.kind === 'view') {
        this.emit('notes', this.note(`View ${(a ?? b)!.name}: views are not generated (their query is not part of the model).`));
      }
    }
    const persisting = new Set(changed.map((p) => p.after.id));
    for (const e of this.to.model.entities) if (isSqlTable(e) && isSqlTable(this.from.entity(e.id)) && !persisting.has(e.id)) persisting.add(e.id);

    const tableRenames = this.tableRenames(removed, added);
    const fkChanges = this.foreignKeyChanges(persisting);
    const changedEnums = this.changedEnums();

    // SQLite cannot alter constraints: tables whose foreign keys change are rebuilt.
    const rebuild = new Set<string>();
    if (this.d === 'sqlite') {
      for (const r of [...fkChanges.drop, ...fkChanges.add]) rebuild.add(r.from);
      for (const p of changed) if (this.sqliteNeedsRebuild(p, changedEnums)) rebuild.add(p.after.id);
      for (const id of rebuild) {
        if (!changed.some((p) => p.after.id === id)) {
          const b = this.from.entity(id);
          const a = this.to.entity(id);
          if (isSqlTable(b) && isSqlTable(a)) changed.push(this.tablePlan(b, a));
        }
      }
    }

    // A primary key cannot be dropped while foreign keys use it: those are dropped first and added back.
    if (this.d !== 'sqlite') this.pkDependents(changed, fkChanges, persisting);

    // 1. foreign keys that go away or change, before the columns and tables they use
    if (this.d !== 'sqlite') for (const r of fkChanges.drop) this.emit('dropFks', ...this.dropForeignKey(r));

    // 2. indexes and unique constraints that go away
    for (const p of changed) {
      if (rebuild.has(p.after.id)) continue;
      for (const i of p.indexesRemoved) if (!this.goesWithColumns(p, i.columns)) this.emit('dropIndexes', ...this.dropIndex(p.before, i));
      for (const u of p.uniquesRemoved) if (!this.goesWithColumns(p, u.columns)) this.emit('dropIndexes', ...this.dropUnique(p.before, u));
    }

    // 3-5. schemas, enum types, new tables
    this.createPart(added, persisting, tableRenames);

    // 6. changed tables
    for (const p of changed) {
      if (rebuild.has(p.after.id)) this.emit('alterTables', ...this.sqliteRebuild(p));
      else this.emit('alterTables', ...this.alterTable(p, changedEnums));
    }

    // 7. new indexes and unique constraints
    for (const p of changed) {
      if (rebuild.has(p.after.id)) continue;
      for (const i of p.indexesAdded) if (!this.withPk.has(i)) this.emit('addIndexes', this.to.createIndexSql(p.after, i));
      for (const u of p.uniquesAdded) if (!this.withPk.has(u) && !(u.index && this.withPk.has(u.index))) this.emit('addIndexes', ...this.addUnique(p.after, u));
    }

    // 8. new foreign keys
    if (this.d !== 'sqlite') {
      for (const r of fkChanges.add) {
        const fk = this.to.addForeignKeySql(r);
        if (fk.sql) this.emit('addFks', fk.sql);
        else this.emit('notes', this.note(`${this.to.relationText(r)}: foreign key not created (${fk.reason}).`));
      }
    }
    for (const r of fkChanges.inferred) {
      const fk = this.to.addForeignKeySql(r);
      this.emit('notes', [this.note(`${this.to.relationText(r)}: guessed from column names, not declared: no constraint is created.`), ...(fk.sql ? [commentOut(fk.sql)] : [])].join('\n'));
    }

    // 9. dropped tables, referencing tables first
    this.dropTables(removed, tableRenames);

    // 10. enum types nobody uses any more
    this.enumChanges(changedEnums);
  }

  /** Column, key, index and constraint differences of a table present on both sides. */
  private tablePlan(before: Entity, after: Entity): TablePlan {
    const bCols = new Map(before.columns.map((c) => [lower(c.name), c]));
    const aCols = new Map(after.columns.map((c) => [lower(c.name), c]));
    const added = after.columns.filter((c) => !bCols.has(lower(c.name)));
    const removed = before.columns.filter((c) => !aCols.has(lower(c.name)));
    const changed: ColumnChange[] = [];
    const changedEnums = this.changedEnums();
    for (const a of after.columns) {
      const b = bCols.get(lower(a.name));
      if (!b) continue;
      const tb = this.from.logical(before, b);
      const ta = this.to.logical(after, a);
      const generic = genericCatalogType(b) || genericCatalogType(a);
      let type = generic ? undefined : typeDifference(tb, ta);
      if (type && this.from.columnType(before, b).sql === this.to.columnType(after, a).sql) type = undefined;
      const defB = this.from.defaultSql(before, b, tb);
      const defA = this.to.defaultSql(after, a, ta);
      const change: ColumnChange = {
        b,
        a,
        tb,
        ta,
        ...(type ? { type } : {}),
        nullable: (!b.nullable || b.primaryKey) !== (!a.nullable || a.primaryKey),
        default: (defB.sql ?? (defB.note ? `?${b.default}` : '')) !== (defA.sql ?? (defA.note ? `?${a.default}` : '')),
        identity: tb.autoIncrement !== ta.autoIncrement && (this.from.identityClause(tb) !== '' || this.to.identityClause(ta) !== '' || this.d === 'sqlite'),
        comment: (b.comment ?? '').trim() !== (a.comment ?? '').trim(),
        enumValues: !type && ta.kind === 'enum' && !!ta.enumId && changedEnums.has(ta.enumId),
      };
      if (change.type || change.nullable || change.default || change.identity || change.comment || change.enumValues) changed.push(change);
    }

    const bU = uniqueDefs(this.from, before);
    const aU = uniqueDefs(this.to, after);
    const bI = plainIndexes(this.from, before);
    const aI = plainIndexes(this.to, after);
    const pkB = setKey(this.from.primaryKey(before).map((c) => c.name));
    const pkA = setKey(this.to.primaryKey(after).map((c) => c.name));
    const plan: TablePlan = {
      before,
      after,
      added,
      removed,
      changed,
      renames: new Map(),
      pkChanged: pkB !== pkA,
      uniquesAdded: [...aU].filter(([k]) => !bU.has(k)).map(([, u]) => u),
      uniquesRemoved: [...bU].filter(([k]) => !aU.has(k)).map(([, u]) => u),
      indexesAdded: [...aI].filter(([k]) => !bI.has(k)).map(([, i]) => i),
      indexesRemoved: [...bI].filter(([k]) => !aI.has(k)).map(([, i]) => i),
    };

    // Probable column renames: same logical type, best name likeness first.
    const pairs: { r: Column; x: Column; score: number }[] = [];
    for (const r of removed) {
      for (const x of added) {
        if (sameLogicalType(this.from.logical(before, r), this.to.logical(after, x))) pairs.push({ r, x, score: similarity(r.name, x.name) });
      }
    }
    pairs.sort((p, q) => q.score - p.score);
    const used = new Set<Column>();
    for (const { r, x } of pairs) {
      if (used.has(r) || used.has(x)) continue;
      used.add(r);
      used.add(x);
      plan.renames.set(r, x);
    }
    return plan;
  }

  private changedEnumsCache: Map<string, { added: string[]; removed: string[] }> | undefined;

  /** Enum ids whose values changed, with the added / removed values. */
  private changedEnums(): Map<string, { added: string[]; removed: string[] }> {
    if (!this.changedEnumsCache) {
      this.changedEnumsCache = new Map();
      for (const e of this.diff.enums) if (e.kind === 'changed') this.changedEnumsCache.set(e.id, { added: e.valuesAdded, removed: e.valuesRemoved });
    }
    return this.changedEnumsCache;
  }

  /** Removed and added tables sharing most of their columns: probably renamed. */
  private tableRenames(removed: Entity[], added: Entity[]): Map<Entity, Entity> {
    const pairs: { r: Entity; a: Entity; score: number }[] = [];
    for (const r of removed) {
      const names = new Set(r.columns.map((c) => lower(c.name)));
      for (const a of added) {
        const shared = a.columns.filter((c) => names.has(lower(c.name))).length;
        const score = shared / Math.max(r.columns.length, a.columns.length, 1);
        if (shared >= 2 && score >= 0.6) pairs.push({ r, a, score: score + similarity(r.name, a.name) / 10 });
      }
    }
    pairs.sort((p, q) => q.score - p.score);
    const out = new Map<Entity, Entity>();
    const used = new Set<Entity>();
    for (const { r, a } of pairs) {
      if (used.has(r) || used.has(a)) continue;
      used.add(r);
      used.add(a);
      out.set(r, a);
    }
    return out;
  }

  /**
   * Foreign keys to drop and to add on tables that exist on both sides, compared on the models (so a
   * relation that turns from guessed into declared is noticed too). New tables get theirs on creation,
   * removed tables lose theirs with the table.
   */
  private foreignKeyChanges(persisting: ReadonlySet<string>): { drop: Relation[]; add: Relation[]; inferred: Relation[] } {
    const sig = (w: SqlWriter, r: Relation) => {
      const actions = w.fkActions(r);
      return [r.to, r.toColumns.map(lower).join(','), actions.onDelete ?? '', actions.onUpdate ?? '', lower(declaredFkName(r) ?? '')].join('|');
    };
    const eligible = (w: SqlWriter, r: Relation | undefined) => !!r && isConstraintRelation(r) && isSqlTable(w.entity(r.from)) && isSqlTable(w.entity(r.to));
    const before = new Map<string, Relation>();
    for (const r of this.from.model.relations) before.set(relationKey(r), r);
    const after = new Map<string, Relation>();
    for (const r of this.to.model.relations) after.set(relationKey(r), r);
    const out = { drop: [] as Relation[], add: [] as Relation[], inferred: [] as Relation[] };
    for (const key of new Set([...before.keys(), ...after.keys()])) {
      const b = before.get(key);
      const a = after.get(key);
      const eb = eligible(this.from, b);
      const ea = eligible(this.to, a);
      const fromId = (a ?? b)!.from;
      if (eb && ea && sig(this.from, b!) === sig(this.to, a!)) continue;
      if (eb && persisting.has(b!.from) && !this.goesWithColumns(this.to.entity(b!.from)!, b!.fromColumns)) out.drop.push(b!);
      if (ea && persisting.has(fromId)) out.add.push(a!);
      if (!ea && a && a.kind === 'inferred' && a.cardinality !== 'many-to-many' && !b && isSqlTable(this.to.entity(a.from))) out.inferred.push(a);
    }
    return out;
  }

  /**
   * Foreign keys (from any table, this one included) referencing a primary key that changes: every
   * engine refuses to drop a key that a foreign key depends on (PostgreSQL `items_pkey`, MySQL
   * `PRIMARY`, SQL Server `PK__items__…`). They join the foreign keys dropped first and, when they
   * still exist afterwards, the ones added at the end (once the new key or unique constraint exists).
   */
  private pkDependents(changed: readonly TablePlan[], fk: { drop: Relation[]; add: Relation[] }, persisting: ReadonlySet<string>): void {
    const tables = new Map(changed.filter((p) => p.pkChanged && this.from.primaryKey(p.before).length).map((p) => [p.before.id, p]));
    if (!tables.size) return;
    const dropping = new Set(fk.drop.map(relationKey));
    const adding = new Set(fk.add.map(relationKey));
    const after = new Map(this.to.model.relations.map((r) => [relationKey(r), r]));
    for (const r of this.from.model.relations) {
      const p = tables.get(r.to);
      if (!p || !isConstraintRelation(r) || !isSqlTable(this.from.entity(r.from)) || !this.from.foreignKeySql(r).sql) continue;
      const pk = this.from.primaryKey(p.before).map((c) => c.name);
      if (setKey(r.toColumns.length ? r.toColumns : pk) !== setKey(pk)) continue;
      const key = relationKey(r);
      if (!dropping.has(key)) {
        fk.drop.push(r);
        dropping.add(key);
      }
      const back = after.get(key);
      if (back && !adding.has(key) && persisting.has(back.from) && isConstraintRelation(back) && isSqlTable(this.to.entity(back.from)) && isSqlTable(this.to.entity(back.to))) {
        fk.add.push(back);
        adding.add(key);
        this.warn(`${this.from.relationText(r)} uses the primary key of ${this.label(p.before)}: it is dropped before the key changes and added back after.`);
      }
    }
  }

  /**
   * PostgreSQL drops the constraints and indexes of a column with the column: no need to drop them
   * first by a (possibly guessed) name. Other engines refuse to drop indexed or constrained columns.
   */
  private goesWithColumns(p: TablePlan | Entity, columns: readonly string[]): boolean {
    if (this.d !== 'postgresql') return false;
    const after = 'after' in p ? p.after : p;
    return columns.length > 0 && columns.every((c) => !this.to.findColumn(after, c));
  }

  private sqliteNeedsRebuild(p: TablePlan, changedEnums: ReadonlyMap<string, unknown>): boolean {
    if (p.pkChanged) return true;
    if (p.changed.some((c) => c.type || c.nullable || c.default || c.identity || c.enumValues)) return true;
    if (p.uniquesAdded.some((u) => !u.index) || p.uniquesRemoved.some((u) => !u.index)) return true;
    const renamedTo = new Set(p.renames.values());
    for (const c of p.added) {
      if (renamedTo.has(c)) continue;
      const def = this.to.defaultSql(p.after, c);
      if (c.primaryKey || this.to.inlineUnique(p.after, c) || !constantDefault(def.sql) || (!c.nullable && (def.sql === undefined || /^null$/i.test(def.sql)))) return true;
    }
    for (const c of p.removed) {
      if (p.renames.has(c)) continue;
      const t = this.from.logical(p.before, c);
      if (c.primaryKey || c.unique || this.from.enumCheck(c, t)) return true;
      if (t.kind === 'enum' && t.enumId && changedEnums.has(t.enumId)) return true;
    }
    return false;
  }

  // ── creating ──

  private createPart(added: Entity[], persisting: ReadonlySet<string>, renames: Map<Entity, Entity>): void {
    const usedBefore = new Set(this.from.model.entities.filter(isSqlTable).map((e) => this.from.schemaOf(e)));
    for (const s of new Set(added.map((e) => this.to.schemaOf(e)))) {
      if (!s || usedBefore.has(s)) continue;
      const sql = this.to.createSchemaSql(s);
      if (sql) this.emit('schemas', sql);
    }
    if (this.d === 'postgresql') {
      // Idempotent: a live database catalog does not report enum types, so they may already exist.
      const existed = pgEnums(this.from);
      for (const [id, en] of pgEnums(this.to)) if (!existed.has(id)) this.emit('enums', this.to.createEnumSql(en, true));
    }
    if (!added.length) return;

    const sqlite = this.d === 'sqlite';
    // A probable rename target may exist already: the opposite script keeps its source table rather than drop it.
    const renameTargets = new Set([...renames.values()].map((e) => e.id));
    const created = createTablesSql(this.to, added, { comments: true, existing: sqlite ? persisting : undefined, ifNotExists: renameTargets });
    for (const t of created.tables) this.emit('createTables', t);
    for (const [r, a] of renames) {
      const shared = a.columns.filter((c) => r.columns.some((x) => lower(x.name) === lower(c.name))).length;
      this.warn(`${this.label(r)} -> ${this.label(a)} looks like a table rename (${shared} columns in common): the rename is suggested in a comment and DROP TABLE ${r.name} is left commented out.`);
      this.emit(
        'createTables',
        [
          this.note(`Probable rename: ${this.label(r)} -> ${this.label(a)} (${shared} of ${Math.max(r.columns.length, a.columns.length)} columns in common). DBNext cannot tell a rename from drop + create.`),
          this.note(`To keep the data, run this instead of CREATE TABLE ${a.name} above and the DROP TABLE ${r.name} below:`),
          `--   ${this.renameTableSql(r, a)}`,
        ].join('\n'),
      );
    }
    for (const s of created.indexes) this.emit('addIndexes', s);
    for (const s of created.deferred) this.emit('addFks', s);
    for (const n of created.notes) this.emit('notes', this.note(n));
    if (!sqlite) {
      // Foreign keys from new tables to existing ones are added after the existing tables are altered.
      const ids = new Set(added.map((e) => e.id));
      for (const r of this.to.model.relations) {
        if (!ids.has(r.from) || ids.has(r.to) || !persisting.has(r.to) || !isConstraintRelation(r)) continue;
        const fk = this.to.addForeignKeySql(r);
        if (fk.sql) this.emit('addFks', fk.sql);
        else this.emit('notes', this.note(`${this.to.relationText(r)}: foreign key not created (${fk.reason}).`));
      }
    }
  }

  private renameTableSql(from: Entity, to: Entity): string {
    const name = this.to.bareName(to);
    switch (this.d) {
      case 'mysql':
        return `RENAME TABLE ${this.from.table(from)} TO ${this.to.table(to)};`;
      case 'sqlserver':
        return `EXEC sp_rename ${this.from.tableLiteral(from)}, ${this.to.literal(name)};`;
      default:
        return `ALTER TABLE ${this.from.table(from)} RENAME TO ${this.to.ident(name)};`;
    }
  }

  private renameColumnSql(e: Entity, from: Column, to: Column): string {
    if (this.d === 'sqlserver') {
      return `EXEC sp_rename ${this.to.literal(`${this.to.table(e)}.${this.to.ident(from.name)}`)}, ${this.to.literal(to.name)}, 'COLUMN';`;
    }
    return `ALTER TABLE ${this.to.table(e)} RENAME COLUMN ${this.to.ident(from.name)} TO ${this.to.ident(to.name)};`;
  }

  // ── altering ──

  private alterTable(p: TablePlan, changedEnums: ReadonlyMap<string, { added: string[]; removed: string[] }>): string[] {
    const out: string[] = [];
    const w = this.to;
    const e = p.after;
    const table = w.table(e);
    const name = this.label(e);
    const keyed = w.keyedColumns(e);
    const hadPk = this.from.primaryKey(p.before).length > 0;
    const newPk = w.primaryKey(e);
    // MySQL: an AUTO_INCREMENT column must be a key in the statement that adds it (error 1075), so a
    // primary key change is one ALTER TABLE: drop the old key, add its new columns, add the new key.
    const mysqlPk = this.d === 'mysql' && p.pkChanged;
    const pkClauses: string[] = [];
    const pkNotes: string[] = [];

    if (p.pkChanged && hadPk && !mysqlPk) out.push(...this.dropPrimaryKey(p.before));
    if (mysqlPk && hadPk) pkClauses.push('DROP PRIMARY KEY');

    for (const [r, x] of p.renames) {
      this.warn(`${name}.${r.name} -> ${name}.${x.name} looks like a column rename: the rename is suggested in a comment and DROP COLUMN ${r.name} is left commented out.`);
      out.push(
        [
          this.note(`Probable rename: ${name}.${r.name} -> ${x.name} (same type). DBNext cannot tell a rename from drop + add.`),
          this.note(`To keep the data, run this instead of the ADD COLUMN ${x.name} and DROP COLUMN ${r.name} below:`),
          `--   ${this.renameColumnSql(e, r, x)}`,
        ].join('\n'),
      );
    }

    for (const c of p.added) {
      const col = w.columnSql(e, c, { keyed: keyed.has(lower(c.name)), unique: false, comment: true });
      const pre = col.notes.map((n) => this.note(n));
      const def = w.defaultSql(e, c);
      if ((!c.nullable || c.primaryKey) && !def.sql && !w.logical(e, c).autoIncrement) {
        this.warn(`${name}.${c.name} is added as NOT NULL without a default: this fails if ${e.name} has rows.`);
        pre.push(this.note(`NOT NULL without a default: fails if ${e.name} already has rows.`));
      }
      const add = this.d === 'sqlserver' ? 'ADD' : 'ADD COLUMN';
      if (mysqlPk && (newPk.includes(c) || w.logical(e, c).autoIncrement)) {
        pkNotes.push(...pre);
        pkClauses.push(`${add} ${col.sql}`);
        continue;
      }
      out.push([...pre, `ALTER TABLE ${table} ${add} ${col.sql};`].join('\n'));
      if (this.d === 'postgresql' && c.comment?.trim()) out.push(w.columnCommentSql(e, c, c.comment.trim()));
    }
    if (mysqlPk) {
      if (newPk.length) pkClauses.push(`ADD PRIMARY KEY (${newPk.map((c) => w.ident(c.name)).join(', ')})`);
      // The table's new keys and indexes too: a foreign key whose index was the old primary key needs
      // its replacement in the same statement (error 1553), e.g. UNIQUE (cat_id, pos) for (cat_id, pos).
      const removed = new Set(p.removed.map((c) => lower(c.name)));
      const ready = new Set([
        ...p.before.columns.filter((c) => !removed.has(lower(c.name))).map((c) => lower(c.name)),
        ...p.added.filter((c) => newPk.includes(c) || w.logical(e, c).autoIncrement).map((c) => lower(c.name)),
      ]);
      const usable = (cols: readonly string[]) => cols.every((c) => ready.has(lower(c)));
      for (const u of p.uniquesAdded) {
        if (!usable(u.columns) || (u.index && this.withPk.has(u.index))) continue;
        pkClauses.push(u.index ? `ADD ${w.inlineIndexSql(e, u.index)}` : `ADD UNIQUE (${u.columns.map((c) => w.ident(c)).join(', ')})`);
        this.withPk.add(u);
        if (u.index) this.withPk.add(u.index);
      }
      for (const i of p.indexesAdded) {
        if (!usable(i.columns) || this.withPk.has(i)) continue;
        pkClauses.push(`ADD ${w.inlineIndexSql(e, i)}`);
        this.withPk.add(i);
      }
      // Before the other changes: dropping a column of the old key would drop the key with it.
      if (pkClauses.length) out.unshift([...pkNotes, `ALTER TABLE ${table}\n  ${pkClauses.join(',\n  ')};`].join('\n'));
    }

    for (const c of p.changed) out.push(...this.alterColumn(p, c, keyed, changedEnums));

    for (const c of p.removed) {
      const target = p.renames.get(c);
      const drop = this.dropColumnSql(p.before, c);
      if (target) {
        out.push([`${DESTROYS}. Left commented out because ${c.name} was probably renamed to ${target.name} (see above):`, ...drop.map(commentOut)].join('\n'));
      } else {
        this.warn(`${name}.${c.name} is dropped: its data is lost.`);
        out.push([`${DESTROYS} (column ${commentText(c.name)}).`, ...drop].join('\n'));
      }
    }

    if (p.pkChanged && !mysqlPk && newPk.length) out.push(`ALTER TABLE ${table} ADD PRIMARY KEY (${newPk.map((c) => w.ident(c.name)).join(', ')});`);
    if (out.length) out.unshift(this.note(`${name}`));
    return out.length ? [out.join('\n')] : [];
  }

  private dropColumnSql(e: Entity, c: Column): string[] {
    const table = this.from.table(e);
    const out: string[] = [];
    if (this.d === 'sqlserver') {
      // SQL Server refuses to drop a column that still has a default or CHECK constraint.
      if (c.default !== undefined) out.push(this.mssqlDropConstraint(e, 'D', c.name));
      if (this.from.enumCheck(c, this.from.logical(e, c))) out.push(this.mssqlDropConstraint(e, 'C', c.name));
    }
    if (this.d === 'sqlite') this.sqliteDropColumn = true;
    out.push(`ALTER TABLE ${table} DROP COLUMN ${this.from.ident(c.name)};`);
    return out;
  }

  private alterColumn(p: TablePlan, c: ColumnChange, keyed: ReadonlySet<string>, changedEnums: ReadonlyMap<string, { added: string[]; removed: string[] }>): string[] {
    const w = this.to;
    const e = p.after;
    const table = w.table(e);
    const col = w.ident(c.a.name);
    const name = `${this.label(e)}.${c.a.name}`;
    const isKeyed = keyed.has(lower(c.a.name));
    const wasKeyed = this.from.keyedColumns(p.before).has(lower(c.b.name));
    const target = w.columnType(e, c.a, isKeyed);
    const defA = w.defaultSql(e, c.a, c.ta);
    const defB = this.from.defaultSql(p.before, c.b, c.tb);
    const notNull = !c.a.nullable || c.a.primaryKey;
    const out: string[] = [];
    const lines: string[] = [];

    if (c.type) {
      if (!isWidening(c.tb, c.ta)) {
        this.warn(`${name}: type ${c.type} may fail or lose data for existing values.`);
        lines.push(`-- WARNING: may destroy data: type ${commentText(c.type)} can fail or truncate existing values.`);
      }
      if (wasKeyed && (this.d === 'mysql' || this.d === 'sqlserver')) {
        this.warn(`${name} is part of a key, index or foreign key: ${SQL_DIALECT_LABELS[this.d]} may require dropping those before its type can change.`);
      }
    }
    const removedValues = c.ta.enumId ? (changedEnums.get(c.ta.enumId)?.removed ?? []) : [];
    if (c.enumValues && removedValues.length && this.d !== 'postgresql') {
      this.warn(`${name}: enum values ${removedValues.join(', ')} are removed: rows holding them make the change fail.`);
      lines.push(`-- WARNING: may destroy data: enum values ${commentText(removedValues.join(', '))} are removed.`);
    }
    if (c.nullable && notNull) {
      this.warn(`${name} becomes NOT NULL: this fails while the column holds NULLs.`);
      if (defA.sql) lines.push(`-- Fill existing NULLs first if needed:\n--   UPDATE ${table} SET ${col} = ${defA.sql} WHERE ${col} IS NULL;`);
    }

    switch (this.d) {
      case 'postgresql': {
        if (c.type) {
          const hadDefault = !!defB.sql;
          if (hadDefault) lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} DROP DEFAULT;`);
          let using = `${col}::${target.sql}`;
          if (c.tb.array !== c.ta.array) {
            using = c.ta.array ? `ARRAY[${col}]::${target.sql}` : `${col}[1]::${target.sql}`;
            this.warn(`${name}: ${c.ta.array ? 'scalar values become one-element arrays' : 'only the first array element is kept'}.`);
          } else if (c.tb.kind === 'enum' || c.ta.kind === 'enum') using = `${col}::text::${target.sql}`;
          lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} TYPE ${target.sql} USING ${using};`);
          if (defA.sql && (hadDefault || c.default)) lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} SET DEFAULT ${defA.sql};`);
        } else if (c.default && !c.identity) {
          lines.push(defA.sql ? `ALTER TABLE ${table} ALTER COLUMN ${col} SET DEFAULT ${defA.sql};` : `ALTER TABLE ${table} ALTER COLUMN ${col} DROP DEFAULT;`);
        }
        if (c.identity) {
          if (c.ta.autoIncrement) {
            if (defB.sql || c.b.default) lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} DROP DEFAULT;`);
            lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} ADD GENERATED BY DEFAULT AS IDENTITY;`);
            this.warn(`${name} becomes an identity column: restart it above the current maximum (ALTER TABLE … ALTER COLUMN … RESTART WITH …) before inserting.`);
          } else {
            lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} DROP IDENTITY IF EXISTS;`);
            lines.push(defA.sql ? `ALTER TABLE ${table} ALTER COLUMN ${col} SET DEFAULT ${defA.sql};` : `ALTER TABLE ${table} ALTER COLUMN ${col} DROP DEFAULT;`);
          }
        }
        if (c.nullable) lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} ${notNull ? 'SET' : 'DROP'} NOT NULL;`);
        if (c.comment) lines.push(w.columnCommentSql(e, c.a, c.a.comment?.trim()));
        if (!c.type && !c.default && !c.identity && !c.nullable && !c.comment && c.enumValues) return [];
        break;
      }
      case 'mysql': {
        const def = w.columnSql(e, c.a, { keyed: isKeyed, comment: true, check: false });
        for (const n of def.notes) lines.push(this.note(n));
        lines.push(`ALTER TABLE ${table} MODIFY COLUMN ${def.sql};`);
        break;
      }
      case 'sqlserver': {
        const checkB = this.from.enumCheck(c.b, c.tb);
        const checkA = w.enumCheck(c.a, c.ta);
        const checkChanged = checkB !== checkA || c.enumValues;
        if (c.identity) {
          this.warn(`${name}: SQL Server cannot add or remove IDENTITY on an existing column; recreate the table to change it.`);
          lines.push(this.note('IDENTITY change not applied: SQL Server cannot alter it on an existing column.'));
        }
        const dropDefault = (c.type || c.default) && c.b.default !== undefined;
        if (dropDefault) lines.push(this.mssqlDropConstraint(p.before, 'D', c.b.name));
        if (checkB && (checkChanged || c.type)) lines.push(this.mssqlDropConstraint(p.before, 'C', c.b.name));
        if (c.type || c.nullable) lines.push(`ALTER TABLE ${table} ALTER COLUMN ${col} ${target.sql} ${notNull ? 'NOT NULL' : 'NULL'};`);
        if (defA.sql && (dropDefault || (c.default && c.b.default === undefined))) lines.push(`ALTER TABLE ${table} ADD DEFAULT ${defA.sql} FOR ${col};`);
        if (checkA && (checkChanged || c.type)) lines.push(`ALTER TABLE ${table} ADD ${checkA};`);
        if (!c.type && !c.nullable && !c.default && !checkChanged && !c.identity) return [];
        break;
      }
      case 'sqlite':
        // Changed columns always go through the table rebuild.
        return [];
    }
    if (defA.note && (c.default || c.type)) lines.push(this.note(`${c.a.name}: ${defA.note}`));
    out.push(lines.join('\n'));
    return out;
  }

  // ── SQLite table rebuild ──

  private sqliteRebuild(p: TablePlan): string[] {
    const w = this.to;
    const e = p.after;
    const name = w.bareName(e);
    const temp = `new_${name}`;
    const reasons = this.rebuildReasons(p);
    // Every foreign key of the table is recreated, those to tables defined outside the workspace too
    // (by name): the rebuild must not drop a constraint silently.
    const fks: Relation[] = [];
    for (const r of w.model.relations) {
      if (r.from !== e.id || !isConstraintRelation(r)) continue;
      const target = w.entity(r.to);
      const fk = isSqlTable(target) ? w.foreignKeySql(r) : target?.external ? w.foreignKeySql(r, { externalTargets: true }) : { reason: `${target?.name ?? r.to} is not a table` };
      if (fk.sql) fks.push(r);
      else this.warn(`${w.relationText(r)}: the rebuild of ${this.label(e)} cannot recreate this foreign key (${fk.reason}).`);
    }
    const lines: string[] = [
      this.note(`${this.label(e)}: rebuilt (${reasons}), as documented at https://www.sqlite.org/lang_altertable.html#otheralter`),
      this.note(`Triggers on ${e.name} are dropped with it and views using it may need recreating: DBNext does not model them.`),
      ...w.createTableSql(e, { name: temp, foreignKeys: fks, comments: true, externalTargets: true }),
    ];

    const before = new Map(p.before.columns.map((c) => [lower(c.name), c]));
    const renamedFrom = new Map([...p.renames].map(([r, x]) => [x, r]));
    const into: string[] = [];
    const select: string[] = [];
    for (const c of e.columns) {
      const old = before.get(lower(c.name)) ?? renamedFrom.get(c);
      const def = w.defaultSql(e, c);
      if (!old) {
        if (!c.nullable && !c.primaryKey && !def.sql) this.warn(`${this.label(e)}.${c.name} is NOT NULL without a default: copying existing rows of ${e.name} fails.`);
        continue;
      }
      into.push(w.ident(c.name));
      let expr = this.from.ident(old.name);
      if (!c.nullable && old.nullable && def.sql && constantDefault(def.sql)) expr = `COALESCE(${expr}, ${def.sql})`;
      select.push(expr);
      if (old !== before.get(lower(c.name))) {
        this.warn(`${this.label(e)}.${old.name} -> ${c.name} looks like a column rename: the rebuild copies ${old.name} into ${c.name}.`);
        lines.push(this.note(`Copies ${old.name} into ${c.name} (probable rename).`));
      }
    }
    if (into.length) lines.push(`INSERT INTO ${w.ident(temp)} (${into.join(', ')})\n  SELECT ${select.join(', ')} FROM ${this.from.table(p.before)};`);
    const lost = p.removed.filter((c) => !p.renames.has(c));
    if (lost.length) {
      const names = lost.map((c) => c.name).join(', ');
      this.warn(`${this.label(e)}: the rebuild drops ${lost.length === 1 ? `column ${names} and its` : `columns ${names} and their`} data.`);
    }
    lines.push(lost.length ? `${DESTROYS} (columns not copied: ${commentText(lost.map((c) => c.name).join(', '))}).` : '');
    lines.push(`DROP TABLE ${this.from.table(p.before)};`, `ALTER TABLE ${w.ident(temp)} RENAME TO ${w.ident(name)};`);
    for (const { index, skip } of w.usableIndexes(e)) if (!skip) lines.push(w.createIndexSql(e, index));
    return [lines.filter(Boolean).join('\n')];
  }

  private rebuildReasons(p: TablePlan): string {
    const out: string[] = [];
    if (p.pkChanged) out.push('primary key');
    if (p.changed.some((c) => c.type)) out.push('column types');
    if (p.changed.some((c) => c.nullable)) out.push('nullability');
    if (p.changed.some((c) => c.default)) out.push('defaults');
    if (p.changed.some((c) => c.enumValues)) out.push('enum values');
    if (p.uniquesAdded.length || p.uniquesRemoved.length) out.push('unique constraints');
    if (p.added.length || p.removed.length) out.push('columns');
    return out.length ? out.join(', ') : 'foreign keys';
  }

  // ── keys, indexes, constraints ──

  private dropPrimaryKey(e: Entity): string[] {
    const table = this.from.table(e);
    switch (this.d) {
      case 'postgresql': {
        const name = fitName(`${this.from.bareName(e)}_pkey`, this.d);
        this.warn(`Primary key of ${this.label(e)} dropped by its default PostgreSQL name ${name}: check the actual name.`);
        return [`ALTER TABLE ${table} DROP CONSTRAINT ${this.from.ident(name)};`];
      }
      case 'mysql':
        return [`ALTER TABLE ${table} DROP PRIMARY KEY;`];
      case 'sqlserver':
        return [this.mssqlDropConstraint(e, 'PK')];
      case 'sqlite':
        return [];
    }
  }

  private dropForeignKey(r: Relation): string[] {
    const e = this.from.entity(r.from)!;
    const table = this.from.table(e);
    const text = this.from.relationText(r);
    const declared = declaredFkName(r);
    if (this.d === 'sqlserver' && !declared) {
      return [`${this.note(`${text}: name looked up in sys.foreign_keys`)}\n${this.mssqlDropConstraint(e, 'F', r.fromColumns[0], this.from.entity(r.to))}`];
    }
    let name = declared;
    if (!name) {
      if (this.d === 'mysql') {
        const unnamed = this.from.model.relations.filter((x) => x.from === r.from && isConstraintRelation(x) && !declaredFkName(x));
        name = `${this.from.bareName(e)}_ibfk_${unnamed.indexOf(r) + 1}`;
      } else {
        const suffix = e.sources.includes('laravel') ? 'foreign' : 'fkey';
        name = fitName(`${this.from.bareName(e)}_${r.fromColumns.join('_')}_${suffix}`, this.d);
      }
      this.warn(`Foreign key ${text} has no declared name: dropped as ${name}, the ${SQL_DIALECT_LABELS[this.d]} default. Check the actual name.`);
    }
    const stmt = this.d === 'mysql' ? `ALTER TABLE ${table} DROP FOREIGN KEY ${this.from.ident(name)};` : `ALTER TABLE ${table} DROP CONSTRAINT ${this.from.ident(name)};`;
    return [`${this.note(text)}\n${stmt}`];
  }

  private dropIndex(e: Entity, i: IndexDef): string[] {
    const w = this.from;
    const name = w.indexName(e, i);
    if (!i.name) this.warn(`Index on ${this.label(e)}(${i.columns.join(', ')}) has no declared name: dropped as ${name}.`);
    switch (this.d) {
      case 'postgresql': {
        const schema = w.schemaOf(e);
        return [`DROP INDEX ${schema ? `${w.ident(schema)}.` : ''}${w.ident(name)};`];
      }
      case 'sqlite':
        return [`DROP INDEX ${w.ident(name)};`];
      default:
        return [`DROP INDEX ${w.ident(name)} ON ${w.table(e)};`];
    }
  }

  private dropUnique(e: Entity, u: UniqueDef): string[] {
    const w = this.from;
    const table = w.table(e);
    if (u.index) {
      const name = w.indexName(e, u.index);
      if (!u.index.name) this.warn(`Unique index on ${this.label(e)}(${u.columns.join(', ')}) has no declared name: dropped as ${name}.`);
      switch (this.d) {
        case 'postgresql': {
          const schema = w.schemaOf(e);
          // A unique constraint owns its index: drop whichever of the two exists.
          return [`ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${w.ident(name)};\nDROP INDEX IF EXISTS ${schema ? `${w.ident(schema)}.` : ''}${w.ident(name)};`];
        }
        case 'sqlserver':
          return [
            `IF EXISTS (SELECT 1 FROM sys.key_constraints WHERE name = ${w.literal(name)} AND parent_object_id = OBJECT_ID(${w.tableLiteral(e)}))\n  ALTER TABLE ${table} DROP CONSTRAINT ${w.ident(name)}\nELSE\n  DROP INDEX ${w.ident(name)} ON ${table};`,
          ];
        case 'sqlite':
          return [`DROP INDEX ${w.ident(name)};`];
        case 'mysql':
          return [`DROP INDEX ${w.ident(name)} ON ${table};`];
      }
    }
    const column = u.columns[0];
    switch (this.d) {
      case 'postgresql': {
        const name = fitName(`${w.bareName(e)}_${column}_key`, this.d);
        this.warn(`Unique constraint on ${this.label(e)}.${column} dropped by its default PostgreSQL name ${name}: check the actual name.`);
        return [`ALTER TABLE ${table} DROP CONSTRAINT ${w.ident(name)};`];
      }
      case 'mysql':
        this.warn(`Unique constraint on ${this.label(e)}.${column} dropped by its default MySQL name ${column}: check the actual name.`);
        return [`DROP INDEX ${w.ident(column)} ON ${table};`];
      case 'sqlserver':
        return [this.mssqlDropConstraint(e, 'UQ', column)];
      case 'sqlite':
        return [];
    }
  }

  private addUnique(e: Entity, u: UniqueDef): string[] {
    if (u.index) return [this.to.createIndexSql(e, u.index)];
    if (this.d === 'sqlite') return [];
    return [`ALTER TABLE ${this.to.table(e)} ADD UNIQUE (${u.columns.map((c) => this.to.ident(c)).join(', ')});`];
  }

  /**
   * SQL Server names defaults, CHECK, UNIQUE, primary and foreign keys `DF__users__email__5EBF139D`
   * when the DDL does not: the name is looked up in the catalog when the script runs.
   */
  private mssqlDropConstraint(e: Entity, kind: 'D' | 'C' | 'UQ' | 'PK' | 'F', column?: string, ref?: Entity): string {
    this.mssqlLookups = true;
    const w = this.from;
    const t = w.tableLiteral(e);
    const colId = column ? `COLUMNPROPERTY(OBJECT_ID(${t}), ${w.literal(column)}, 'ColumnId')` : '';
    let select: string;
    switch (kind) {
      case 'D':
        select = `SELECT TOP 1 name FROM sys.default_constraints WHERE parent_object_id = OBJECT_ID(${t}) AND parent_column_id = ${colId}`;
        break;
      case 'C':
        select = `SELECT TOP 1 name FROM sys.check_constraints WHERE parent_object_id = OBJECT_ID(${t}) AND parent_column_id = ${colId}`;
        break;
      case 'UQ':
        select =
          `SELECT TOP 1 kc.name FROM sys.key_constraints kc JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id ` +
          `WHERE kc.type = 'UQ' AND kc.parent_object_id = OBJECT_ID(${t}) AND ic.column_id = ${colId}`;
        break;
      case 'PK':
        select = `SELECT TOP 1 name FROM sys.key_constraints WHERE type = 'PK' AND parent_object_id = OBJECT_ID(${t})`;
        break;
      case 'F':
        select =
          `SELECT TOP 1 fk.name FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id ` +
          `WHERE fk.parent_object_id = OBJECT_ID(${t})${ref ? ` AND fk.referenced_object_id = OBJECT_ID(${w.tableLiteral(ref)})` : ''} AND fkc.parent_column_id = ${colId}`;
        break;
    }
    const alter = w.literal(`ALTER TABLE ${w.table(e)} DROP CONSTRAINT `);
    return `SET @dbnext_name = (${select});\nIF @dbnext_name IS NOT NULL\nBEGIN\n  SET @dbnext_sql = ${alter} + QUOTENAME(@dbnext_name);\n  EXEC sp_executesql @dbnext_sql;\nEND;`;
  }

  // ── dropping ──

  private dropTables(removed: Entity[], renames: Map<Entity, Entity>): void {
    if (!removed.length) return;
    const fks = this.from.model.relations.filter((r) => isConstraintRelation(r) && this.from.foreignKeySql(r).sql);
    const { order, deferred } = dependencyOrder(removed, fks);
    if (this.d !== 'sqlite') {
      // Foreign keys closing a cycle between dropped tables would block the first DROP TABLE.
      for (const r of deferred) this.emit('dropTables', ...this.dropForeignKey(r));
    }
    for (const e of [...order].reverse()) {
      const renamedTo = renames.get(e);
      const stmt = `DROP TABLE ${this.from.table(e)};`;
      if (renamedTo) {
        this.emit('dropTables', `${DESTROYS}. Left commented out because ${commentText(e.name)} was probably renamed to ${commentText(renamedTo.name)} (see above):\n-- ${stmt}`);
      } else {
        this.warn(`${this.label(e)} is dropped with its data.`);
        this.emit('dropTables', `${DESTROYS} (table ${commentText(this.label(e))}).\n${stmt}`);
      }
    }
  }

  private enumChanges(changedEnums: ReadonlyMap<string, { added: string[]; removed: string[] }>): void {
    if (this.d !== 'postgresql') {
      for (const [id, ch] of changedEnums) {
        if (ch.removed.length && !this.to.model.entities.some((e) => isSqlTable(e) && e.columns.some((c) => this.to.logical(e, c).enumId === id))) {
          this.emit('notes', this.note(`enum ${id}: values ${ch.removed.join(', ')} removed.`));
        }
      }
      return;
    }
    const existed = pgEnums(this.from);
    const used = pgEnums(this.to);
    for (const [id, ch] of changedEnums) {
      const before = existed.get(id);
      const after = used.get(id);
      if (!before || !after) continue;
      for (const v of ch.added) this.pre.push(this.addEnumValueSql(after, v));
      if (ch.removed.length) {
        this.warn(`Enum ${after.name}: PostgreSQL cannot remove values (${ch.removed.join(', ')}); recreate the type to drop them.`);
        this.emit('notes', this.note(`Enum ${after.name}: values ${ch.removed.join(', ')} are no longer used; PostgreSQL cannot drop enum values (recreate the type to remove them).`));
      }
    }
    for (const [id, en] of existed) {
      if (used.has(id)) continue;
      this.emit('dropEnums', `DROP TYPE ${this.from.enumTypeName(en)};`);
    }
  }

  /** `ALTER TYPE … ADD VALUE`, placed after its predecessor in the new value list to keep the order. */
  private addEnumValueSql(en: EnumDef, value: string): string {
    const w = this.to;
    const at = en.values.indexOf(value);
    const prev = at > 0 ? en.values[at - 1] : undefined;
    const next = at === 0 ? en.values[1] : undefined;
    const pos = prev !== undefined ? ` AFTER ${w.literal(prev)}` : next !== undefined ? ` BEFORE ${w.literal(next)}` : '';
    return `ALTER TYPE ${w.enumTypeName(en)} ADD VALUE IF NOT EXISTS ${w.literal(value)}${pos};`;
  }
}
