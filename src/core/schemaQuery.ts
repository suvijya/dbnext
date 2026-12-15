/**
 * The schema query layer: every question the AI surfaces ask about the scanned model, answered in
 * one place. The MCP server (mcpTools.ts), the VS Code language model tools (aiTools.ts) and the
 * `@dbnext` chat participant get their data from here and only differ in how they render it: terse
 * text plus `structuredContent` for MCP agents, DDL-like text for VS Code tools, Markdown with
 * links for chat.
 *
 *  - names: resolving a table reference (`Order`, `order_items`, `auth.users`, `"Users" table`),
 *    "did you mean" suggestions and one fuzzy search over tables, columns, enums and comments;
 *  - table lists, the overview, one table's details and the relations around it;
 *  - join plans and delete impact (joinPath.ts) and Schema Doctor findings (lint.ts), with the
 *    plain-text renderings MCP and the language model tools share, so both say the same thing;
 *  - generated code, DDL and seed data (codegen/, sqlgen.ts, seed.ts), bounded in size.
 *
 * Pure TypeScript: no Node / VS Code / DOM APIs. Results are deterministic.
 */

import { fenceFor } from './aiPrompts';
import { CODEGEN_TARGETS, generateCode, type CodegenTarget } from './codegen';
import { qualifiedName, relationsByEntity, columnType, type EntityRelations } from './format';
import {
  DELETE_ACTION_LABELS,
  IMPACT_EFFECT_LABELS,
  SQL_DIALECTS,
  alternativePaths,
  connectTables,
  defaultDialect,
  describeStep,
  joinKinds,
  quoteIdentifier,
  stepTraits,
  toSelectSql,
  type Impact,
  type ImpactEdge,
  type JoinPath,
  type JoinStep,
  type JoinTree,
  type SqlDialect,
} from './joinPath';
import { lintSchema, severityRank, type LintFinding, type LintSeverity, type RuleId, type RuleLevel } from './lint';
import { lintSummary } from './lintReport';
import { dialectForEngine } from './logicalType';
import { SOURCE_KINDS, SOURCE_LABELS, type Column, type Entity, type EnumDef, type Relation, type RelationKind, type SchemaModel, type SourceKind, type SourceRef } from './model';
import { matchScore, nameKeyOf, type NameKeyCache } from './nameMatch';
import { naturalCompare, shortName } from './naming';
import { columnNote, tableNote, type Notes } from './notes';
import { generateSeed } from './seed';
import { toDdl } from './sqlgen';

export { matchScore, nameKey } from './nameMatch';

/** What name lookups and search need; relations and enums are optional so callers can pass a slice. */
export type ModelSlice = Pick<SchemaModel, 'entities'> & Partial<Pick<SchemaModel, 'relations' | 'enums'>>;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Index (built once per model object; models are never mutated once built)
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface QueryIndex {
  byId: Map<string, Entity>;
  rels: Map<string, EntityRelations>;
  enums: Map<string, EnumDef>;
  relationById: Map<string, Relation>;
  /** Undirected adjacency: entity id -> relations touching it (a self reference once). */
  adjacency: Map<string, Relation[]>;
  keys: NameKeyCache;
}

const indexes = new WeakMap<object, QueryIndex>();

function indexOf(model: ModelSlice): QueryIndex {
  let idx = indexes.get(model);
  if (idx) return idx;
  const relations = model.relations ?? [];
  const adjacency = new Map<string, Relation[]>();
  const link = (id: string, r: Relation) => {
    const list = adjacency.get(id);
    if (list) list.push(r);
    else adjacency.set(id, [r]);
  };
  for (const r of relations) {
    link(r.from, r);
    if (r.to !== r.from) link(r.to, r);
  }
  idx = {
    byId: new Map(model.entities.map((e) => [e.id, e])),
    rels: relationsByEntity(relations),
    enums: new Map((model.enums ?? []).map((e) => [e.id, e])),
    relationById: new Map(relations.map((r) => [r.id, r])),
    adjacency,
    keys: new Map(),
  };
  indexes.set(model, idx);
  return idx;
}

export function entityById(model: ModelSlice, id: string): Entity | undefined {
  return indexOf(model).byId.get(id);
}

/** Qualified name of an entity id (`auth.users`), or the id itself when unknown. */
export function entityName(model: ModelSlice, id: string): string {
  const e = indexOf(model).byId.get(id);
  return e ? qualifiedName(e) : id;
}

export function relationById(model: ModelSlice, id: string): Relation | undefined {
  return indexOf(model).relationById.get(id);
}

/** Number of relations touching an entity (both directions). */
export function relationCount(model: ModelSlice, id: string): number {
  return indexOf(model).adjacency.get(id)?.length ?? 0;
}

/** Relations of one entity: `outgoing` holds the foreign key (many-to-many on both sides), `incoming` points at it. */
export function entityRelations(model: ModelSlice, id: string): EntityRelations {
  return indexOf(model).rels.get(id) ?? { outgoing: [], incoming: [] };
}

