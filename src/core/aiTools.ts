/**
 * Schema lookups for AI chat: the logic behind the language model tools (`dbnext_schemaOverview`,
 * `dbnext_describeTable`, `dbnext_searchSchema`, `dbnext_findRelations`) and the local `/find`
 * and `/explain` lookups of the `@dbnext` chat participant.
 *
 * Results are compact plain text meant for a language model: real names exactly as resolved,
 * deterministic order, bounded size. Tool inputs come from a model and are validated here.
 * Pure TypeScript: no Node / VS Code APIs.
 */

import { buildSchemaContext, entityRef, nameStems, relationLine, renderEntity, sqlDialect, sqlIdent, type RenderOptions } from './aiContext';
import { columnType, entityKindLabel, provenanceTextLines, qualifiedName, relationsByEntity, summaryText } from './format';
import { ENGINES, SOURCE_LABELS, type Column, type Entity, type Relation, type SchemaModel, type SourceRef } from './model';
import type { Notes } from './notes';
import type { MapStatus } from './protocol';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Finding entities by name
// ─────────────────────────────────────────────────────────────────────────────────────────────

function lower(s: string): string {
  return s.toLowerCase();
}

/** Strips quotes / backticks / brackets and a trailing "table" word: `"Users" table` → `Users`. */
function cleanName(text: string): string {
  return text
    .trim()
    .replace(/^(the|table|collection|view|model)\s+/i, '')
    .replace(/\s+(table|collection|view|model)$/i, '')
    .replace(/["'`[\]]/g, '')
    .trim();
}

function stemKey(name: string): string {
  return nameStems(name).join(' ');
}

/**
 * Finds an entity by id, qualified name, table name, ORM model name, or a singular / plural /
 * case variant of them (`User`, `users`, `order_item`, `OrderItems`, `billing.invoices`).
 * Defined entities win over external placeholders, then the default schema, then the id order.
 */
export function findEntity(model: Pick<SchemaModel, 'entities'>, name: string): Entity | undefined {
  const n = cleanName(name);
  if (!n) return undefined;
  const key = lower(n);
  const rank = (list: Entity[]) =>
    [...list].sort((a, b) => Number(!!a.external) - Number(!!b.external) || Number(!!a.schema) - Number(!!b.schema) || (a.id < b.id ? -1 : 1))[0];
  const tests: ((e: Entity) => boolean)[] = [
    (e) => e.id === key,
    (e) => lower(qualifiedName(e)) === key,
    (e) => lower(e.name) === key,
    (e) => e.modelNames.some((m) => lower(m) === key || lower(m.replace(/^.*[.:\\/]/, '')) === key),
  ];
  for (const test of tests) {
    const hits = model.entities.filter(test);
    if (hits.length) return rank(hits);
  }
  const sk = stemKey(n.replace(/^.*\./, ''));
  if (!sk) return undefined;
  const hits = model.entities.filter((e) => stemKey(e.name) === sk || e.modelNames.some((m) => stemKey(m.replace(/^.*[.:\\/]/, '')) === sk));
  return hits.length ? rank(hits) : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Search
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SearchHit {
  kind: 'table' | 'column';
  entityId: string;
  /** Column name for column hits. */
  column?: string;
  /** `users` or `users.email`. */
  label: string;
  /** Short description: kind and column count, or column type and keys. */
  detail: string;
  source?: SourceRef;
  score: number;
}

function textScore(name: string, query: string, stems: readonly string[]): number {
  const n = lower(name);
  if (n === query) return 100;
  if (stems.length && stemKey(name) === stems.join(' ')) return 90;
  if (n.startsWith(query)) return 70;
  if (n.includes(query)) return 50;
  if (stems.length) {
    const own = nameStems(name);
    if (stems.every((s) => own.includes(s))) return 40;
  }
  return 0;
}

function columnDetail(c: Column, model: Pick<SchemaModel, 'entities'>): string {
  const parts = [columnType(c) || 'type unknown'];
  if (c.primaryKey) parts.push('PK');
  else if (!c.nullable) parts.push('NOT NULL');
  if (c.unique && !c.primaryKey) parts.push('UNIQUE');
  if (c.references) {
    const target = model.entities.find((e) => e.id === c.references!.entity);
    parts.push(`FK -> ${target ? qualifiedName(target) : c.references.entity}${c.references.column ? `.${c.references.column}` : ''}${c.references.inferred ? ' (inferred)' : ''}`);
  }
  return parts.join(' ');
}

/**
 * Tables and columns whose name (or ORM model name, or comment) matches `query`: exact name,
 * singular / plural / case variant, prefix, substring, then all-words match. Best first, then by
 * name. Local and instant: used by `/find` and `dbnext_searchSchema`.
 */
export function searchSchema(model: Pick<SchemaModel, 'entities'>, query: string, limit = 25): SearchHit[] {
  const q = lower(query.trim().replace(/["'`]/g, ''));
  if (!q) return [];
  const qNoSpace = q.replace(/\s+/g, '_');
  const stems = nameStems(q);
  const hits: SearchHit[] = [];
  for (const e of model.entities) {
    const names = [e.name, qualifiedName(e), ...e.modelNames];
    let s = Math.max(...names.map((n) => Math.max(textScore(n, q, stems), textScore(n, qNoSpace, stems))));
    if (!s && e.comment && lower(e.comment).includes(q)) s = 10;
    if (s) {
      const kind = entityKindLabel(e);
      hits.push({
        kind: 'table',
        entityId: e.id,
        label: qualifiedName(e),
        detail: `${kind}, ${e.columns.length} ${e.columns.length === 1 ? 'column' : 'columns'}${e.modelNames.length ? `, model ${e.modelNames.join(', ')}` : ''}`,
        source: e.source,
        score: s + 5, // a table beats one of its columns with the same name
      });
    }
    for (const c of e.columns) {
      let cs = Math.max(textScore(c.name, q, stems), textScore(c.name, qNoSpace, stems));
      if (!cs && c.comment && lower(c.comment).includes(q)) cs = 10;
      if (!cs) continue;
      hits.push({
        kind: 'column',
        entityId: e.id,
        column: c.name,
        label: `${qualifiedName(e)}.${c.name}`,
        detail: columnDetail(c, model),
        source: c.source ?? e.source,
        score: cs,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || (lower(a.label) < lower(b.label) ? -1 : lower(a.label) > lower(b.label) ? 1 : 0));
  return hits.slice(0, Math.max(1, limit));
}

/** Entities with a name close to `name`, for "did you mean" answers. */
export function suggestEntities(model: Pick<SchemaModel, 'entities'>, name: string, limit = 5): Entity[] {
  const seen = new Set<string>();
  const out: Entity[] = [];
  const add = (id: string) => {
    if (seen.has(id) || out.length >= limit) return;
    const e = model.entities.find((x) => x.id === id);
    if (!e) return;
    seen.add(id);
    out.push(e);
  };
  for (const h of searchSchema(model, cleanName(name), 50)) add(h.entityId);
  for (const word of cleanName(name).split(/[^A-Za-z0-9]+/).filter((w) => w.length >= 3)) {
    for (const h of searchSchema(model, word, 50)) add(h.entityId);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Describe
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Relations of an entity rendered as join conditions, grouped by direction. */
export function relationLines(model: SchemaModel, entityId: string): string[] {
  const rels = relationsByEntity(model.relations).get(entityId);
  if (!rels) return [];
  const lines: string[] = [];
  const out = rels.outgoing.filter((r) => r.cardinality !== 'many-to-many');
  const m2m = rels.outgoing.filter((r) => r.cardinality === 'many-to-many');
  if (out.length) lines.push('References (this table holds the foreign key):', ...out.map((r) => `  ${relationLine(model, r)}`));
  if (rels.incoming.length) lines.push('Referenced by:', ...rels.incoming.map((r) => `  ${relationLine(model, r)}`));
  if (m2m.length) lines.push('Many-to-many:', ...m2m.map((r) => `  ${relationLine(model, r)}`));
  return lines;
}

/** Where an entity is defined and how DBNext derived it (provenance), one fact per line. */
export function entityFacts(e: Entity): string[] {
  const lines = [`Kind: ${entityKindLabel(e)}. Technologies: ${e.sources.map((s) => SOURCE_LABELS[s] ?? s).join(', ') || 'unknown'}.`];
  if (e.engine) lines.push(`Database: ${ENGINES[e.engine]?.label ?? e.engine}.`);
  if (e.source) lines.push(`Defined in: ${e.source.file}:${e.source.line + 1}`);
  const others = e.files.filter((f) => f !== e.source?.file);
  if (others.length) lines.push(`Also contributed by: ${others.slice(0, 10).join(', ')}${others.length > 10 ? `, +${others.length - 10} more` : ''}`);
  if (e.provenance) lines.push(`How DBNext derived it: ${provenanceTextLines(e.provenance).join(' | ')}`);
  for (const c of e.columns.filter((x) => x.provenance).slice(0, 10)) lines.push(`Column ${c.name}: ${provenanceTextLines(c.provenance!).join(' | ')}`);
  return lines;
}

/**
 * Everything DBNext knows about one entity: DDL-like definition, relations with join conditions,
 * where it is defined and how it was derived (provenance), contributing files and technologies.
 */
export function describeEntity(model: SchemaModel, e: Entity, options: RenderOptions = {}): string {
  const lines = [renderEntity(model, e, options)];
  const rels = relationLines(model, e.id);
  if (rels.length) lines.push('', ...rels);
  lines.push('', ...entityFacts(e));
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Join paths
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Longest join chain searched (customers → orders → order_items → products → product_tags → tags is 5). */
export const MAX_JOIN_HOPS = 6;

export interface JoinStep {
  relation: Relation;
  /** Entity already in the path. */
  from: string;
  /** Entity this step joins. */
  to: string;
}

/**
 * Shortest chain of relations joining `from` to `to` (breadth-first, at most `maxHops` joins).
 * Many-to-many relations are only used when their join table is not part of the model (the join
 * table's own foreign keys are used otherwise, which gives real join columns). Deterministic:
 * relations are visited in id order.
 */
export function joinPath(model: Pick<SchemaModel, 'entities' | 'relations'>, from: string, to: string, maxHops = MAX_JOIN_HOPS): JoinStep[] | undefined {
  if (from === to) return [];
  const ids = new Set(model.entities.map((e) => e.id));
  const adj = new Map<string, { relation: Relation; other: string }[]>();
  const add = (a: string, relation: Relation, b: string) => {
    let list = adj.get(a);
    if (!list) adj.set(a, (list = []));
    list.push({ relation, other: b });
  };
  const sorted = [...model.relations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const r of sorted) {
    if (r.from === r.to) continue;
    if (r.cardinality === 'many-to-many' && r.through && ids.has(r.through)) continue;
    add(r.from, r, r.to);
    add(r.to, r, r.from);
  }
  const prev = new Map<string, JoinStep>();
  const depth = new Map<string, number>([[from, 0]]);
  const queue = [from];
  while (queue.length) {
    const cur = queue.shift()!;
    const d = depth.get(cur)!;
    if (cur === to) break;
    if (d >= maxHops) continue;
    for (const { relation, other } of adj.get(cur) ?? []) {
      if (depth.has(other)) continue;
      depth.set(other, d + 1);
      prev.set(other, { relation, from: cur, to: other });
      queue.push(other);
    }
  }
  if (!prev.has(to)) return undefined;
  const path: JoinStep[] = [];
  for (let at = to; at !== from; ) {
    const step = prev.get(at)!;
    path.unshift(step);
    at = step.from;
  }
  return path;
}

/** A join path as SQL: `FROM a JOIN b ON …`. Steps whose columns are unknown get a comment instead of a condition. */
export function joinPathSql(model: Pick<SchemaModel, 'entities'>, from: string, steps: readonly JoinStep[]): string {
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const ref = (id: string) => {
    const e = byId.get(id);
    return e ? entityRef(e) : sqlIdent(id);
  };
  const lines = [`FROM ${ref(from)}`];
  for (const s of steps) {
    const r = s.relation;
    if (r.cardinality === 'many-to-many') {
      lines.push(`-- ${ref(s.from)} <-> ${ref(s.to)} is many-to-many via ${r.throughName ? sqlIdent(r.throughName) : 'a join table'} that is not in the scanned schema`);
      continue;
    }
    if (!r.fromColumns.length || r.fromColumns.length !== r.toColumns.length) {
      lines.push(`JOIN ${ref(s.to)} ON /* join columns unknown: ${ref(r.from)} -> ${ref(r.to)} */`);
      continue;
    }
    const cond = r.fromColumns.map((c, i) => `${ref(r.from)}.${sqlIdent(c)} = ${ref(r.to)}.${sqlIdent(r.toColumns[i])}`).join(' AND ');
    lines.push(`JOIN ${ref(s.to)} ON ${cond}${r.kind === 'inferred' ? ' -- inferred from naming' : ''}`);
  }
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Overview
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** One line per entity: name, column count, what it references and what references it, comment. */
export function schemaOverview(model: SchemaModel, budget = 12_000): string {
  const dialect = sqlDialect(model);
  const lines = [`Schema of ${model.workspaceName}: ${summaryText(model)}.`];
  if (model.engines.length) lines.push(`Databases: ${model.engines.map((e) => e.label).join(', ')}. Write SQL for ${dialect.relational ? dialect.label : 'none (no relational database detected)'}.`);
  else lines.push('Database engine: not detected (use standard SQL).');
  if (model.sources.length) lines.push(`Read from: ${model.sources.map((s) => `${s.label} (${s.files} ${s.files === 1 ? 'file' : 'files'})`).join(', ')}.`);
  lines.push('Entities (name [kind], columns, -> references, <- referenced by):');
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const nameOf = (id: string) => {
    const e = byId.get(id);
    return e ? qualifiedName(e) : id;
  };
  const rels = relationsByEntity(model.relations);
  const entities = [...model.entities].sort((a, b) => Number(!!a.external) - Number(!!b.external) || (lower(qualifiedName(a)) < lower(qualifiedName(b)) ? -1 : 1));
  const footer = 'Use dbnext_describeTable for exact columns and dbnext_findRelations for join conditions.';
  let used = lines.join('\n').length + footer.length + 2;
  let shown = 0;
  for (const e of entities) {
    const r = rels.get(e.id);
    const refs = [...new Set((r?.outgoing ?? []).map((x) => (x.from === e.id ? x.to : x.from)))].map(nameOf);
    const back = [...new Set((r?.incoming ?? []).map((x) => x.from))].map(nameOf);
    const kind = entityKindLabel(e);
    let line = `- ${qualifiedName(e)}${kind === 'table' ? '' : ` [${kind}]`}, ${e.columns.length} cols`;
    if (refs.length) line += `; -> ${refs.slice(0, 8).join(', ')}${refs.length > 8 ? ', …' : ''}`;
    if (back.length) line += `; <- ${back.slice(0, 8).join(', ')}${back.length > 8 ? ', …' : ''}`;
    if (e.comment) line += ` -- ${e.comment.replace(/\s+/g, ' ').trim().slice(0, 80)}`;
    const rest = entities.length - shown - 1;
    const moreLine = rest > 0 ? `… and ${rest} more (search them with dbnext_searchSchema).`.length + 1 : 0;
    if (used + line.length + 1 + moreLine > budget) {
      lines.push(`… and ${entities.length - shown} more (search them with dbnext_searchSchema).`);
      break;
    }
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (model.enums.length) {
    const en = model.enums.map((x) => `${x.schema ? `${x.schema}.` : ''}${x.name}(${x.values.slice(0, 8).join(', ')}${x.values.length > 8 ? ', …' : ''})`).join('; ');
    const line = `Enums: ${en}`;
    if (used + line.length + 1 <= budget) {
      lines.push(line);
      used += line.length + 1;
    }
  }
  lines.push(footer);
  return lines.join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Language model tools
// ─────────────────────────────────────────────────────────────────────────────────────────────

export const SCHEMA_TOOL_NAMES = ['dbnext_schemaOverview', 'dbnext_describeTable', 'dbnext_searchSchema', 'dbnext_findRelations'] as const;
export type SchemaToolName = (typeof SCHEMA_TOOL_NAMES)[number];

export interface ToolContext {
  notes?: Notes;
  status?: MapStatus;
  /** Maximum result length in characters. Default 16 000. */
  budget?: number;
}

const MAX_TABLES_PER_CALL = 10;

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function str(value: unknown, max = 500): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** Table names from `{ tables: [...] }`, also accepting `{ table: "x" }` and a comma-separated string. */
function tableNames(input: Record<string, unknown>): string[] {
  const raw: unknown[] = Array.isArray(input.tables) ? input.tables : [input.tables, input.table, input.name];
  const out: string[] = [];
  for (const v of raw) {
    const s = str(v);
    if (!s) continue;
    for (const part of s.split(',')) if (part.trim() && !out.includes(part.trim())) out.push(part.trim());
  }
  return out.slice(0, MAX_TABLES_PER_CALL);
}

function noSchemaText(status: MapStatus | undefined): string {
  if (status === 'scanning') return 'DBNext is still scanning the workspace for database schemas. Try again in a few seconds.';
  if (status === 'error') return 'DBNext could not scan this workspace (see "DBNext: Show Scan Log"). No schema is available.';
  return 'DBNext found no database schema in this workspace (no SQL DDL, migrations or ORM models it understands). Do not assume any tables exist.';
}

function notFound(model: SchemaModel, name: string): string {
  const s = suggestEntities(model, name).map((e) => qualifiedName(e));
  return `No table, collection or model named "${name}" exists in the schema DBNext found.${s.length ? ` Similar names: ${s.join(', ')}.` : ' Use dbnext_searchSchema or dbnext_schemaOverview to see what exists.'}`;
}

function clip(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.lastIndexOf('\n', budget - 60);
  return `${text.slice(0, cut > 0 ? cut : budget - 60)}\n… (truncated; ask for fewer tables)`;
}

/** One-line message shown while a tool runs (`prepareInvocation`). */
export function toolInvocationMessage(name: SchemaToolName, input: unknown): string {
  const i = record(input);
  switch (name) {
    case 'dbnext_schemaOverview':
      return str(i.question) ? 'Selecting the relevant database tables' : 'Reading the database schema overview';
    case 'dbnext_describeTable': {
      const t = tableNames(i);
      return t.length ? `Describing ${t.join(', ')}` : 'Describing database tables';
    }
    case 'dbnext_searchSchema':
      return `Searching the database schema for "${str(i.query, 80) ?? ''}"`;
    case 'dbnext_findRelations': {
      const from = str(i.table, 80) ?? str(i.from, 80);
      const to = str(i.to, 80);
      return to ? `Finding how ${from ?? '?'} joins ${to}` : `Finding the relations of ${from ?? 'a table'}`;
    }
  }
}

/**
 * Runs a schema tool and returns its plain-text result. Never throws: invalid input and missing
 * schema produce an explanation the model can act on.
 */
export function runSchemaTool(name: SchemaToolName, model: SchemaModel | undefined, input: unknown, context: ToolContext = {}): string {
  if (!model || !model.entities.length) return noSchemaText(context.status);
  const budget = context.budget ?? 16_000;
  const i = record(input);
  const render: RenderOptions = { notes: context.notes };
  switch (name) {
    case 'dbnext_schemaOverview': {
      const question = str(i.question, 2000);
      if (!question) return schemaOverview(model, budget);
      const ctx = buildSchemaContext(model, question, { ...render, budget });
      const note = ctx.omitted ? `\n-- ${ctx.omitted} less relevant entities not shown; use dbnext_searchSchema to find others.` : '';
      return ctx.text + note;
    }
    case 'dbnext_describeTable': {
      const names = tableNames(i);
      if (!names.length) return 'Pass the table names to describe in "tables", e.g. {"tables": ["users"]}.';
      const parts = names.map((n) => {
        const e = findEntity(model, n);
        return e ? describeEntity(model, e, render) : notFound(model, n);
      });
      return clip(parts.join('\n\n'), budget);
    }
    case 'dbnext_searchSchema': {
      const query = str(i.query, 200);
      if (!query) return 'Pass the text to search for in "query", e.g. {"query": "email"}.';
      const limit = typeof i.limit === 'number' && Number.isFinite(i.limit) ? Math.min(100, Math.max(1, Math.floor(i.limit))) : 25;
      const hits = searchSchema(model, query, limit);
      if (!hits.length) {
        return `Nothing in the schema matches "${query}". ${model.entities.length} entities exist; use dbnext_schemaOverview to list them.`;
      }
      const lines = [`${hits.length} match${hits.length === 1 ? '' : 'es'} for "${query}" (table or table.column: details; defined in):`];
      for (const h of hits) lines.push(`- ${h.label}: ${h.detail}${h.source ? `; ${h.source.file}:${h.source.line + 1}` : ''}`);
      return clip(lines.join('\n'), budget);
    }
    case 'dbnext_findRelations': {
      const fromName = str(i.table) ?? str(i.from);
      if (!fromName) return 'Pass the table in "table" (and optionally a second table in "to" to get the join path).';
      const from = findEntity(model, fromName);
      if (!from) return notFound(model, fromName);
      const toName = str(i.to);
      if (!toName) {
        const lines = relationLines(model, from.id);
        return lines.length ? clip([`Relations of ${qualifiedName(from)}:`, ...lines].join('\n'), budget) : `${qualifiedName(from)} has no known relations.`;
      }
      const to = findEntity(model, toName);
      if (!to) return notFound(model, toName);
      const path = joinPath(model, from.id, to.id);
      if (!path) return `No chain of known relations (up to ${MAX_JOIN_HOPS} joins) connects ${qualifiedName(from)} and ${qualifiedName(to)}. Do not invent a join; ask the user how they are related.`;
      if (!path.length) {
        const self = model.relations.filter((r) => r.from === from.id && r.to === from.id);
        return self.length ? [`${qualifiedName(from)} references itself:`, ...self.map((r) => `  ${relationLine(model, r)}`)].join('\n') : `${qualifiedName(from)} and ${qualifiedName(to)} are the same table.`;
      }
      const inferred = path.some((s) => s.relation.kind === 'inferred');
      const lines = [
        `${qualifiedName(from)} joins ${qualifiedName(to)} in ${path.length} step${path.length === 1 ? '' : 's'}:`,
        joinPathSql(model, from.id, path),
        'Relations used:',
        ...path.map((s) => `  ${relationLine(model, s.relation)}`),
      ];
      if (inferred) lines.push('Some relations were inferred from column naming, not declared: verify them.');
      return clip(lines.join('\n'), budget);
    }
  }
}
