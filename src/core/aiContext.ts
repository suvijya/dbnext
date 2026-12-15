/**
 * Schema context for language models: picks the tables relevant to a question and renders them as
 * compact, DDL-like text (PK / FK markers, nullability, enum values, explicit join conditions)
 * within a character budget.
 *
 * Used by the `@dbnext` chat participant and the language model tools. The model only ever sees
 * what this module renders, so it must be faithful (only real names, exactly as resolved) and
 * deterministic (same model + question → same text, which keeps answers reproducible and tests
 * stable). Pure TypeScript: no Node / VS Code APIs.
 */

import { ENGINES, type Column, type Entity, type EngineId, type EnumDef, type Relation, type SchemaModel } from './model';
import { columnType, isUncertain, provenanceSummary, qualifiedName, summaryText } from './format';
import { singularize, words } from './naming';
import { columnNote, tableNote, type Notes } from './notes';
import { dialectOf, entityName, joinClause, joinRoute, planJoins } from './schemaQuery';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Terms and stems
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Grammar words that never identify a table or column. */
const STOPWORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'to', 'in', 'on', 'at', 'by', 'with', 'from', 'into', 'and', 'or', 'not', 'no',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'do', 'does', 'did', 'has', 'have', 'had', 'can', 'could',
  'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'i', 'me', 'my', 'we', 'our', 'you', 'your', 'it',
  'its', 'they', 'them', 'their', 'this', 'that', 'these', 'those', 'there', 'here', 'what', 'which', 'who',
  'whom', 'whose', 'when', 'where', 'why', 'how', 'all', 'any', 'each', 'every', 'some', 'many', 'much', 'more',
  'most', 'less', 'least', 'than', 'then', 'as', 'if', 'else', 'per', 'via', 'about', 'between', 'over', 'under',
  'up', 'down', 'out', 'only', 'also', 'just', 'please', 'show', 'list', 'give', 'get', 'find', 'tell', 'explain',
  'write', 'make', 'want', 'need', 'use', 'used', 'using', 'like', 'so', 'such', 'one', 'two', 'top', 'first', 'last',
]);

/**
 * Words that describe schemas in general ("the id column of the users table"). They are kept for
 * whole-name matches (a table really called `records`) but never score partial or column matches,
 * otherwise every table would match "id".
 */
const GENERIC = new Set([
  'id', 'ids', 'uuid', 'key', 'keys', 'table', 'tables', 'column', 'columns', 'field', 'fields', 'row', 'rows',
  'record', 'records', 'entity', 'entities', 'model', 'models', 'schema', 'schemas', 'database', 'databases', 'db',
  'sql', 'query', 'queries', 'select', 'join', 'joins', 'relation', 'relations', 'relationship', 'relationships',
  'data', 'value', 'values', 'type', 'types', 'count', 'number', 'name', 'names',
]);

/**
 * Crude, symmetric stem: singular form (Rails inflection), then `-ing` / `-ed` removed, doubled
 * final consonant collapsed and a final `e` dropped, so that `ordered`, `orders` and `order` meet,
 * as do `shipping` / `shipped` / `ship` and `purchases` / `purchased`. Only ever compared with
 * other stems, never shown.
 */
export function stem(word: string): string {
  const key = word.toLowerCase();
  let s = stemCache.get(key);
  if (s === undefined) {
    // Every column of every table is stemmed per question: memoize (names repeat a lot), bounded.
    if (stemCache.size >= 50_000) stemCache.clear();
    stemCache.set(key, (s = computeStem(key)));
  }
  return s;
}

const stemCache = new Map<string, string>();

function computeStem(word: string): string {
  let w = word;
  if (w.length <= 2 || /\d/.test(w)) return w;
  w = singularize(w);
  if (w.endsWith('ing') && w.length >= 6) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length >= 5) w = w.slice(0, -2);
  if (w.length >= 4 && /([b-df-hj-np-tv-z])\1$/.test(w)) w = w.slice(0, -1);
  if (w.length >= 4 && w.endsWith('e')) w = w.slice(0, -1);
  return w;
}

