/**
 * Schema lookups for AI chat: the logic behind the language model tools (`dbnext_schemaOverview`,
 * `dbnext_describeTable`, `dbnext_searchSchema`, `dbnext_findRelations`, `dbnext_findJoinPath`,
 * `dbnext_deleteImpact`, `dbnext_lintSchema`, `dbnext_generateCode`, `dbnext_generateDdl`,
 * `dbnext_generateSeed`) and the local `/explain` lookup of the `@dbnext` chat participant.
 *
 * The data comes from the schema query layer (schemaQuery.ts), shared with the MCP server; this
 * module renders it as compact plain text meant for a language model: real names exactly as
 * resolved, deterministic order, bounded size. Tool inputs come from a model and are validated
 * here. Pure TypeScript: no Node / VS Code APIs.
 */

import { buildSchemaContext, relationLine, renderEntity, sqlDialect, type RenderOptions } from './aiContext';
import { CODEGEN_TARGETS } from './codegen';
import { entityKindLabel, provenanceTextLines, qualifiedName, summaryText } from './format';
import { SQL_DIALECTS, impactOf, type SqlDialect } from './joinPath';
import type { LintSeverity, RuleId, RuleLevel } from './lint';
import { ENGINES, SOURCE_LABELS, type Entity, type SchemaModel } from './model';
import type { Notes } from './notes';
import type { MapStatus } from './protocol';
import {
  DEFAULT_AI_SEED_ROWS,
  DEFAULT_MAX_JOINS,
  MAX_AI_SEED_ROWS,
  MAX_GENERATED_CHARS,
  codegenTargetOf,
  columnBrief,
  dialectOf,
  entityRelations,
  generateCodeFor,
  generateDdlFor,
  generateSeedFor,
  generatedText,
  impactText,
  joinPlanText,
  lintFindings,
  lintText,
  lookupEntity,
  overviewOf,
  parseDialect,
  planJoins,
  searchSchema,
  suggestEntities,
  type SchemaMatch,
} from './schemaQuery';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Describe
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Relations of an entity rendered as join conditions, grouped by direction. */
export function relationLines(model: SchemaModel, entityId: string): string[] {
  const rels = entityRelations(model, entityId);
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
  const entities = overviewOf(model).entities;
  const footer = 'Use dbnext_describeTable for exact columns and dbnext_findJoinPath or dbnext_findRelations for join conditions.';
  let used = lines.join('\n').length + footer.length + 2;
  let shown = 0;
  for (const { entity: e, references, referencedBy } of entities) {
    const refs = references.map(nameOf);
    const back = referencedBy.map(nameOf);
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

export const SCHEMA_TOOL_NAMES = [
  'dbnext_schemaOverview',
  'dbnext_describeTable',
  'dbnext_searchSchema',
  'dbnext_findRelations',
  'dbnext_findJoinPath',
  'dbnext_deleteImpact',
  'dbnext_lintSchema',
  'dbnext_generateCode',
  'dbnext_generateDdl',
  'dbnext_generateSeed',
] as const;
export type SchemaToolName = (typeof SCHEMA_TOOL_NAMES)[number];

export interface ToolContext {
  notes?: Notes;
  status?: MapStatus;
  /** Maximum result length in characters. Default 16 000; 40 000 for the generation tools (their code is the answer). */
  budget?: number;
  /** Schema Doctor rule levels from the `dbnext.lint.rules` setting. */
  lintRules?: Partial<Record<RuleId, RuleLevel>>;
}

const MAX_TABLES_PER_CALL = 10;
/** Dependents listed by `dbnext_deleteImpact` and findings by `dbnext_lintSchema` before "… more". */
const MAX_IMPACT_TABLES = 60;
const MAX_FINDINGS = 40;

function record(input: unknown): Record<string, unknown> {
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

function str(value: unknown, max = 500): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;
}

/** Table names from `{ tables: [...] }`, also accepting `{ table: "x" }`, `{ from, to }` and a comma-separated string. */
function tableNames(input: Record<string, unknown>): string[] {
  const raw: unknown[] = Array.isArray(input.tables) ? input.tables : [input.tables, input.table, input.name, input.from, input.to];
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

/** The entities a name refers to (several when it is ambiguous), or the "not found" text. */
function resolve(model: SchemaModel, name: string): Entity[] | string {
  const found = lookupEntity(model, name);
  return found.candidates.length ? found.candidates : notFound(model, name);
}

/** One entity, or an explanation: unknown, or ambiguous with the names to use instead. */
function resolveOne(model: SchemaModel, name: string): Entity | string {
  const found = resolve(model, name);
  if (typeof found === 'string' || found.length === 1) return typeof found === 'string' ? found : found[0];
  return `"${name}" is ambiguous: ${found.map((e) => qualifiedName(e)).join(', ')}. Use the qualified name.`;
}

function clip(text: string, budget: number): string {
  if (text.length <= budget) return text;
  const cut = text.lastIndexOf('\n', budget - 60);
  return `${text.slice(0, cut > 0 ? cut : budget - 60)}\n… (truncated; ask for fewer tables)`;
}

/** `- products.sku: varchar(32) NOT NULL UNIQUE; db/schema.sql:19`. */
function matchLine(model: SchemaModel, m: SchemaMatch): string {
  let label = m.name;
  let detail: string;
  if (m.column) {
    label = `${m.table}.${m.name}`;
    detail = columnBrief(model, m.column);
  } else if (m.entity) {
    const e = m.entity;
    detail = `${entityKindLabel(e)}, ${e.columns.length} ${e.columns.length === 1 ? 'column' : 'columns'}${e.modelNames.length ? `, model ${e.modelNames.join(', ')}` : ''}`;
  } else if (m.kind === 'enum value') {
    label = m.table ?? m.name;
    detail = `enum value '${m.name}'`;
  } else {
    detail = `enum (${(m.enumDef?.values ?? []).slice(0, 12).join(', ')}${(m.enumDef?.values.length ?? 0) > 12 ? ', …' : ''})`;
  }
  return `- ${label}: ${detail}${m.ref ? `; ${m.ref.file}:${m.ref.line + 1}` : ''}`;
}

const SEVERITIES: readonly LintSeverity[] = ['error', 'warning', 'info'];

/** Entity ids of the optional `tables` input (`undefined`: the whole schema), or the "not found" text. */
function subset(model: SchemaModel, input: Record<string, unknown>): string[] | undefined | string {
  const names = tableNames(input);
  if (!names.length) return undefined;
  const ids: string[] = [];
  for (const n of names) {
    const found = resolve(model, n);
    if (typeof found === 'string') return found;
    for (const e of found) if (!ids.includes(e.id)) ids.push(e.id);
  }
  return ids;
}

/** The requested dialect, the tables' one when none was asked for, or an explanation. */
function dialectInput(model: SchemaModel, input: Record<string, unknown>, ids?: readonly string[]): { dialect: SqlDialect } | { error: string } {
  const requested = str(input.dialect, 40);
  const dialect = requested ? parseDialect(requested) : dialectOf(model, ids);
  return dialect ? { dialect } : { error: `Unknown SQL dialect "${requested}". Use one of: ${SQL_DIALECTS.map((d) => d.id).join(', ')}.` };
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
    case 'dbnext_findJoinPath': {
      const t = tableNames(i);
      return t.length ? `Finding how to join ${t.join(', ')}` : 'Finding how to join database tables';
    }
    case 'dbnext_deleteImpact':
      return `Checking what deleting a row of ${str(i.table, 80) ?? 'a table'} affects`;
    case 'dbnext_lintSchema': {
      const table = str(i.table, 80);
      return table ? `Checking ${table} for schema design problems` : 'Checking the schema for design problems';
    }
    case 'dbnext_generateCode':
      return `Generating ${codegenTargetOf(i.target)?.label ?? 'code'} from the database schema`;
    case 'dbnext_generateDdl':
      return 'Generating SQL DDL from the database schema';
    case 'dbnext_generateSeed':
      return 'Generating seed data for the database schema';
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
        const found = resolve(model, n);
        if (typeof found === 'string') return found;
        const head = found.length > 1 ? `"${n}" matches ${found.length} entities; all are described.\n` : '';
        return head + found.map((e) => describeEntity(model, e, render)).join('\n\n');
      });
      return clip(parts.join('\n\n'), budget);
    }
    case 'dbnext_searchSchema': {
      const query = str(i.query, 200);
      if (!query) return 'Pass the text to search for in "query", e.g. {"query": "email"}.';
      const limit = typeof i.limit === 'number' && Number.isFinite(i.limit) ? Math.min(100, Math.max(1, Math.floor(i.limit))) : 25;
      const hits = searchSchema(model, query, { notes: context.notes }).slice(0, limit);
      if (!hits.length) {
        return `Nothing in the schema matches "${query}". ${model.entities.length} entities exist; use dbnext_schemaOverview to list them.`;
      }
      const lines = [`${hits.length} match${hits.length === 1 ? '' : 'es'} for "${query}" (table or table.column: details; defined in):`];
      for (const h of hits) lines.push(matchLine(model, h));
      return clip(lines.join('\n'), budget);
    }
    case 'dbnext_findRelations': {
      const fromName = str(i.table) ?? str(i.from);
      if (!fromName) return 'Pass the table in "table" (and optionally a second table in "to" to get the join path).';
      const from = resolveOne(model, fromName);
      if (typeof from === 'string') return from;
      const toName = str(i.to);
      if (!toName) {
        const lines = relationLines(model, from.id);
        return lines.length ? clip([`Relations of ${qualifiedName(from)}:`, ...lines].join('\n'), budget) : `${qualifiedName(from)} has no known relations.`;
      }
      const to = resolveOne(model, toName);
      if (typeof to === 'string') return to;
      if (to.id === from.id) {
        const self = model.relations.filter((r) => r.from === from.id && r.to === from.id);
        return self.length ? [`${qualifiedName(from)} references itself:`, ...self.map((r) => `  ${relationLine(model, r)}`)].join('\n') : `${qualifiedName(from)} and ${qualifiedName(to)} are the same table.`;
      }
      const plan = planJoins(model, [from.id, to.id], { maxJoins: DEFAULT_MAX_JOINS });
      return clip(joinPlanText(model, plan, { dialect: dialectOf(model, plan.tables), maxJoins: DEFAULT_MAX_JOINS }), budget);
    }
    case 'dbnext_findJoinPath': {
      const names = tableNames(i);
      if (names.length < 2) return 'Pass two or more tables in "tables", e.g. {"tables": ["customers", "products"]}.';
      const ids: string[] = [];
      for (const n of names) {
        const e = resolveOne(model, n);
        if (typeof e === 'string') return e;
        if (!ids.includes(e.id)) ids.push(e.id);
      }
      if (ids.length < 2) return `${names.join(' and ')} are the same table: pass two or more different tables.`;
      const d = dialectInput(model, i, ids);
      if ('error' in d) return d.error;
      const inferred = i.includeInferred !== false;
      const plan = planJoins(model, ids, { inferred });
      return clip(joinPlanText(model, plan, { dialect: d.dialect, select: true, noInferred: !inferred }), budget);
    }
    case 'dbnext_deleteImpact': {
      const tableName = tableNames(i)[0];
      if (!tableName) return 'Pass the table whose rows would be deleted in "table", e.g. {"table": "customers"}.';
      const e = resolveOne(model, tableName);
      if (typeof e === 'string') return e;
      return clip(impactText(model, impactOf(model, e.id), MAX_IMPACT_TABLES), budget);
    }
    case 'dbnext_lintSchema': {
      const tableName = str(i.table);
      const e = tableName ? resolveOne(model, tableName) : undefined;
      if (typeof e === 'string') return e;
      const min = str(i.minSeverity, 20)?.toLowerCase();
      const minSeverity = SEVERITIES.find((s) => s === min);
      if (min && !minSeverity) return `"minSeverity" must be error, warning or info.`;
      const findings = lintFindings(model, { entityId: e?.id, minSeverity, rules: context.lintRules });
      return clip(lintText(findings, { limit: MAX_FINDINGS, scope: e && qualifiedName(e) }), budget);
    }
    case 'dbnext_generateCode': {
      const target = codegenTargetOf(i.target);
      if (!target) return `Pass the technology in "target": one of ${CODEGEN_TARGETS.map((t) => t.id).join(', ')}.`;
      const ids = subset(model, i);
      if (typeof ids === 'string') return ids;
      return generatedText(generateCodeFor(model, target, ids, context.budget ?? MAX_GENERATED_CHARS));
    }
    case 'dbnext_generateDdl': {
      const ids = subset(model, i);
      if (typeof ids === 'string') return ids;
      const d = dialectInput(model, i, ids);
      if ('error' in d) return d.error;
      return generatedText(generateDdlFor(model, d.dialect, { ids }, context.budget ?? MAX_GENERATED_CHARS));
    }
    case 'dbnext_generateSeed': {
      const ids = subset(model, i);
      if (typeof ids === 'string') return ids;
      const d = dialectInput(model, i, ids);
      if ('error' in d) return d.error;
      const rows = typeof i.rows === 'number' && Number.isFinite(i.rows) ? Math.min(MAX_AI_SEED_ROWS, Math.max(1, Math.floor(i.rows))) : DEFAULT_AI_SEED_ROWS;
      const format = str(i.format, 10)?.toLowerCase() === 'json' ? 'json' : 'sql';
      return generatedText(generateSeedFor(model, { ids, rows, format, dialect: d.dialect }, context.budget ?? MAX_GENERATED_CHARS));
    }
  }
}