export function enumOf(model: ModelSlice, c: Column): EnumDef | undefined {
  return c.enumRef ? indexOf(model).enums.get(c.enumRef) : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Resolving table references
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Strips quotes, brackets and "the … table" words: `the "Users" table` → `Users`. */
export function cleanTableName(text: string): string {
  return text
    .trim()
    .replace(/^(the|table|collection|view|model)\s+/i, '')
    .replace(/\s+(table|collection|view|model)$/i, '')
    .replace(/["'`[\]]/g, '')
    .trim();
}

export interface EntityLookup {
  /** The entity the reference names, when it names exactly one. */
  entity?: Entity;
  /** Every equally good match: one when `entity` is set, several when ambiguous, none when unknown. */
  candidates: Entity[];
}

/** Schema names the model omits (`Entity.schema` is only set outside the default schema). */
export const DEFAULT_SCHEMAS: ReadonlySet<string> = new Set(['public', 'dbo', 'main']);

/**
 * Defined entities beat external placeholders, then the default schema beats the others (an
 * unqualified name resolves there in SQL too). Still several: ambiguous.
 */
function pick(found: readonly Entity[]): EntityLookup {
  const defined = found.filter((e) => !e.external);
  let pool = defined.length ? defined : [...found];
  const unqualified = pool.filter((e) => !e.schema);
  if (unqualified.length) pool = unqualified;
  pool.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return pool.length === 1 ? { entity: pool[0], candidates: pool } : { candidates: pool };
}

/**
 * Resolves a table reference written by a person or a model: id, qualified name, table name, ORM
 * model name (also namespaced: `App\Models\User`), then any case / separator / singular / plural
 * variant of those (`Order`, `orderItems`, `order item`), and `public.users` for a table of the
 * default schema. Each step only runs when the previous one found nothing.
 */
export function lookupEntity(model: ModelSlice, query: string): EntityLookup {
  const q = cleanTableName(query);
  if (!q) return { candidates: [] };
  const idx = indexOf(model);
  const byId = idx.byId.get(q) ?? idx.byId.get(q.toLowerCase());
  if (byId) return { entity: byId, candidates: [byId] };
  const lower = q.toLowerCase();
  const key = (s: string) => nameKeyOf(s, idx.keys).key;
  const wanted = key(q);
  const tiers: ((e: Entity) => boolean)[] = [
    (e) => qualifiedName(e).toLowerCase() === lower,
    (e) => e.name.toLowerCase() === lower,
    (e) => e.modelNames.some((m) => m.toLowerCase() === lower || shortName(m).toLowerCase() === lower),
    (e) => key(e.name) === wanted || (!!e.schema && key(qualifiedName(e)) === wanted) || e.modelNames.some((m) => key(shortName(m)) === wanted),
  ];
  for (const test of tiers) {
    const found = model.entities.filter(test);
    if (found.length) return pick(found);
  }
  const dot = q.indexOf('.');
  if (dot > 0 && q.indexOf('.', dot + 1) < 0 && DEFAULT_SCHEMAS.has(lower.slice(0, dot))) {
    const rest = lookupEntity(model, q.slice(dot + 1));
    const unqualified = rest.candidates.filter((e) => !e.schema);
    if (unqualified.length) return pick(unqualified);
  }
  return { candidates: [] };
}

/** The entity a reference names; when it is ambiguous, the first candidate. */
export function findEntity(model: ModelSlice, query: string): Entity | undefined {
  const found = lookupEntity(model, query);
  return found.entity ?? found.candidates[0];
}

/**
 * Entities whose names are close to an unknown reference, for "did you mean" answers: tables and
 * tables with a matching column, for the whole reference and then for each of its words.
 */
export function suggestEntities(model: ModelSlice, query: string, limit = 5): Entity[] {
  const q = cleanTableName(query);
  const out: Entity[] = [];
  const seen = new Set<string>();
  const add = (text: string) => {
    for (const m of searchSchema(model, text, { kinds: ['table', 'column'] })) {
      if (out.length >= limit) return;
      if (!m.entity || seen.has(m.entity.id)) continue;
      seen.add(m.entity.id);
      out.push(m.entity);
    }
  };
  if (q) add(q);
  for (const word of q.split(/[^A-Za-z0-9]+/)) if (word.length >= 3 && word !== q && out.length < limit) add(word);
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type SearchKind = 'table' | 'column' | 'enum';
export const SEARCH_KINDS: readonly SearchKind[] = ['table', 'column', 'enum'];

export interface SchemaMatch {
  kind: 'table' | 'view' | 'collection' | 'column' | 'enum' | 'enum value';
  /** Qualified table name, column name, (qualified) enum name or enum value. */
  name: string;
  /** Owning table (columns) or enum (enum values). */
  table?: string;
  /** The table, or the column's table. */
  entity?: Entity;
  column?: Column;
  enumDef?: EnumDef;
  /** 0-100, higher is closer. */
  score: number;
  ref?: SourceRef;
}

export interface SearchOptions {
  /** Kinds of items to look at (default: all). */
  kinds?: Iterable<SearchKind>;
  /** Team notes are searched like comments. */
  notes?: Notes;
}

/** Matches below this only share a short word with the query. */
export const MIN_MATCH_SCORE = 30;

const KIND_ORDER: Readonly<Record<SchemaMatch['kind'], number>> = { table: 0, view: 0, collection: 0, enum: 1, column: 2, 'enum value': 3 };

/**
 * Fuzzy search over table, ORM model, column and enum names and enum values (see
 * {@link matchScore}: snake / camel case, plurals, typos, `table.column` queries), plus comments
 * and notes that contain the query (scored as the weakest name match). Best matches first.
 */
export function searchSchema(model: ModelSlice, query: string, options: SearchOptions = {}): SchemaMatch[] {
  const q = query.trim().replace(/["'`]/g, '');
  if (!q) return [];
  const kinds = new Set(options.kinds ?? SEARCH_KINDS);
  const idx = indexOf(model);
  const cache = idx.keys;
  const spaced = q.replace(/\./g, ' ');
  const lower = q.toLowerCase();
  const mentions = (...texts: (string | undefined)[]) => lower.length >= 3 && texts.some((t) => !!t && t.toLowerCase().includes(lower));
  const out: SchemaMatch[] = [];
  for (const e of model.entities) {
    const table = qualifiedName(e);
    if (kinds.has('table')) {
      let score = Math.max(matchScore(q, table, cache), matchScore(q, e.name, cache), ...e.modelNames.map((m) => matchScore(q, m, cache)));
      if (score < MIN_MATCH_SCORE && mentions(e.comment, tableNote(options.notes, e.id))) score = MIN_MATCH_SCORE;
      if (score >= MIN_MATCH_SCORE) out.push({ kind: e.kind, name: table, entity: e, score, ref: e.source });
    }
    if (kinds.has('column')) {
      for (const c of e.columns) {
        let score = Math.max(matchScore(q, c.name, cache), Math.round(0.9 * matchScore(spaced, `${e.name} ${c.name}`, cache)));
        if (score < MIN_MATCH_SCORE && mentions(c.comment, columnNote(options.notes, e.id, c.name))) score = MIN_MATCH_SCORE;
        if (score >= MIN_MATCH_SCORE) out.push({ kind: 'column', name: c.name, table, entity: e, column: c, score, ref: c.source ?? e.source });
      }
    }
  }
  if (kinds.has('enum')) {
    for (const en of model.enums ?? []) {
      const name = en.schema ? `${en.schema}.${en.name}` : en.name;
      const score = Math.max(matchScore(q, name, cache), matchScore(q, en.name, cache));
      if (score >= MIN_MATCH_SCORE) out.push({ kind: 'enum', name, enumDef: en, score, ref: en.source });
      for (const v of en.values) {
        const vs = matchScore(q, v, cache);
        if (vs >= 90) out.push({ kind: 'enum value', name: v, table: name, enumDef: en, score: vs - 5, ref: en.source });
      }
    }
  }
  return out.sort(
    (a, b) => b.score - a.score || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.length - b.name.length || naturalCompare(`${a.table ?? ''}.${a.name}`, `${b.table ?? ''}.${b.name}`),
  );
}

/** `varchar(255) NOT NULL UNIQUE`, `integer NOT NULL FK -> customers.id`, `int FK -> users.id (inferred)`. */
export function columnBrief(model: ModelSlice, c: Column): string {
  const parts = [columnType(c) || 'type unknown'];
  if (c.primaryKey) parts.push('PK');
  else if (!c.nullable) parts.push('NOT NULL');
  if (c.unique && !c.primaryKey) parts.push('UNIQUE');
  if (c.references) {
    parts.push(`FK -> ${entityName(model, c.references.entity)}${c.references.column ? `.${c.references.column}` : ''}${c.references.inferred ? ' (inferred)' : ''}`);
  }
  return parts.join(' ');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Table lists
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface TableFilter {
  /** Text the qualified or ORM model name contains (case, separator and plural tolerant), or a `*` wildcard pattern. */
  text?: string;
  /** Schema / namespace; `public`, `dbo`, `main` and `(default)` select the default schema. */
  schema?: string;
  source?: SourceKind;
  /** `external` = referenced but not defined in the project; the others exclude external placeholders. */
  kind?: 'table' | 'view' | 'collection' | 'external';
}

/** A source technology by id or label (`prisma`, `Prisma`, `EF Core`), or `undefined`. */
export function sourceKindOf(value: string): SourceKind | undefined {
  const v = value.trim().toLowerCase();
  return SOURCE_KINDS.find((k) => k === v || SOURCE_LABELS[k].toLowerCase() === v);
}

function textFilter(filter: string, cache: NameKeyCache): (e: Entity) => boolean {
  if (filter.includes('*')) {
    const re = new RegExp(`^${filter.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
    return (e) => re.test(e.name) || re.test(qualifiedName(e)) || e.modelNames.some((m) => re.test(m));
  }
  const lower = filter.toLowerCase();
  const key = nameKeyOf(filter, cache).key;
  const has = (name: string) => name.toLowerCase().includes(lower) || (!!key && nameKeyOf(name, cache).key.includes(key));
  return (e) => has(qualifiedName(e)) || e.modelNames.some(has);
}

/** Entities matching every given criterion, sorted by qualified name. */
export function listTables(model: ModelSlice, filter: TableFilter = {}): Entity[] {
  const idx = indexOf(model);
  const schema = filter.schema?.trim().toLowerCase();
  const matchesText = filter.text ? textFilter(filter.text, idx.keys) : () => true;
  return model.entities
    .filter((e) => {
      if (schema !== undefined && (e.schema ?? '').toLowerCase() !== schema && !((DEFAULT_SCHEMAS.has(schema) || schema === '(default)') && !e.schema)) return false;
      if (filter.source && !e.sources.includes(filter.source)) return false;
      if (filter.kind === 'external' ? !e.external : filter.kind && (e.kind !== filter.kind || e.external)) return false;
      return matchesText(e);
    })
    .sort((a, b) => naturalCompare(qualifiedName(a), qualifiedName(b)));
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Overview
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface OverviewEntity {
  entity: Entity;
  /** Ids of the entities it references (other side of its many-to-many relations included). */
  references: string[];
  /** Ids of the entities referencing it. */
  referencedBy: string[];
  /** Relations touching it. */
  relations: number;
}

export interface SchemaOverview {
  /** Schemas with their number of defined entities, `(default)` first; empty when everything is in the default schema. */
  schemas: { name: string; tables: number }[];
  relationKinds: Record<RelationKind, number>;
  /** Defined entities with the most columns. */
  largest: { entity: Entity; columns: number }[];
  /** Defined entities with the most relations. */
  mostConnected: { entity: Entity; relations: number }[];
  /** Every entity, defined ones first, then by name. */
  entities: OverviewEntity[];
}

/** The facts both overviews are made of; `top` bounds `largest` and `mostConnected`. */
export function overviewOf(model: SchemaModel, top = 10): SchemaOverview {
  const idx = indexOf(model);
  const defined = model.entities.filter((e) => !e.external);
  const byName = (a: Entity, b: Entity) => naturalCompare(qualifiedName(a), qualifiedName(b));
  const largest = [...defined]
    .sort((a, b) => b.columns.length - a.columns.length || byName(a, b))
    .slice(0, top)
    .map((entity) => ({ entity, columns: entity.columns.length }));
  const mostConnected = defined
    .map((entity) => ({ entity, relations: relationCount(model, entity.id) }))
    .filter((x) => x.relations > 0)
    .sort((a, b) => b.relations - a.relations || byName(a.entity, b.entity))
    .slice(0, top);
  const schemaCounts = new Map<string, number>();
  for (const e of defined) if (e.schema) schemaCounts.set(e.schema, (schemaCounts.get(e.schema) ?? 0) + 1);
  const unqualified = defined.filter((e) => !e.schema).length;
  const schemas = schemaCounts.size ? [...(unqualified ? [{ name: '(default)', tables: unqualified }] : []), ...[...schemaCounts].map(([name, tables]) => ({ name, tables }))] : [];
  const relationKinds: Record<RelationKind, number> = { 'foreign-key': 0, orm: 0, inferred: 0 };
  for (const r of model.relations) relationKinds[r.kind]++;
  const entities = [...model.entities]
    .sort((a, b) => Number(!!a.external) - Number(!!b.external) || byName(a, b))
    .map((entity) => {
      const r = idx.rels.get(entity.id);
      return {
        entity,
        references: [...new Set((r?.outgoing ?? []).map((x) => (x.from === entity.id ? x.to : x.from)))],
        referencedBy: [...new Set((r?.incoming ?? []).map((x) => x.from))],
        relations: relationCount(model, entity.id),
      };
    });
  return { schemas, relationKinds, largest, mostConnected, entities };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// One table
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface ColumnDetails {
  column: Column;
  enumDef?: EnumDef;
  note?: string;
}

export interface TableDetails {
  entity: Entity;
  note?: string;
  columns: ColumnDetails[];
  /** Relations where it holds the foreign key, and its many-to-many relations (either side). */
  outgoing: Relation[];
  /** Relations pointing at it. */
  incoming: Relation[];
}

/** Everything known about one entity: columns with their enums and notes, and its relations in and out. */
export function tableDetails(model: ModelSlice, e: Entity, notes?: Notes): TableDetails {
  const rel = entityRelations(model, e.id);
  return {
    entity: e,
    note: tableNote(notes, e.id),
    columns: e.columns.map((column) => ({ column, enumDef: enumOf(model, column), note: columnNote(notes, e.id, column.name) })),
    outgoing: rel.outgoing,
    incoming: rel.incoming,
  };
}

export interface RelationsAround {
  /** Entities within the radius with their distance (the start at 0), in breadth-first order. */
  tables: { id: string; distance: number }[];
  /** Relations among them, each with the distance of its far end, in breadth-first order. */
  relations: { relation: Relation; distance: number }[];
}

/** The relations around a table up to `depth` hops (default 1), optionally without inferred ones. */
export function relationsAround(model: ModelSlice, id: string, options: { depth?: number; inferred?: boolean } = {}): RelationsAround {
  const idx = indexOf(model);
  const depth = options.depth ?? 1;
  const edges = (at: string) => {
    const list = idx.adjacency.get(at) ?? [];
    return options.inferred === false ? list.filter((r) => r.kind !== 'inferred') : list;
  };
  const dist = new Map([[id, 0]]);
  let frontier = [id];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: string[] = [];
    for (const at of frontier) {
      for (const r of edges(at)) {
        const other = r.from === at ? r.to : r.from;
        if (dist.has(other)) continue;
        dist.set(other, d);
        next.push(other);
      }
    }
    frontier = next;
  }
  const seen = new Set<string>();
  const relations: RelationsAround['relations'] = [];
  for (const [at, d] of dist) {
    if (d >= depth) continue;
    for (const r of edges(at)) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      relations.push({ relation: r, distance: d + 1 });
    }
  }
  return { tables: [...dist].map(([t, distance]) => ({ id: t, distance })), relations };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL dialects
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `postgres`, `pg`, `MySQL`, `MariaDB`, `mssql`, `SQL Server`, `tsql`… → a dialect, or `undefined`. */
export function parseDialect(value: unknown): SqlDialect | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (['postgresql', 'postgres', 'pg', 'pgsql', 'cockroachdb', 'redshift'].includes(v)) return 'postgresql';
  if (['mysql', 'mariadb'].includes(v)) return 'mysql';
  if (['sqlite', 'sqlite3'].includes(v)) return 'sqlite';
  if (['sqlserver', 'mssql', 'tsql', 'transactsql', 'azuresql'].includes(v)) return 'sqlserver';
  return undefined;
}

export function dialectLabel(d: SqlDialect): string {
  return SQL_DIALECTS.find((x) => x.id === d)?.label ?? d;
}

/**
 * Dialect for SQL about some tables: the relational engine most of them use, else the model's
 * (as the map's path mode picks it). A join between PostgreSQL tables stays PostgreSQL even when
 * the project also runs a MySQL database.
 */
export function dialectOf(model: Pick<SchemaModel, 'entities' | 'engines'>, ids: readonly string[] = []): SqlDialect {
  const wanted = new Set(ids);
  const counts = new Map<SqlDialect, number>();
  for (const e of model.entities) {
    if (!wanted.has(e.id)) continue;
    const d = dialectForEngine(e.engine);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best: SqlDialect | undefined;
  for (const [d, n] of counts) if (!best || n > counts.get(best)!) best = d;
  return best ?? defaultDialect(model);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Join plans
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type Join = Pick<JoinTree, 'tables' | 'steps'> & { weight?: number; unreachable?: readonly string[] };

/**
 * Longest chain `get_relations` / `dbnext_findRelations` look for between two tables by default
 * (customers → orders → order_items → products → product_tags → tags is 5).
 */
export const DEFAULT_MAX_JOINS = 6;

export interface JoinPlanOptions {
  /** Ways to list between two tables, the cheapest included (default 3, like the map's path mode). */
  alternatives?: number;
  /** Use relations inferred from naming (default true). */
  inferred?: boolean;
  /** Longest chain to accept, in joins (default: any). */
  maxJoins?: number;
}

export interface JoinPlan {
  /** The tables asked for: existing ids, deduplicated, in the given order. */
  tables: string[];
  /** Two tables: the cheapest path, then the alternatives. Three or more: the connecting tree. Empty when nothing connects them. */
  joins: Join[];
  /** Requested tables no relation connects to the others. */
  unreachable: string[];
}

/** How to join tables, through joinPath.ts: the same answer as the map's path mode. */
export function planJoins(model: Pick<SchemaModel, 'entities' | 'relations'>, ids: readonly string[], options: JoinPlanOptions = {}): JoinPlan {
  const idx = indexOf(model);
  const tables = [...new Set(ids)].filter((id) => idx.byId.has(id));
  const joinOptions = options.inferred === false ? { excludeKinds: ['inferred' as const] } : {};
  const fits = (j: Join) => options.maxJoins === undefined || j.steps.length <= options.maxJoins;
  if (tables.length < 2) return { tables, joins: [], unreachable: [] };
  if (tables.length === 2) {
    const paths: JoinPath[] = alternativePaths(model, tables[0], tables[1], Math.max(1, options.alternatives ?? 3), joinOptions).filter(fits);
    return { tables, joins: paths, unreachable: paths.length ? [] : [tables[1]] };
  }
  const tree = connectTables(model, tables, joinOptions);
  if (!tree || !tree.steps.length || !fits(tree)) return { tables, joins: [], unreachable: tables.slice(1) };
  return { tables, joins: [tree], unreachable: tree.unreachable };
}

function cols(list: readonly string[]): string {
  return list.length === 1 ? list[0] : `(${list.join(', ')})`;
}

/**
 * `FROM a` then one `JOIN b ON b.x = a.y` line per join (two through a many-to-many join table
 * that is not in the model), LEFT JOIN where a nullable foreign key is followed, identifiers
 * quoted for `dialect`. With `comments`, uncertain joins say so at the end of their line.
 */
export function joinClause(join: Join, model: ModelSlice, dialect: SqlDialect, comments = false): string[] {
  const idx = indexOf(model);
  const q = (name: string) => quoteIdentifier(name, dialect);
  const ref = (id: string) => {
    const e = idx.byId.get(id);
    if (!e) return q(id);
    return e.schema ? `${q(e.schema)}.${q(e.name)}` : q(e.name);
  };
  const on = (to: string, toCols: readonly string[], from: string, fromCols: readonly string[]) => {
    const n = Math.min(toCols.length, fromCols.length);
    if (!n) return '1 = 1 /* join columns unknown */';
    return Array.from({ length: n }, (_, i) => `${to}.${q(toCols[i])} = ${from}.${q(fromCols[i])}`).join(' AND ');
  };
  const note = (s: JoinStep) => {
    if (!comments) return '';
    const why = [s.kind === 'inferred' ? 'inferred from naming' : '', s.guessed ? 'columns guessed' : ''].filter(Boolean);
    return why.length ? ` -- ${why.join(', ')}` : '';
  };
  const lines = [`FROM ${ref(join.tables[0])}`];
  const kinds = joinKinds(join.steps);
  join.steps.forEach((s, i) => {
    const hj = s.hiddenJoinTable;
    if (hj?.name) {
      const jt = q(hj.name);
      lines.push(`${kinds[i]} ${jt} ON ${on(jt, hj.fromColumns, ref(s.from), s.fromColumns)}`);
      lines.push(`${kinds[i]} ${ref(s.to)} ON ${on(ref(s.to), s.toColumns, jt, hj.toColumns)}${note(s)}`);
    } else if (hj) {
      lines.push(`${kinds[i]} ${ref(s.to)} ON 1 = 1 /* many-to-many without a known join table */`);
    } else {
      lines.push(`${kinds[i]} ${ref(s.to)} ON ${on(ref(s.to), s.toColumns, ref(s.from), s.fromColumns)}${note(s)}`);
    }
  });
  return lines;
}

/** `users - orders - order_items - products`. */
export function joinRoute(join: Pick<Join, 'tables'>, model: ModelSlice): string {
  return join.tables.map((id) => entityName(model, id)).join(' - ');
}

/** `orders.user_id -> users.id (foreign key)`: one line per join step, foreign key holder first. */
export function joinStepText(step: JoinStep, model: ModelSlice): string {
  return `${describeStep(step, (id) => entityName(model, id))} (${stepTraits(step)})`;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** `3 joins, 1 inferred, guessed columns`. */
function joinTraits(join: Join): string {
  const parts = [plural(join.steps.length, 'join')];
  const inferred = join.steps.filter((s) => s.kind === 'inferred').length;
  if (inferred) parts.push(`${inferred} inferred`);
  if (join.steps.some((s) => s.guessed)) parts.push('guessed columns');
  return parts.join(', ');
}

export const UNCERTAIN_JOIN_NOTE = 'Some relations were inferred from column naming, not declared: verify them.';

export interface JoinTextOptions {
  dialect: SqlDialect;
  /** Add the full SELECT statement for the best join (find_join_path); otherwise only the FROM / JOIN clauses. */
  select?: boolean;
  /** Limit used by the search, mentioned when nothing was found. */
  maxJoins?: number;
  /** Inferred relations were left out of the search. */
  noInferred?: boolean;
}

/**
 * The plain-text answer to "how do I join these tables", shared by MCP (`find_join_path`,
 * `get_relations` with `to`) and the language model tools (`dbnext_findJoinPath`,
 * `dbnext_findRelations` with `to`).
 */
export function joinPlanText(model: Pick<SchemaModel, 'entities' | 'relations'>, plan: JoinPlan, options: JoinTextOptions): string {
  const names = plan.tables.map((id) => entityName(model, id));
  const excluded = options.noInferred ? ' (inferred relations excluded)' : '';
  if (!plan.joins.length) {
    const within = options.maxJoins !== undefined ? ` within ${plural(options.maxJoins, 'join')}` : '';
    return `No connection between ${names.join(' and ')}${within}${excluded}: no chain of known relations joins them. Do not invent a join; ask the user how they are related, or check that both live in the same database.`;
  }
  const lines: string[] = [];
  const best = plan.joins[0];
  if (plan.tables.length === 2) {
    const ways = plan.joins.length > 1 ? `; ${plural(plan.joins.length - 1, 'alternative')} below` : '';
    lines.push(`${names[0]} -> ${names[1]}: ${plural(best.steps.length, 'join')}, cheapest first (declared foreign keys preferred over ORM and inferred relations)${excluded}${ways}.`);
  } else {
    lines.push(`Joining ${names.join(', ')}: ${plural(best.steps.length, 'join')} across ${plural(best.tables.length, 'table')}${excluded}.`);
  }
  plan.joins.forEach((j, i) => {
    lines.push(`${plan.joins.length > 1 ? `${i + 1}. ` : ''}${joinRoute(j, model)} · ${joinTraits(j)}`);
    for (const s of j.steps) lines.push(`   ${joinStepText(s, model)}`);
    if (!options.select || i > 0) lines.push(`   ${joinClause(j, model, options.dialect).join(' ')}`);
  });
  if (plan.unreachable.length) lines.push(`Not connected to the others (left out): ${plan.unreachable.map((id) => entityName(model, id)).join(', ')}.`);
  if (options.select) {
    lines.push(`SQL${plan.joins.length > 1 ? ' for 1' : ''} (${dialectLabel(options.dialect)}):`);
    lines.push(toSelectSql(best, model, { dialect: options.dialect }));
  }
  if (plan.joins.some((j) => j.steps.some((s) => s.kind === 'inferred' || s.guessed))) lines.push(UNCERTAIN_JOIN_NOTE);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Delete impact (impactOf in joinPath.ts)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `orders.user_id -> users.id ON DELETE CASCADE`, `… ON DELETE not declared (inferred)`. */
export function impactEdgeText(model: ModelSlice, e: ImpactEdge): string {
  const from = `${entityName(model, e.from)}${e.fromColumns.length ? `.${cols(e.fromColumns)}` : ''}`;
  const to = `${entityName(model, e.to)}${e.toColumns.length ? `.${cols(e.toColumns)}` : ''}`;
  const action = e.action === 'unknown' ? 'ON DELETE not declared' : `ON DELETE ${DELETE_ACTION_LABELS[e.action]}`;
  const extra = [e.kind === 'inferred' ? 'inferred' : '', e.manyToMany ? 'many-to-many link' : ''].filter(Boolean);
  return `${from} -> ${to} ${action}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

/** Heading of an impact layer: `Referencing users directly` / `2 steps away`. */
export function impactLayerTitle(model: ModelSlice, impact: Impact, distance: number): string {
  return distance === 1 ? `Referencing ${entityName(model, impact.root)} directly` : `${distance} steps away`;
}

/**
 * Plain-text blast radius of deleting a row: the summary, then each dependent layer by layer with
 * its effect and the references it goes through. At most `maxTables` dependents are listed.
 */
export function impactText(model: ModelSlice, impact: Impact, maxTables = 60): string {
  const lines = [impact.summary];
  let shown = 0;
  impact.layers.forEach((layer, i) => {
    if (shown >= maxTables) return;
    lines.push(`${impactLayerTitle(model, impact, i + 1)} (${layer.length}):`);
    for (const n of layer) {
      if (shown >= maxTables) break;
      shown++;
      const via = n.via.map((e) => impactEdgeText(model, e)).join('; ');
      lines.push(`  ${entityName(model, n.id)}: ${IMPACT_EFFECT_LABELS[n.effect]}${via ? ` via ${via}` : ''}`);
    }
  });
  if (impact.nodes.length > shown) lines.push(`… ${plural(impact.nodes.length - shown, 'more dependent table')} not listed.`);
  for (const s of impact.selfReferences) lines.push(`Self reference: ${impactEdgeText(model, s)}`);
  for (const note of impact.notes) lines.push(`Note: ${note}`);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Schema Doctor (lint.ts)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface LintQuery {
  /** Only findings about this entity or the relations it takes part in. */
  entityId?: string;
  /** Lowest severity to report (default `info`: everything). */
  minSeverity?: LintSeverity;
  /** Rule levels configured by the user (`dbnext.lint.rules`). */
  rules?: Partial<Record<RuleId, RuleLevel>>;
}

const lintCache = new WeakMap<object, Map<string, LintFinding[]>>();

/** Schema Doctor findings, most severe first, then by location. Memoized per model and rule levels. */
export function lintFindings(model: SchemaModel, query: LintQuery = {}): LintFinding[] {
  const key = JSON.stringify(query.rules ?? {});
  let perRules = lintCache.get(model);
  if (!perRules) lintCache.set(model, (perRules = new Map()));
  let all = perRules.get(key);
  if (!all) perRules.set(key, (all = lintSchema(model, { rules: query.rules })));
  const min = severityRank(query.minSeverity ?? 'info');
  const id = query.entityId;
  const touches = (f: LintFinding) => {
    if (!id || f.entityId === id) return true;
    const r = f.relationId ? relationById(model, f.relationId) : undefined;
    return !!r && (r.from === id || r.to === id);
  };
  return all.filter((f) => severityRank(f.severity) >= min && touches(f)).sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
}

/** `db/schema.sql:12` (1-based), or `''` without a location. */
export function findingLocation(f: LintFinding): string {
  return f.ref ? `${f.ref.file}:${f.ref.line + 1}` : '';
}

/** Plain-text Schema Doctor report: a summary line, then one line per finding with its fix. */
export function lintText(findings: readonly LintFinding[], options: { limit?: number; scope?: string } = {}): string {
  const limit = options.limit ?? 50;
  const scope = options.scope ? ` for ${options.scope}` : '';
  const lines = [`Schema Doctor${scope}: ${lintSummary(findings)}.`];
  for (const f of findings.slice(0, limit)) {
    const where = findingLocation(f);
    lines.push(`${f.severity} ${f.rule}: ${f.message}${where ? ` · ${where}` : ''}`);
    if (f.hint) lines.push(`  Fix: ${f.hint}`);
  }
  if (findings.length > limit) lines.push(`… ${findings.length - limit} more not listed (raise the minimum severity or ask about one table).`);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Generated code, DDL and seed data (codegen/, sqlgen.ts, seed.ts)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Generated text the AI surfaces return is cut here (about 40 KB), so one answer cannot flood a model's context. */
export const MAX_GENERATED_CHARS = 40_000;
/** Most seed rows per table the AI surfaces generate (they read the rows as tokens). */
export const MAX_AI_SEED_ROWS = 20;
export const DEFAULT_AI_SEED_ROWS = 5;

export interface Generated {
  /** `Prisma (schema.prisma) for 5 tables`. */
  title: string;
  /** Code block language. */
  language: string;
  /** The generated text, cut at a line end when longer than the limit. */
  text: string;
  /** Characters left out; 0 when the text is complete. */
  omitted: number;
  /** What the generator wants the reader to know (skipped tables, capped rows…). */
  warnings: string[];
}

function bounded(text: string, max: number): { text: string; omitted: number } {
  if (text.length <= max) return { text, omitted: 0 };
  const cut = text.lastIndexOf('\n', max);
  const end = cut > max / 2 ? cut : max;
  return { text: text.slice(0, end), omitted: text.length - end };
}

/** A code generation target by id or label, ignoring case and punctuation (`Drizzle ORM`, `sqlalchemy`, `TypeScript`). */
export function codegenTargetOf(value: unknown): CodegenTarget | undefined {
  if (typeof value !== 'string') return undefined;
  const key = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
  const v = key(value);
  if (!v) return undefined;
  return CODEGEN_TARGETS.find((t) => t.id === v || key(t.label) === v) ?? CODEGEN_TARGETS.find((t) => key(t.label).startsWith(v));
}

function tableCount(model: SchemaModel, ids: readonly string[] | undefined): string {
  return plural(ids?.length ?? model.entities.filter((e) => !e.external).length, 'table');
}

/** Another technology's schema code for the same database (codegen/), optionally for some tables only. */
export function generateCodeFor(model: SchemaModel, target: CodegenTarget, ids?: readonly string[], max = MAX_GENERATED_CHARS): Generated {
  const out = bounded(generateCode(model, target.id, { entityIds: ids }), max);
  return { title: `${target.label} (${target.fileName}) for ${tableCount(model, ids)}`, language: target.language, ...out, warnings: [] };
}

/** CREATE statements for one SQL dialect (sqlgen.ts), optionally for some tables only. */
export function generateDdlFor(model: SchemaModel, dialect: SqlDialect, options: { ids?: readonly string[]; ifNotExists?: boolean } = {}, max = MAX_GENERATED_CHARS): Generated {
  const out = bounded(toDdl(model, { dialect, entityIds: options.ids, ifNotExists: options.ifNotExists }), max);
  return { title: `${dialectLabel(dialect)} DDL for ${tableCount(model, options.ids)} (generated from the scanned schema: review before running)`, language: 'sql', ...out, warnings: [] };
}

export interface SeedRequest {
  ids?: readonly string[];
  /** Rows per table, 1 to {@link MAX_AI_SEED_ROWS} (default {@link DEFAULT_AI_SEED_ROWS}). */
  rows?: number;
  dialect?: SqlDialect;
  format?: 'sql' | 'json';
  seed?: number;
}

/** Referentially valid sample rows (seed.ts), few per table: INSERT statements or JSON fixtures. */
export function generateSeedFor(model: SchemaModel, request: SeedRequest = {}, max = MAX_GENERATED_CHARS): Generated {
  const rows = Math.max(1, Math.min(MAX_AI_SEED_ROWS, Math.floor(request.rows ?? DEFAULT_AI_SEED_ROWS) || DEFAULT_AI_SEED_ROWS));
  const r = generateSeed(model, { rows, entityIds: request.ids, dialect: request.dialect ?? dialectOf(model, request.ids), format: request.format, seed: request.seed });
  const total = r.tables.reduce((n, t) => n + t.rows, 0);
  const what = r.format === 'json' ? 'JSON fixtures' : `${dialectLabel(r.dialect)} INSERT statements`;
  // The SQL script lists the warnings in its header; JSON has no place for them.
  const warnings = r.format === 'json' ? r.warnings : [];
  return { title: `Seed data for ${plural(r.tables.length, 'table')}, ${plural(total, 'row')} (${what})`, language: r.format === 'json' ? 'json' : 'sql', ...bounded(r.text, max), warnings };
}

/** The plain-text answer of the generation tools: title, warnings, the code block, and how much was cut. */
export function generatedText(g: Generated): string {
  const fence = fenceFor(g.text);
  const lines = [`${g.title}:`];
  if (g.warnings.length) lines.push(...g.warnings.slice(0, 10).map((w) => `Note: ${w}`));
  lines.push(`${fence}${g.language}`, g.text.replace(/\n$/, ''), fence);
  if (g.omitted) lines.push(`Truncated: ${g.omitted} more characters not shown (limit ${Math.round(MAX_GENERATED_CHARS / 1000)} KB). Ask for fewer tables to get the rest.`);
  return lines.join('\n');
}