/** Lower-case words of an identifier or sentence: `orderItems` → `order`, `items`. */
function lowerWords(text: string): string[] {
  return words(text).map((w) => w.toLowerCase());
}

/** Stems of an identifier, in order: `OrderItems` → `order`, `item`. */
export function nameStems(name: string): string[] {
  return lowerWords(name).map(stem);
}

export interface QuestionTerms {
  /** Stems of every word, in order (used to find multi-word names such as "order items"). */
  sequence: string[];
  /** Distinct stems of the meaningful words (no grammar or generic schema words). */
  terms: string[];
}

/** Splits a question into stems. Identifiers inside it are split too (`orderItems`, `order_items`). */
export function questionTerms(question: string): QuestionTerms {
  const all = lowerWords(question);
  const sequence = all.filter((w) => !STOPWORDS.has(w)).map(stem);
  const terms: string[] = [];
  for (const w of all) {
    if (STOPWORDS.has(w) || GENERIC.has(w) || w.length < 2) continue;
    const s = stem(w);
    if (!terms.includes(s)) terms.push(s);
  }
  return { sequence, terms };
}

/** `needle` occurs as a contiguous run inside `hay`. */
function containsRun(hay: readonly string[], needle: readonly string[]): boolean {
  if (!needle.length || needle.length > hay.length) return false;
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Relevance
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface ScoredEntity {
  id: string;
  /** Final score: direct match + share of the scores of matched neighbours. */
  score: number;
  /** Score from the entity's own names, columns and comments. 0 for neighbours only. */
  direct: number;
  /** Columns whose names matched a term (kept when the table is rendered compactly). */
  columns: string[];
}

/** Whole-name match of a table or model name inside the question, longer names score higher. */
const PHRASE_SCORE = 12;
const NAME_WORD_SCORE = 5;
const MODEL_WORD_SCORE = 4;
const COLUMN_NAME_SCORE = 3;
const COLUMN_WORD_SCORE = 2;
const SCHEMA_SCORE = 2;
const ENUM_VALUE_SCORE = 2;
const COMMENT_SCORE = 1.5;
/** Neighbours inherit this share of each matched neighbour's score (join tables between two matches add up). */
const NEIGHBOUR_SHARE = 0.25;

function byScoreThenName(byId: ReadonlyMap<string, Entity>) {
  return (a: ScoredEntity, b: ScoredEntity) => b.score - a.score || compareIds(byId, a.id, b.id);
}

function compareIds(byId: ReadonlyMap<string, Entity>, a: string, b: string): number {
  const na = byId.get(a);
  const nb = byId.get(b);
  const ka = na ? qualifiedName(na).toLowerCase() : a;
  const kb = nb ? qualifiedName(nb).toLowerCase() : b;
  return ka < kb ? -1 : ka > kb ? 1 : a < b ? -1 : a > b ? 1 : 0;
}

/** Ids of the entities connected to each entity by a relation (both directions, plus many-to-many join tables). */
export function neighbourMap(relations: readonly Relation[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    let s = map.get(a);
    if (!s) map.set(a, (s = new Set()));
    s.add(b);
  };
  for (const r of relations) {
    link(r.from, r.to);
    link(r.to, r.from);
    if (r.through) {
      link(r.from, r.through);
      link(r.through, r.from);
      link(r.to, r.through);
      link(r.through, r.to);
    }
  }
  return map;
}

function directScore(e: Entity, q: QuestionTerms, enums: ReadonlyMap<string, EnumDef>, notes: Notes | undefined): { score: number; columns: string[] } {
  let score = 0;
  const covered = new Set<string>();
  // Whole table / model names ("order items", "OrderItem", "order_items").
  const names = [e.name, ...e.modelNames.map((m) => m.replace(/^.*[.:\\/]/, ''))];
  let best = 0;
  for (const n of names) {
    const stems = nameStems(n);
    if (containsRun(q.sequence, stems)) {
      best = Math.max(best, PHRASE_SCORE + 2 * (stems.length - 1));
      for (const s of stems) covered.add(s);
    }
  }
  score += best;

  const nameStemSet = new Set(nameStems(e.name));
  const modelStemSet = new Set(e.modelNames.flatMap((m) => nameStems(m.replace(/^.*[.:\\/]/, ''))));
  const schemaStems = new Set(e.schema ? nameStems(e.schema) : []);
  const columnStems = e.columns.map((c) => ({ c, stems: nameStems(c.name) }));
  const comment = [e.comment ?? '', tableNote(notes, e.id) ?? ''].join(' ');
  const commentStems = new Set(lowerWords(comment).map(stem));
  const matchedColumns: string[] = [];

  for (const t of q.terms) {
    let s = 0;
    if (!covered.has(t)) {
      if (nameStemSet.has(t)) s = Math.max(s, NAME_WORD_SCORE);
      if (modelStemSet.has(t)) s = Math.max(s, MODEL_WORD_SCORE);
      if (schemaStems.has(t)) s = Math.max(s, SCHEMA_SCORE);
    }
    for (const { c, stems } of columnStems) {
      let cs = 0;
      if (stems.length === 1 && stems[0] === t) cs = COLUMN_NAME_SCORE;
      else if (stems.includes(t)) cs = COLUMN_WORD_SCORE;
      if (!cs && c.enumRef) {
        const en = enums.get(c.enumRef);
        if (en?.values.some((v) => nameStems(v).includes(t))) cs = ENUM_VALUE_SCORE;
      }
      if (!cs && c.comment && lowerWords(c.comment).map(stem).includes(t)) cs = COMMENT_SCORE;
      if (cs) {
        if (!matchedColumns.includes(c.name)) matchedColumns.push(c.name);
        s = Math.max(s, cs);
      }
    }
    if (!s && commentStems.has(t)) s = COMMENT_SCORE;
    score += s;
  }
  return { score, columns: matchedColumns };
}

/**
 * Scores every entity against a question: names (with singular / plural / case / stem variants),
 * then columns, enum values and comments; neighbours of matches get a share of their score so a
 * join table between two matched tables ranks above an unrelated weak match. Sorted by score,
 * then name. Entities scoring 0 are omitted.
 */
export function scoreEntities(model: Pick<SchemaModel, 'entities' | 'relations' | 'enums'>, question: string, notes?: Notes): ScoredEntity[] {
  const q = questionTerms(question);
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const enums = new Map(model.enums.map((e) => [e.id, e]));
  const scored = new Map<string, ScoredEntity>();
  for (const e of model.entities) {
    const d = directScore(e, q, enums, notes);
    scored.set(e.id, { id: e.id, score: d.score, direct: d.score, columns: d.columns });
  }
  const neighbours = neighbourMap(model.relations);
  for (const [id, s] of scored) {
    if (!s.direct) continue;
    for (const n of neighbours.get(id) ?? []) {
      const target = scored.get(n);
      if (target) target.score += s.direct * NEIGHBOUR_SHARE;
    }
  }
  return [...scored.values()].filter((s) => s.score > 0).sort(byScoreThenName(byId));
}

/** Entities ordered by number of relations (most connected first), then name: the fallback when nothing matches. */
export function centralEntities(model: Pick<SchemaModel, 'entities' | 'relations'>): string[] {
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const degree = new Map<string, number>();
  for (const r of model.relations) {
    degree.set(r.from, (degree.get(r.from) ?? 0) + 1);
    if (r.to !== r.from) degree.set(r.to, (degree.get(r.to) ?? 0) + 1);
  }
  return model.entities
    .map((e) => ({ id: e.id, score: (degree.get(e.id) ?? 0) + (e.external ? -0.5 : 0), direct: 0, columns: [] }))
    .sort(byScoreThenName(byId))
    .map((s) => s.id);
}

export interface Selection {
  /** Entity ids in relevance order: direct matches and their neighbours, or central tables when nothing matched. */
  ids: string[];
  /** Entities that matched the question directly, best first. */
  matched: string[];
  /** Matched column names per entity id. */
  columns: Map<string, string[]>;
}

/** Relevant entities for a question (see {@link scoreEntities}); falls back to the most connected tables. */
export function selectEntities(model: Pick<SchemaModel, 'entities' | 'relations' | 'enums'>, question: string, notes?: Notes): Selection {
  const scored = scoreEntities(model, question, notes);
  const matched = scored.filter((s) => s.direct > 0).sort(byScoreThenName(new Map(model.entities.map((e) => [e.id, e])))).map((s) => s.id);
  const columns = new Map(scored.filter((s) => s.columns.length).map((s) => [s.id, s.columns]));
  if (!matched.length) return { ids: centralEntities(model), matched: [], columns };
  return { ids: scored.map((s) => s.id), matched, columns };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL dialect
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SqlDialect {
  /** Main relational engine, or the main document engine when there is no relational one. */
  engine?: EngineId;
  /** `PostgreSQL`, `MySQL`… or `standard SQL` when no engine was detected. */
  label: string;
  /** `false` when the project only uses document / key-value stores (no SQL). */
  relational: boolean;
  /** Other databases the project uses. */
  others: string[];
}

/**
 * The dialect queries should be written in: the relational engine used by most of the given
 * entities (all entities when none are given), ties broken by the scanner's engine order (most
 * evidence first).
 */
export function sqlDialect(model: Pick<SchemaModel, 'entities' | 'engines'>, entityIds?: readonly string[]): SqlDialect {
  const wanted = entityIds?.length ? new Set(entityIds) : undefined;
  const usage = new Map<EngineId, number>();
  for (const e of model.entities) if (e.engine && (!wanted || wanted.has(e.id))) usage.set(e.engine, (usage.get(e.engine) ?? 0) + 1);
  const order = (ids: EngineId[]) => ids.sort((a, b) => (usage.get(b) ?? 0) - (usage.get(a) ?? 0) || engineRank(model, a) - engineRank(model, b));
  const known = [...new Set<EngineId>([...model.engines.map((e) => e.id), ...usage.keys()])];
  const relational = order(known.filter((id) => ENGINES[id]?.category === 'relational'));
  const label = (id: EngineId) => ENGINES[id]?.label ?? id;
  if (relational.length) {
    const main = relational[0];
    return { engine: main, label: label(main), relational: true, others: known.filter((id) => id !== main).map(label) };
  }
  const other = order(known.filter((id) => !!ENGINES[id]));
  if (other.length) return { engine: other[0], label: label(other[0]), relational: false, others: other.slice(1).map(label) };
  return { label: 'standard SQL', relational: true, others: [] };
}

function engineRank(model: Pick<SchemaModel, 'engines'>, id: EngineId): number {
  const i = model.engines.findIndex((e) => e.id === id);
  return i < 0 ? model.engines.length : i;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────────────────────

const PLAIN_IDENT = /^[A-Za-z_][A-Za-z0-9_$]*$/;

/** Identifier as it would be written in SQL: bare when plain, otherwise double-quoted. */
export function sqlIdent(name: string): string {
  return PLAIN_IDENT.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

/** `billing.invoices`, quoting each part only when needed. */
export function entityRef(e: Pick<Entity, 'name' | 'schema'>): string {
  return e.schema ? `${sqlIdent(e.schema)}.${sqlIdent(e.name)}` : sqlIdent(e.name);
}

function oneLine(text: string, max: number): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function enumValues(en: EnumDef, max = 15): string {
  const shown = en.values.slice(0, max).map((v) => `'${v.replace(/'/g, "''")}'`);
  if (en.values.length > max) shown.push(`…+${en.values.length - max}`);
  return `ENUM(${shown.join(', ')})`;
}

export interface RenderOptions {
  /** Add `defined in file:line` to each table. Default `true`. */
  locations?: boolean;
  /** User notes from `.dbnext/notes.json`, shown next to schema comments. */
  notes?: Notes;
}

interface RenderContext {
  byId: ReadonlyMap<string, Entity>;
  enums: ReadonlyMap<string, EnumDef>;
  options: RenderOptions;
}

function refName(ctx: RenderContext, id: string): string {
  const e = ctx.byId.get(id);
  return e ? entityRef(e) : sqlIdent(id);
}

function columnLine(ctx: RenderContext, e: Entity, c: Column): string {
  const parts = [`  ${sqlIdent(c.name)}`, columnType(c) || '?'];
  if (c.primaryKey) parts.push('PK');
  else if (!c.nullable) parts.push('NOT NULL');
  if (c.unique && !c.primaryKey) parts.push('UNIQUE');
  if (c.generated) parts.push('GENERATED');
  if (c.default !== undefined && c.default !== '') parts.push(`DEFAULT ${oneLine(c.default, 40)}`);
  if (c.references) {
    const target = `${refName(ctx, c.references.entity)}.${c.references.column ? sqlIdent(c.references.column) : '?'}`;
    parts.push(`FK -> ${target}${c.references.inferred ? ' (inferred)' : ''}`);
  }
  const en = c.enumRef ? ctx.enums.get(c.enumRef) : undefined;
  if (en) parts.push(enumValues(en));
  const remarks: string[] = [];
  if (c.comment) remarks.push(oneLine(c.comment, 100));
  const note = columnNote(ctx.options.notes, e.id, c.name);
  if (note) remarks.push(`note: ${oneLine(note, 100)}`);
  if (c.provenance && isUncertain(c.provenance)) remarks.push(provenanceSummary(c.provenance).toLowerCase());
  return remarks.length ? `${parts.join(' ')} -- ${remarks.join('; ')}` : parts.join(' ');
}

function entityHeader(ctx: RenderContext, e: Entity): string[] {
  const kind = e.kind === 'view' ? 'VIEW' : e.kind === 'collection' ? 'COLLECTION' : 'TABLE';
  const lines = [`${kind} ${entityRef(e)}`];
  const meta: string[] = [];
  if (e.joinTable) meta.push('join table');
  if (e.external) meta.push('external: referenced but not defined in the scanned files');
  if (e.modelNames.length) meta.push(`model ${e.modelNames.join(', ')}`);
  if (ctx.options.locations !== false && e.source) meta.push(`defined in ${e.source.file}:${e.source.line + 1}`);
  if (e.provenance && isUncertain(e.provenance)) meta.push(provenanceSummary(e.provenance).toLowerCase());
  if (meta.length) lines.push(`  -- ${meta.join('; ')}`);
  if (e.comment) lines.push(`  -- ${oneLine(e.comment, 200)}`);
  const note = tableNote(ctx.options.notes, e.id);
  if (note) lines.push(`  -- note: ${oneLine(note, 200)}`);
  return lines;
}

/**
 * DDL-like block of one entity. `full` lists every column and the indexes; `compact` keeps key
 * columns and the `keep` columns only, and says how many were left out.
 */
function renderEntityBlock(ctx: RenderContext, e: Entity, mode: 'full' | 'compact', keep: readonly string[] = []): string {
  const lines = entityHeader(ctx, e);
  const cols = mode === 'full' ? e.columns : e.columns.filter((c) => c.primaryKey || c.references || c.unique || keep.includes(c.name));
  for (const c of cols) lines.push(columnLine(ctx, e, c));
  if (!e.columns.length) lines.push('  -- no columns declared in the scanned files');
  if (mode === 'compact' && cols.length < e.columns.length) lines.push(`  -- … ${e.columns.length - cols.length} more columns not shown`);
  if (mode === 'full') {
    for (const ix of e.indexes) {
      if (ix.columns.length === 1 && ix.unique && e.columns.some((c) => c.name === ix.columns[0] && (c.unique || c.primaryKey))) continue;
      lines.push(`  ${ix.unique ? 'UNIQUE' : 'INDEX'}${ix.name ? ` ${sqlIdent(ix.name)}` : ''} (${ix.columns.map(sqlIdent).join(', ')})`);
    }
  }
  return lines.join('\n');
}

/**
 * DDL-like text of one entity: `full` (used by `/explain` and the describe tool) or `compact`
 * (key columns plus `keep`), exactly as {@link buildSchemaContext} renders it.
 */
export function renderEntity(
  model: Pick<SchemaModel, 'entities' | 'enums'>,
  entity: Entity,
  options: RenderOptions = {},
  mode: 'full' | 'compact' = 'full',
  keep: readonly string[] = [],
): string {
  return renderEntityBlock(renderContext(model, options), entity, mode, keep);
}

function renderContext(model: Pick<SchemaModel, 'entities' | 'enums'>, options: RenderOptions): RenderContext {
  return { byId: new Map(model.entities.map((e) => [e.id, e])), enums: new Map(model.enums.map((e) => [e.id, e])), options };
}

function joinCondition(ctx: RenderContext, r: Relation): string | undefined {
  if (!r.fromColumns.length || r.fromColumns.length !== r.toColumns.length) return undefined;
  const from = refName(ctx, r.from);
  const to = refName(ctx, r.to);
  return r.fromColumns.map((c, i) => `${from}.${sqlIdent(c)} = ${to}.${sqlIdent(r.toColumns[i])}`).join(' AND ');
}

/** One line per relation, written as the join condition to use: `posts.author_id = users.id -- many-to-one, FK`. */
export function relationLine(model: Pick<SchemaModel, 'entities' | 'enums'>, r: Relation): string {
  return relationLineIn(renderContext(model, {}), r);
}

function relationLineIn(ctx: RenderContext, r: Relation): string {
  const kind = r.kind === 'foreign-key' ? 'FK' : r.kind === 'orm' ? 'ORM association' : 'inferred from naming, not declared';
  const extra = [r.cardinality, kind];
  if (r.optional && r.cardinality !== 'many-to-many') extra.push('optional');
  if (r.onDelete) extra.push(`ON DELETE ${r.onDelete}`);
  if (r.cardinality === 'many-to-many') {
    // `fromColumns` / `toColumns` of a many-to-many are the key columns of each side, not a join
    // condition between them: the join goes through the join table's own foreign keys.
    const via = r.through
      ? ` via ${refName(ctx, r.through)} (join through its foreign keys)`
      : r.throughName
        ? ` via join table ${sqlIdent(r.throughName)} (not in the scanned schema; its columns are unknown)`
        : ' (join table unknown)';
    return `${refName(ctx, r.from)} <-> ${refName(ctx, r.to)}${via} -- ${extra.join(', ')}`;
  }
  const cond = joinCondition(ctx, r);
  if (cond) return `${cond} -- ${extra.join(', ')}`;
  if (r.fromColumns.length) {
    const cols = r.fromColumns.length === 1 ? sqlIdent(r.fromColumns[0]) : `(${r.fromColumns.map(sqlIdent).join(', ')})`;
    return `${refName(ctx, r.from)}.${cols} -> ${refName(ctx, r.to)} -- ${extra.join(', ')}; referenced columns unknown`;
  }
  return `${refName(ctx, r.from)} -> ${refName(ctx, r.to)} -- ${extra.join(', ')}; join columns unknown`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Context builder
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface ContextOptions extends RenderOptions {
  /** Maximum length of the rendered text in characters. Default 12 000. */
  budget?: number;
  /** Maximum number of entities. Default 60. */
  maxEntities?: number;
  /** Entities to put first, before the relevance order (e.g. the table being explained). */
  focus?: readonly string[];
}

export interface SchemaContext {
  /** DDL-like text: header, entity blocks, then the join conditions between the included entities. */
  text: string;
  /** Included entity ids, in rendered order. */
  entityIds: string[];
  /** Entities that matched the question directly (a subset of `entityIds`, best first). */
  matched: string[];
  /** Entities rendered compactly (key columns only) to fit the budget. */
  compacted: string[];
  /** Relevant entities left out because of the budget or `maxEntities`. */
  omitted: number;
}

const DEFAULT_BUDGET = 12_000;
const RELATIONS_HEADER = '-- Relations (join conditions; use only these to join):';

/**
 * Builds the schema context for a question. Tables are added in relevance order while they fit
 * the budget: a table that does not fit is rendered compactly (key and matched columns only), and
 * skipped when even that does not fit, so a table is never cut in half. Each table brings the
 * join conditions to the tables already included; they are listed after the tables.
 */
export function buildSchemaContext(model: SchemaModel, question: string, options: ContextOptions = {}): SchemaContext {
  const budget = Math.max(0, options.budget ?? DEFAULT_BUDGET);
  const maxEntities = Math.max(1, options.maxEntities ?? 60);
  const ctx = renderContext(model, options);
  const selection = selectEntities(model, question, options.notes);
  const focus = (options.focus ?? []).filter((id) => ctx.byId.has(id));
  const order = [...new Set([...focus, ...selection.ids])];

  const dialect = sqlDialect(model);
  const total = model.entities.length;
  const header = (shown: number) => {
    const lines = [`-- Schema of ${oneLine(model.workspaceName, 80)}: ${summaryText(model)}`];
    const others = dialect.others.length ? ` (also: ${dialect.others.join(', ')})` : '';
    lines.push(`-- Database: ${dialect.engine ? dialect.label : 'not detected'}${others}`);
    lines.push(`-- Showing ${shown} of ${total} entities${selection.matched.length ? ', most relevant to the question first' : ''}.`);
    return lines.join('\n');
  };

  // The header's length only grows with the digits of `shown`, which never exceed those of `total`.
  let used = header(total).length + 1;
  const blocks: string[] = [];
  const relLines: string[] = [];
  const included = new Set<string>();
  const compacted: string[] = [];
  const relationsByEnd = new Map<string, Relation[]>();
  for (const r of model.relations) {
    for (const end of new Set([r.from, r.to, ...(r.through ? [r.through] : [])])) {
      let list = relationsByEnd.get(end);
      if (!list) relationsByEnd.set(end, (list = []));
      list.push(r);
    }
  }
  const seenRelations = new Set<string>();

  if (used <= budget) {
    for (const id of order) {
      if (included.size >= maxEntities) break;
      const e = ctx.byId.get(id);
      if (!e) continue;
      // Relations this table adds: those whose every end is already included (or is this table).
      const newRels = (relationsByEnd.get(id) ?? []).filter((r) => {
        if (seenRelations.has(r.id)) return false;
        const ends = [r.from, r.to, ...(r.through ? [r.through] : [])];
        return ends.every((x) => x === id || included.has(x));
      });
      const lines = newRels.map((r) => relationLineIn(ctx, r));
      const relCost = lines.reduce((n, l) => n + l.length + 1, 0) + (lines.length && !relLines.length ? RELATIONS_HEADER.length + 1 : 0);
      const keep = selection.columns.get(id) ?? [];
      let block = renderEntityBlock(ctx, e, 'full');
      let compact = false;
      if (used + block.length + 1 + relCost > budget) {
        block = renderEntityBlock(ctx, e, 'compact', keep);
        compact = true;
      }
      if (used + block.length + 1 + relCost > budget) continue;
      used += block.length + 1 + relCost;
      blocks.push(block);
      relLines.push(...lines);
      for (const r of newRels) seenRelations.add(r.id);
      included.add(id);
      if (compact) compacted.push(id);
    }
  }

  const entityIds = order.filter((id) => included.has(id));
  const parts = [header(entityIds.length), ...blocks];
  if (relLines.length) parts.push(RELATIONS_HEADER, ...relLines);
  const text = budget > 0 && used <= budget ? parts.join('\n') : '';
  const relevant = selection.matched.length ? order.length : total;
  return {
    text,
    entityIds,
    matched: selection.matched.filter((id) => included.has(id)),
    compacted,
    omitted: Math.max(0, relevant - entityIds.length),
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Join paths for SQL requests
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Most tables `/sql` plans joins between. */
const MAX_JOIN_TERMINALS = 4;
/** A table joins the plan when its direct score is at least this share of the best one. */
const JOIN_TERMINAL_SHARE = 0.5;

/**
 * The tables a request is mainly about, for join planning: defined entities that matched the
 * request directly and score at least {@link JOIN_TERMINAL_SHARE} of the best match, so a column
 * or a join table that happens to share a word (`product_tags` for "products") does not drag its
 * table into the join; join tables come in as intermediate steps anyway. Best first.
 */
export function joinTerminals(model: Pick<SchemaModel, 'entities' | 'relations' | 'enums'>, question: string, notes?: Notes): string[] {
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const direct = scoreEntities(model, question, notes)
    .filter((s) => s.direct > 0 && byId.get(s.id) && !byId.get(s.id)!.external)
    .sort((a, b) => b.direct - a.direct || compareIds(byId, a.id, b.id));
  if (!direct.length) return [];
  const floor = direct[0].direct * JOIN_TERMINAL_SHARE;
  return direct
    .filter((s, i) => s.direct >= floor && (i === 0 || !byId.get(s.id)!.joinTable))
    .slice(0, MAX_JOIN_TERMINALS)
    .map((s) => s.id);
}

export interface JoinPathsContext {
  /** SQL comment lines with the join chains, or `''` when the request names fewer than two connected tables. */
  text: string;
  /** Every table on the chains (put them in the schema context so the model sees their columns). */
  tables: string[];
}

/**
 * The exact join chains (joinPath.ts, as the map's path mode finds them) between the tables a SQL
 * request is about, as comment lines appended to the schema context: the model then copies real
 * join conditions instead of guessing a route between two tables that are several joins apart.
 */
export function joinPathsContext(model: SchemaModel, question: string, notes?: Notes): JoinPathsContext {
  const terminals = joinTerminals(model, question, notes);
  if (terminals.length < 2 || !sqlDialect(model, terminals).relational) return { text: '', tables: [] };
  const plan = planJoins(model, terminals, { alternatives: 2 });
  const names = (ids: readonly string[]) => ids.map((id) => entityName(model, id)).join(', ');
  if (!plan.joins.length) {
    return { text: `-- No chain of known relations joins ${names(terminals)}: do not invent a join between them.`, tables: [] };
  }
  const dialect = dialectOf(model, terminals);
  const lines = [`-- Join paths between ${names(plan.tables)} (cheapest first; declared foreign keys preferred; LEFT JOIN where the foreign key is nullable):`];
  plan.joins.forEach((j, i) => {
    lines.push(`-- ${i ? `Alternative ${i}` : 'Path'}: ${joinRoute(j, model)}`);
    for (const line of joinClause(j, model, dialect, true)) lines.push(`--   ${line}`);
  });
  if (plan.unreachable.length) lines.push(`-- No known relation connects ${names(plan.unreachable)} to the other tables: do not invent a join.`);
  return { text: lines.join('\n'), tables: [...new Set(plan.joins.flatMap((j) => j.tables))] };
}
