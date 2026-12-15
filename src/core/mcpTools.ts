/**
 * Model Context Protocol tools and resources over a resolved `SchemaModel`: what AI coding agents
 * (Claude Code, Cursor, Copilot, Windsurf…) call to learn the project's database before they write
 * queries, migrations or ORM code. Pure functions, no Node / VS Code APIs: the stdio server
 * (`src/cli/mcp.ts` through `mcpProtocol.ts`) feeds them the scanned model and notes.
 *
 * Agents pay per token, so every result carries a terse plain-text rendering in `content` that is
 * complete enough to act on, and the full data in `structuredContent` (described by `outputSchema`).
 * Line numbers in results are 1-based (the model stores 0-based lines).
 */

import { diffSchemas, diffSummaryText } from './diff';
import { toMermaid } from './export';
import { toDbml } from './exportDiagrams';
import { columnType, isUncertain, modelCounts, provenanceSummary, qualifiedName, relationsByEntity, summaryText, type EntityRelations } from './format';
import { ENGINES, SOURCE_KINDS, SOURCE_LABELS, type Cardinality, type Column, type Entity, type EnumDef, type Provenance, type Relation, type RelationKind, type SchemaModel, type SourceKind, type SourceRef } from './model';
import { naturalCompare, singularize, words } from './naming';
import { columnNote, tableNote, type Notes } from './notes';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Public types
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type JsonSchema = Readonly<Record<string, unknown>>;

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export interface McpToolResult {
  content: McpTextContent[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface McpToolContext {
  model: SchemaModel;
  notes?: Notes;
  /** Scans the project again and returns the new model. Absent when the host cannot rescan. */
  rescan?: () => SchemaModel | Promise<SchemaModel>;
}

export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
}

export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType: string;
}

export interface McpResourceContents {
  uri: string;
  mimeType: string;
  text: string;
}

/** Bad tool arguments or an unknown table: reported to the agent as an `isError` result so it can correct itself. */
export class ToolError extends Error {}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// JSON Schemas
// ─────────────────────────────────────────────────────────────────────────────────────────────

const str = (description?: string): JsonSchema => (description ? { type: 'string', description } : { type: 'string' });
const int = (description?: string, extra: Record<string, unknown> = {}): JsonSchema => ({ type: 'integer', ...(description ? { description } : {}), ...extra });
const bool = (description?: string): JsonSchema => (description ? { type: 'boolean', description } : { type: 'boolean' });
const arr = (items: JsonSchema, description?: string): JsonSchema => ({ type: 'array', items, ...(description ? { description } : {}) });
const choice = (values: readonly string[], description?: string): JsonSchema => ({ type: 'string', enum: values, ...(description ? { description } : {}) });
/** `required` is left out when empty: some clients still validate with draft-04, which rejects `[]`. */
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  ...(required.length ? { required } : {}),
});

const NO_ARGS = obj({});
const COUNTS_SCHEMA = obj({ tables: int(), views: int(), collections: int(), external: int(), relations: int(), enums: int() }, ['tables', 'views', 'collections', 'external', 'relations', 'enums']);
const PROVENANCE_SCHEMA = obj({ derivation: str(), confidence: str(), merged: bool(), notes: arr(str()), refs: arr(str('file:line')) }, ['derivation', 'confidence', 'notes', 'refs']);
const RELATION_SCHEMA = obj(
  {
    from: str('Table holding the foreign key (for many-to-many: one side).'),
    fromColumns: arr(str()),
    to: str('Referenced table.'),
    toColumns: arr(str()),
    cardinality: choice(['many-to-one', 'one-to-one', 'many-to-many']),
    kind: choice(['foreign-key', 'orm', 'inferred'], '`inferred` = guessed from naming conventions, not declared.'),
    optional: bool('The foreign key is nullable.'),
    onDelete: str(),
    onUpdate: str(),
    through: str('Join table of a many-to-many relation.'),
    name: str(),
    confidence: str(),
    file: str(),
    line: int(),
  },
  ['from', 'fromColumns', 'to', 'toColumns', 'cardinality', 'kind', 'optional'],
);
const TABLE_ROW_SCHEMA = obj(
  {
    id: str(),
    name: str('Qualified name (`schema.table` outside the default schema).'),
    kind: choice(['table', 'view', 'collection']),
    columns: int(),
    relations: int(),
    sources: arr(str()),
    models: arr(str()),
    external: bool(),
    joinTable: bool(),
    file: str(),
    line: int(),
  },
  ['id', 'name', 'kind', 'columns', 'relations', 'sources'],
);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Tool definitions
// ─────────────────────────────────────────────────────────────────────────────────────────────

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const TABLE_ARG = str('Table, view or collection: name (`users`), qualified name (`auth.users`), id or ORM model name (`User`). Case-insensitive.');

export const MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'schema_overview',
    title: 'Database overview',
    description:
      "Summary of the project's databases as declared in its source code: engines, schema technologies (SQL, Prisma, Django…), table / relation / enum counts, the largest and most connected tables, and scan warnings. Call this first to orient yourself in an unfamiliar codebase.",
    inputSchema: NO_ARGS,
    outputSchema: obj(
      {
        workspace: str(),
        generatedAt: str(),
        counts: COUNTS_SCHEMA,
        engines: arr(obj({ id: str(), label: str(), category: str(), evidence: str() }, ['id', 'label', 'category'])),
        sources: arr(obj({ kind: str(), label: str(), files: int(), entities: int() }, ['kind', 'label', 'files', 'entities'])),
        schemas: arr(obj({ name: str(), tables: int() }, ['name', 'tables'])),
        relationKinds: obj({ 'foreign-key': int(), orm: int(), inferred: int() }),
        largest: arr(obj({ name: str(), columns: int() }, ['name', 'columns'])),
        mostConnected: arr(obj({ name: str(), relations: int() }, ['name', 'relations'])),
        warnings: obj({ total: int(), items: arr(obj({ file: str(), line: int(), message: str() }, ['message'])) }, ['total', 'items']),
        stats: obj({ filesFound: int(), filesRead: int(), filesParsed: int(), durationMs: int(), truncated: bool() }),
      },
      ['workspace', 'counts', 'engines', 'sources', 'largest', 'mostConnected', 'warnings'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'list_tables',
    title: 'List tables',
    description:
      'Lists tables, views and collections with column / relation counts, source technology and definition file:line. Filter by name text (substring, `*` wildcards, snake/camel/plural tolerant), schema, source technology or kind; paginate with offset/limit. Use search_schema instead to find a column or enum.',
    inputSchema: obj({
      filter: str('Text the table name or ORM model name must contain, e.g. `order` or `user*`.'),
      schema: str('Only tables of this schema / namespace, e.g. `auth`.'),
      source: str('Only tables read from this technology, e.g. `prisma`, `django`, `sql`.'),
      kind: choice(['table', 'view', 'collection', 'external'], '`external` = referenced but not defined in this project.'),
      offset: int('Skip this many tables (pagination).', { minimum: 0 }),
      limit: int('Maximum tables to return (default 100, max 500).', { minimum: 1, maximum: 500 }),
    }),
    outputSchema: obj({ total: int(), offset: int(), nextOffset: int(), tables: arr(TABLE_ROW_SCHEMA) }, ['total', 'offset', 'tables']),
    annotations: READ_ONLY,
  },
  {
    name: 'describe_table',
    title: 'Describe a table',
    description:
      'Everything known about one table: columns (type, PK/FK/unique, nullability, default, enum values, comments), indexes, relations in and out with ON DELETE/UPDATE, how each item was derived and how certain it is, the file:line of the definition and team notes. Use it before writing a query, migration or model that touches the table.',
    inputSchema: obj({ table: TABLE_ARG }, ['table']),
    outputSchema: obj(
      {
        id: str(),
        name: str(),
        schema: str(),
        kind: choice(['table', 'view', 'collection']),
        models: arr(str()),
        sources: arr(str()),
        engine: str(),
        group: str(),
        comment: str(),
        note: str(),
        external: bool(),
        joinTable: bool(),
        file: str(),
        line: int(),
        files: arr(str()),
        provenance: PROVENANCE_SCHEMA,
        columns: arr(
          obj(
            {
              name: str(),
              type: str(),
              nullable: bool(),
              primaryKey: bool(),
              unique: bool(),
              generated: bool(),
              default: str(),
              isArray: bool(),
              comment: str(),
              note: str(),
              enum: obj({ name: str(), values: arr(str()) }, ['name', 'values']),
              references: obj({ table: str(), column: str(), inferred: bool() }, ['table']),
              provenance: PROVENANCE_SCHEMA,
              line: int(),
            },
            ['name', 'type', 'nullable', 'primaryKey', 'unique'],
          ),
        ),
        indexes: arr(obj({ name: str(), columns: arr(str()), unique: bool() }, ['columns', 'unique'])),
        relationsOut: arr(RELATION_SCHEMA),
        relationsIn: arr(RELATION_SCHEMA),
      },
      ['id', 'name', 'kind', 'models', 'sources', 'files', 'columns', 'indexes', 'relationsOut', 'relationsIn'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'search_schema',
    title: 'Search tables, columns and enums',
    description:
      'Fuzzy search across table, ORM model, column and enum names (and enum values). Tolerates snake_case / camelCase, plurals, small typos and `table.column` queries: `orderItem`, `order items`, `users.email`, `custmer`. Use it when you do not know the exact name of something.',
    inputSchema: obj(
      {
        query: str('Name or words to look for.'),
        kinds: arr(choice(['table', 'column', 'enum']), 'Restrict to these kinds of items (default: all).'),
        limit: int('Maximum matches (default 15, max 100).', { minimum: 1, maximum: 100 }),
      },
      ['query'],
    ),
    outputSchema: obj(
      {
        query: str(),
        total: int(),
        matches: arr(
          obj(
            {
              kind: choice(['table', 'view', 'collection', 'column', 'enum', 'enum value']),
              name: str(),
              table: str('Owning table (columns) or enum (enum values).'),
              detail: str(),
              score: int('0-100, higher is closer.'),
              file: str(),
              line: int(),
            },
            ['kind', 'name', 'score'],
          ),
        ),
      },
      ['query', 'total', 'matches'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'get_relations',
    title: 'Relations and join paths',
    description:
      'Without `to`: the relations around a table up to `depth` hops (default 1, max 4). With `to`: the shortest ways two tables connect (up to `depth` hops, default 6), each with a ready-to-use SQL JOIN chain. Inferred relations (guessed from naming) are included and labelled unless include_inferred is false.',
    inputSchema: obj(
      {
        table: TABLE_ARG,
        to: str('Second table: find how `table` connects to it.'),
        depth: int('Neighbourhood radius (default 1, max 4), or maximum path length when `to` is given (default 6, max 10).', { minimum: 1, maximum: 10 }),
        include_inferred: bool('Include relations guessed from naming conventions (default true).'),
        limit: int('Maximum relations in neighbourhood mode (default 80, max 400).', { minimum: 1, maximum: 400 }),
      },
      ['table'],
    ),
    outputSchema: obj(
      {
        mode: choice(['neighbourhood', 'path']),
        table: str(),
        to: str(),
        depth: int(),
        tables: arr(obj({ name: str(), distance: int() }, ['name', 'distance'])),
        relations: arr(RELATION_SCHEMA),
        truncated: bool(),
        hops: int(),
        paths: arr(obj({ tables: arr(str()), steps: arr(RELATION_SCHEMA), join: str() }, ['tables', 'steps'])),
      },
      ['mode', 'table'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'get_diagram',
    title: 'ER diagram of a subset',
    description:
      'Mermaid erDiagram (default) or DBML for the given tables plus their neighbours up to `depth` hops (default 1; 0 = only the given tables). Without `tables` the whole schema is drawn when it has at most 60 tables. Use it to show the user a diagram or to paste into docs.',
    inputSchema: obj({
      tables: arr(str(), 'Tables to draw (names, qualified names, ids or model names).'),
      depth: int('Also draw neighbours up to this many hops (default 1 when tables are given, max 3).', { minimum: 0, maximum: 3 }),
      format: choice(['mermaid', 'dbml'], 'Output format (default mermaid).'),
      columns: choice(['auto', 'all', 'keys', 'none'], 'Mermaid only: which columns to list (default auto, which drops non-key columns of big diagrams).'),
      include_inferred: bool('Include relations guessed from naming conventions (default true).'),
    }),
    annotations: READ_ONLY,
  },
  {
    name: 'rescan',
    title: 'Rescan the project',
    description:
      'Reads the schema files again and reports what changed. The server already rescans when files change on disk, so only call this right after editing schema files (migrations, models, schema.prisma…) if results look stale.',
    inputSchema: NO_ARGS,
    outputSchema: obj(
      {
        changed: bool(),
        summary: str(),
        counts: COUNTS_SCHEMA,
        added: arr(str()),
        removed: arr(str()),
        modified: arr(str()),
        durationMs: int(),
      },
      ['changed', 'summary', 'counts', 'added', 'removed', 'modified'],
    ),
    annotations: READ_ONLY,
  },
];

/** Text for the `instructions` field of the `initialize` result. */
export function mcpInstructions(workspace: string): string {
  return [
    `DBNext maps the databases of the project "${workspace}" from its source code (SQL DDL, migrations and ORM models in 33 technologies such as Prisma, Django, Rails, SQLAlchemy, TypeORM, JPA, EF Core); it never connects to a database.`,
    'Use it before writing SQL, migrations or ORM code to get the real table and column names, types, keys, enum values and how tables join, instead of guessing or grepping.',
    'Start with schema_overview; find names with search_schema (snake/camel/plural tolerant); read a table with describe_table; get join paths with get_relations (table + to); draw a subset with get_diagram.',
    'Relations of kind "inferred" are guesses from naming conventions, not declared constraints. Locations are file:line relative to the project root.',
    'The map updates when schema files change; call rescan right after editing them if results look stale.',
  ].join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Model index (built once per model)
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface ModelIndex {
  byId: Map<string, Entity>;
  rels: Map<string, EntityRelations>;
  enums: Map<string, EnumDef>;
  /** Undirected adjacency: entity id -> relations touching it. */
  adjacency: Map<string, Relation[]>;
  keyCache: Map<string, NameKey>;
}

interface NameKey {
  key: string;
  words: string[];
}

const indexes = new WeakMap<SchemaModel, ModelIndex>();

function indexOf(model: SchemaModel): ModelIndex {
  let idx = indexes.get(model);
  if (idx) return idx;
  const adjacency = new Map<string, Relation[]>();
  const link = (id: string, r: Relation) => {
    const list = adjacency.get(id);
    if (list) list.push(r);
    else adjacency.set(id, [r]);
  };
  for (const r of model.relations) {
    link(r.from, r);
    if (r.to !== r.from) link(r.to, r);
  }
  idx = {
    byId: new Map(model.entities.map((e) => [e.id, e])),
    rels: relationsByEntity(model.relations),
    enums: new Map(model.enums.map((e) => [e.id, e])),
    adjacency,
    keyCache: new Map(),
  };
  indexes.set(model, idx);
  return idx;
}

function nameOf(idx: ModelIndex, id: string): string {
  const e = idx.byId.get(id);
  return e ? qualifiedName(e) : id;
}

function degree(idx: ModelIndex, id: string): number {
  return idx.adjacency.get(id)?.length ?? 0;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fuzzy name matching
// ─────────────────────────────────────────────────────────────────────────────────────────────

function nameKeyOf(text: string, cache?: Map<string, NameKey>): NameKey {
  const hit = cache?.get(text);
  if (hit) return hit;
  const ws = words(text).map((w) => singularize(w.toLowerCase()));
  const value = { key: ws.length ? ws.join('') : text.toLowerCase(), words: ws };
  cache?.set(text, value);
  return value;
}

/**
 * Comparison key that ignores case, separators and plurals:
 * `OrderItems`, `order_items`, `order-item` and `orderItem` all give `orderitem`.
 */
export function nameKey(text: string): string {
  return nameKeyOf(text).key;
}

/** Levenshtein distance, or `max + 1` as soon as it is certain to exceed `max`. */
function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/**
 * How well `candidate` matches `query`, 0 (no match) to 100 (identical). Exact text beats
 * case / separator / plural variants, which beat prefixes, substrings, all-words and typo matches.
 */
export function matchScore(query: string, candidate: string, cache?: Map<string, NameKey>): number {
  const q = query.trim().toLowerCase();
  if (!q || !candidate) return 0;
  if (q === candidate.toLowerCase()) return 100;
  const qn = nameKeyOf(query, cache);
  const cn = nameKeyOf(candidate, cache);
  if (!qn.key || !cn.key) return 0;
  if (qn.key === cn.key) return 95;
  if (cn.key.startsWith(qn.key)) return Math.max(60, 85 - (cn.key.length - qn.key.length));
  if (cn.key.includes(qn.key)) return Math.max(50, 75 - (cn.key.length - qn.key.length));
  const hit = qn.words.filter((w) => cn.words.some((x) => x === w || (w.length >= 3 && x.startsWith(w))));
  if (qn.words.length > 1 && hit.length === qn.words.length) return 65;
  if (qn.key.length >= 4) {
    const max = qn.key.length >= 8 ? 2 : 1;
    const d = editDistance(qn.key, cn.key, max);
    if (d <= max) return 60 - 5 * d;
  }
  // Some words match: weighted by how much of the query they cover, so a shared `id` alone stays below the cut-off.
  const covered = hit.reduce((n, w) => n + w.length, 0);
  return covered ? Math.round(20 + (25 * covered) / qn.key.length) : 0;
}

type Lookup = { entity: Entity; candidates?: undefined } | { entity?: undefined; candidates: Entity[] };

/** Prefers defined entities over external placeholders when a name is shared. */
function pick(list: Entity[]): Lookup {
  const defined = list.filter((e) => !e.external);
  const pool = defined.length ? defined : list;
  return pool.length === 1 ? { entity: pool[0] } : { candidates: pool };
}

/** Resolves a table reference given by an agent: id, qualified name, name, model name, then name variants. */
export function findEntity(model: SchemaModel, query: string): Lookup {
  const q = query.trim().replace(/^["'`[]+|["'`\]]+$/g, '');
  if (!q) return { candidates: [] };
  const lower = q.toLowerCase();
  const idx = indexOf(model);
  const byId = idx.byId.get(lower) ?? idx.byId.get(q);
  if (byId) return { entity: byId };
  const tiers: ((e: Entity) => boolean)[] = [
    (e) => qualifiedName(e).toLowerCase() === lower,
    (e) => e.name.toLowerCase() === lower,
    (e) => e.modelNames.some((m) => m.toLowerCase() === lower || m.toLowerCase().endsWith(`.${lower}`) || m.toLowerCase().endsWith(`\\${lower}`)),
  ];
  const key = nameKeyOf(q, idx.keyCache).key;
  tiers.push((e) => nameKeyOf(e.name, idx.keyCache).key === key || e.modelNames.some((m) => nameKeyOf(m, idx.keyCache).key === key));
  for (const test of tiers) {
    const found = model.entities.filter(test);
    if (found.length) return pick(found);
  }
  return { candidates: [] };
}

function requireEntity(model: SchemaModel, query: string): Entity {
  const found = findEntity(model, query);
  if (found.entity) return found.entity;
  if (found.candidates.length > 1) {
    const list = found.candidates.map((e) => `${qualifiedName(e)} (id ${e.id}${e.kind !== 'table' ? `, ${e.kind}` : ''})`).join(', ');
    throw new ToolError(`"${query}" is ambiguous: ${list}. Pass the id.`);
  }
  const idx = indexOf(model);
  const suggestions = model.entities
    .map((e) => ({ e, score: Math.max(matchScore(query, e.name, idx.keyCache), ...e.modelNames.map((m) => matchScore(query, m, idx.keyCache))) }))
    .filter((s) => s.score >= 30)
    .sort((a, b) => b.score - a.score || naturalCompare(a.e.name, b.e.name))
    .slice(0, 5)
    .map((s) => qualifiedName(s.e));
  const hint = suggestions.length ? ` Did you mean: ${suggestions.join(', ')}?` : '';
  throw new ToolError(`No table, view or collection named "${query}" (${model.entities.length} known).${hint} Use search_schema or list_tables to find names.`);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Argument helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Args = Record<string, unknown>;

function optString(args: Args, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ToolError(`"${key}" must be a string.`);
  return v.trim() || undefined;
}

function reqString(args: Args, key: string): string {
  const v = optString(args, key);
  if (!v) throw new ToolError(`"${key}" is required.`);
  return v;
}

function optInt(args: Args, key: string, fallback: number, min: number, max: number): number {
  let v = args[key];
  if (v === undefined || v === null) return fallback;
  if (typeof v === 'string' && /^\s*-?\d+\s*$/.test(v)) v = Number(v);
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new ToolError(`"${key}" must be an integer.`);
  return Math.min(max, Math.max(min, v));
}

function optBool(args: Args, key: string, fallback: boolean): boolean {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  if (v === 'true' || v === 'false') return v === 'true';
  if (typeof v !== 'boolean') throw new ToolError(`"${key}" must be true or false.`);
  return v;
}

function optEnum<T extends string>(args: Args, key: string, values: readonly T[], fallback: T): T {
  const v = optString(args, key)?.toLowerCase();
  if (v === undefined) return fallback;
  if (!(values as readonly string[]).includes(v)) throw new ToolError(`"${key}" must be one of ${values.join(', ')}.`);
  return v as T;
}

/** Accepts an array of strings or, leniently, one comma-separated string. */
function optStringList(args: Args, key: string): string[] | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  const list = typeof v === 'string' ? v.split(',') : v;
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) throw new ToolError(`"${key}" must be an array of strings.`);
  const clean = (list as string[]).map((s) => s.trim()).filter(Boolean);
  return clean.length ? clean : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Shared renderers
// ─────────────────────────────────────────────────────────────────────────────────────────────

const CARD: Readonly<Record<Cardinality, string>> = { 'many-to-one': 'n:1', 'one-to-one': '1:1', 'many-to-many': 'n:m' };
const KIND: Readonly<Record<RelationKind, string>> = { 'foreign-key': 'FK', orm: 'ORM', inferred: 'inferred' };
const MAX_TEXT = 200;

function clip(text: string, max = MAX_TEXT): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function at(ref: SourceRef | undefined): string {
  return ref ? `${ref.file}:${ref.line + 1}` : '';
}

function loc(ref: SourceRef | undefined): { file?: string; line?: number } {
  return ref ? { file: ref.file, line: ref.line + 1 } : {};
}

function sourcesOf(kinds: readonly SourceKind[]): string[] {
  return kinds.map((k) => SOURCE_LABELS[k] ?? k);
}

function provenanceOut(p: Provenance): Record<string, unknown> {
  return {
    derivation: p.derivation,
    confidence: p.confidence,
    ...(p.merged ? { merged: true } : {}),
    notes: p.notes,
    refs: p.refs.map((r) => at(r)),
  };
}

function cols(list: readonly string[]): string {
  return list.length ? list.join(',') : '?';
}

function relationFlags(r: Relation): string {
  const parts = [CARD[r.cardinality], KIND[r.kind]];
  if (r.optional && r.cardinality !== 'many-to-many') parts.push('optional');
  if (r.onDelete) parts.push(`ON DELETE ${r.onDelete.toUpperCase()}`);
  if (r.onUpdate) parts.push(`ON UPDATE ${r.onUpdate.toUpperCase()}`);
  if (r.kind !== 'inferred' && r.provenance && r.provenance.confidence !== 'high') parts.push(`${r.provenance.confidence} confidence`);
  return parts.join(' ');
}

function throughName(idx: ModelIndex, r: Relation): string | undefined {
  return r.through ? nameOf(idx, r.through) : r.throughName;
}

/** `posts.author_id -> users.id  n:1 FK ON DELETE CASCADE` / `posts <-> tags via posts_tags  n:m ORM`. */
function relationText(idx: ModelIndex, r: Relation): string {
  if (r.cardinality === 'many-to-many') {
    const via = throughName(idx, r);
    return `${nameOf(idx, r.from)} <-> ${nameOf(idx, r.to)}${via ? ` via ${via}` : ''}  ${relationFlags(r)}`;
  }
  return `${nameOf(idx, r.from)}.${cols(r.fromColumns)} -> ${nameOf(idx, r.to)}.${cols(r.toColumns)}  ${relationFlags(r)}`;
}

function relationOut(idx: ModelIndex, r: Relation): Record<string, unknown> {
  const via = throughName(idx, r);
  return {
    from: nameOf(idx, r.from),
    fromColumns: r.fromColumns,
    to: nameOf(idx, r.to),
    toColumns: r.toColumns,
    cardinality: r.cardinality,
    kind: r.kind,
    optional: r.optional,
    ...(r.onDelete ? { onDelete: r.onDelete } : {}),
    ...(r.onUpdate ? { onUpdate: r.onUpdate } : {}),
    ...(via ? { through: via } : {}),
    ...(r.name ? { name: r.name } : {}),
    ...(r.provenance ? { confidence: r.provenance.confidence } : {}),
    ...loc(r.source),
  };
}

function entityTag(e: Entity): string {
  if (e.external) return ' [external]';
  if (e.kind !== 'table') return ` [${e.kind}]`;
  return e.joinTable ? ' [join]' : '';
}

function text(t: string, structuredContent?: Record<string, unknown>): McpToolResult {
  return structuredContent ? { content: [{ type: 'text', text: t }], structuredContent } : { content: [{ type: 'text', text: t }] };
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function counts(model: SchemaModel) {
  const c = modelCounts(model);
  return { tables: c.tables, views: c.views, collections: c.collections, external: c.external, relations: c.relations, enums: c.enums };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// schema_overview
// ─────────────────────────────────────────────────────────────────────────────────────────────

const TOP = 10;

function schemaOverview(model: SchemaModel): McpToolResult {
  const idx = indexOf(model);
  const c = counts(model);
  const defined = model.entities.filter((e) => !e.external);
  const largest = [...defined]
    .sort((a, b) => b.columns.length - a.columns.length || naturalCompare(qualifiedName(a), qualifiedName(b)))
    .slice(0, TOP)
    .map((e) => ({ name: qualifiedName(e), columns: e.columns.length }));
  const mostConnected = defined
    .map((e) => ({ name: qualifiedName(e), relations: degree(idx, e.id) }))
    .filter((x) => x.relations > 0)
    .sort((a, b) => b.relations - a.relations || naturalCompare(a.name, b.name))
    .slice(0, TOP);
  const schemaCounts = new Map<string, number>();
  for (const e of defined) if (e.schema) schemaCounts.set(e.schema, (schemaCounts.get(e.schema) ?? 0) + 1);
  const unqualified = defined.filter((e) => !e.schema).length;
  const schemas = schemaCounts.size ? [...(unqualified ? [{ name: '(default)', tables: unqualified }] : []), ...[...schemaCounts].map(([name, tables]) => ({ name, tables }))] : [];
  const relationKinds = { 'foreign-key': 0, orm: 0, inferred: 0 };
  for (const r of model.relations) relationKinds[r.kind]++;
  const engines = model.engines.map((e) => ({ id: e.id, label: e.label, category: e.category, ...(e.evidence[0] ? { evidence: `${e.evidence[0].file}:${e.evidence[0].line + 1} ${e.evidence[0].detail}` } : {}) }));
  const warnings = model.warnings.slice(0, 20).map((w) => ({ ...(w.file ? { file: w.file } : {}), ...(w.line !== undefined ? { line: w.line + 1 } : {}), message: clip(w.message, 300) }));
  const s = model.stats;

  const lines: string[] = [];
  if (!model.entities.length) {
    lines.push(
      `No database schema found in "${model.workspaceName}" (${s.filesRead} of ${s.filesFound} candidate files read). DBNext reads SQL DDL / migrations, DBML, Prisma, TypeORM, Drizzle, Sequelize, Mongoose, Django, SQLAlchemy, Rails, Laravel, GORM, JPA, EF Core, Ecto and more; tests, fixtures and build output are skipped.`,
    );
  } else {
    lines.push(`"${model.workspaceName}": ${summaryText(model)}${c.external ? ` (+${c.external} external)` : ''}`);
    lines.push(`Databases: ${engines.length ? engines.map((e) => `${e.label}${e.evidence ? ` (${e.evidence})` : ''}`).join('; ') : 'engine not detected'}`);
    lines.push(`Sources: ${model.sources.map((x) => `${x.label} (${plural(x.files, 'file')}, ${plural(x.entities, 'entity', 'entities')})`).join('; ')}`);
    if (schemas.length) lines.push(`Schemas: ${schemas.map((x) => `${x.name} ${x.tables}`).join(', ')}`);
    lines.push(`Relations: ${relationKinds['foreign-key']} FK, ${relationKinds.orm} ORM, ${relationKinds.inferred} inferred from naming`);
    if (mostConnected.length) lines.push(`Most connected: ${mostConnected.map((x) => `${x.name} ${x.relations}`).join(', ')}`);
    if (largest.length) lines.push(`Largest: ${largest.map((x) => `${x.name} ${x.columns}`).join(', ')} (columns)`);
  }
  lines.push(`Scan: ${plural(s.filesParsed, 'schema file')} of ${s.filesRead} read, ${s.durationMs} ms${s.truncated ? ', file limit reached' : ''}, at ${model.generatedAt}`);
  if (model.warnings.length) {
    lines.push(`Warnings (${model.warnings.length}):`);
    for (const w of warnings.slice(0, 5)) lines.push(`  ${w.file ? `${w.file}${w.line ? `:${w.line}` : ''}: ` : ''}${clip(w.message, 160)}`);
  }
  return text(lines.join('\n'), {
    workspace: model.workspaceName,
    generatedAt: model.generatedAt,
    counts: c,
    engines,
    sources: model.sources.map((x) => ({ kind: x.kind, label: x.label, files: x.files, entities: x.entities })),
    schemas,
    relationKinds,
    largest,
    mostConnected,
    warnings: { total: model.warnings.length, items: warnings },
    stats: { filesFound: s.filesFound, filesRead: s.filesRead, filesParsed: s.filesParsed, durationMs: s.durationMs, truncated: s.truncated },
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// list_tables
// ─────────────────────────────────────────────────────────────────────────────────────────────

function sourceKindOf(value: string, model: SchemaModel): SourceKind {
  const v = value.toLowerCase();
  const kind = SOURCE_KINDS.find((k) => k === v || SOURCE_LABELS[k].toLowerCase() === v);
  if (kind) return kind;
  const present = model.sources.map((s) => s.kind).join(', ');
  throw new ToolError(`Unknown source "${value}". Sources in this project: ${present || 'none'}.`);
}

function textFilter(filter: string, idx: ModelIndex): (e: Entity) => boolean {
  if (filter.includes('*')) {
    const re = new RegExp(`^${filter.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
    return (e) => re.test(e.name) || re.test(qualifiedName(e)) || e.modelNames.some((m) => re.test(m));
  }
  const lower = filter.toLowerCase();
  const key = nameKeyOf(filter, idx.keyCache).key;
  const has = (name: string) => name.toLowerCase().includes(lower) || (!!key && nameKeyOf(name, idx.keyCache).key.includes(key));
  return (e) => has(qualifiedName(e)) || e.modelNames.some(has);
}

function tableRow(idx: ModelIndex, e: Entity): Record<string, unknown> {
  return {
    id: e.id,
    name: qualifiedName(e),
    kind: e.kind,
    columns: e.columns.length,
    relations: degree(idx, e.id),
    sources: sourcesOf(e.sources),
    ...(e.modelNames.length ? { models: e.modelNames } : {}),
    ...(e.external ? { external: true } : {}),
    ...(e.joinTable ? { joinTable: true } : {}),
    ...loc(e.source),
  };
}

/** Schema names the model omits (`Entity.schema` is only set for non-default schemas). */
const DEFAULT_SCHEMAS = new Set(['public', 'dbo', 'main', '(default)']);

function listTables(model: SchemaModel, args: Args): McpToolResult {
  const idx = indexOf(model);
  const filter = optString(args, 'filter');
  const schema = optString(args, 'schema')?.toLowerCase();
  const sourceArg = optString(args, 'source');
  const source = sourceArg ? sourceKindOf(sourceArg, model) : undefined;
  const kind = optString(args, 'kind') ? optEnum(args, 'kind', ['table', 'view', 'collection', 'external'] as const, 'table') : undefined;
  const offset = optInt(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = optInt(args, 'limit', 100, 1, 500);
  const matchesText = filter ? textFilter(filter, idx) : () => true;
  const all = model.entities
    .filter((e) => {
      if (schema !== undefined && (e.schema ?? '').toLowerCase() !== schema && !(DEFAULT_SCHEMAS.has(schema) && !e.schema)) return false;
      if (source && !e.sources.includes(source)) return false;
      if (kind === 'external' ? !e.external : kind && (e.kind !== kind || e.external)) return false;
      return matchesText(e);
    })
    .sort((a, b) => naturalCompare(qualifiedName(a), qualifiedName(b)));
  const page = all.slice(offset, offset + limit);
  const next = offset + page.length < all.length ? offset + page.length : undefined;
  const criteria = [filter && `filter "${filter}"`, schema && `schema ${schema}`, source && `source ${SOURCE_LABELS[source]}`, kind && `kind ${kind}`].filter(Boolean).join(', ');
  const lines = [`${page.length ? `${offset + 1}-${offset + page.length}` : '0'} of ${all.length}${criteria ? ` (${criteria})` : ''}${next !== undefined ? `; more with offset=${next}` : ''}`];
  for (const e of page) {
    const where = at(e.source);
    lines.push(`${qualifiedName(e)}${entityTag(e)} · ${e.columns.length} cols · ${degree(idx, e.id)} rels · ${sourcesOf(e.sources).join('+') || '-'}${where ? ` · ${where}` : ''}`);
  }
  if (!all.length && model.entities.length) lines.push('No match. Try search_schema for fuzzy matching.');
  return text(lines.join('\n'), { total: all.length, offset, ...(next !== undefined ? { nextOffset: next } : {}), tables: page.map((e) => tableRow(idx, e)) });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// describe_table
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_ENUM_VALUES = 30;

function enumOf(idx: ModelIndex, c: Column): EnumDef | undefined {
  return c.enumRef ? idx.enums.get(c.enumRef) : undefined;
}

function columnText(idx: ModelIndex, e: Entity, c: Column, notes: Notes | undefined): string {
  const parts = [c.name, columnType(c) || '?'];
  if (c.primaryKey) parts.push('PK');
  else if (!c.nullable) parts.push('NOT NULL');
  if (c.unique && !c.primaryKey) parts.push('UNIQUE');
  if (c.generated) parts.push('AUTO');
  if (c.default !== undefined && c.default !== '') parts.push(`DEFAULT ${clip(c.default, 80)}`);
  if (c.references) parts.push(`-> ${nameOf(idx, c.references.entity)}.${c.references.column ?? '?'}${c.references.inferred ? ' (inferred)' : ''}`);
  const en = enumOf(idx, c);
  if (en) {
    const shown = en.values.slice(0, MAX_ENUM_VALUES).join('|');
    parts.push(`enum ${en.name}(${shown}${en.values.length > MAX_ENUM_VALUES ? `|…+${en.values.length - MAX_ENUM_VALUES}` : ''})`);
  }
  if (c.provenance && isUncertain(c.provenance)) parts.push(`[${provenanceSummary(c.provenance)}]`);
  const note = columnNote(notes, e.id, c.name);
  const remarks = [c.comment && clip(c.comment), note && `note: ${clip(note)}`].filter(Boolean);
  return `  ${parts.join(' ')}${remarks.length ? ` -- ${remarks.join('; ')}` : ''}`;
}

function columnOut(idx: ModelIndex, e: Entity, c: Column, notes: Notes | undefined): Record<string, unknown> {
  const en = enumOf(idx, c);
  const note = columnNote(notes, e.id, c.name);
  return {
    name: c.name,
    type: columnType(c),
    nullable: c.nullable,
    primaryKey: c.primaryKey,
    unique: c.unique,
    ...(c.generated ? { generated: true } : {}),
    ...(c.default !== undefined ? { default: c.default } : {}),
    ...(c.isArray ? { isArray: true } : {}),
    ...(c.comment ? { comment: c.comment } : {}),
    ...(note ? { note } : {}),
    ...(en ? { enum: { name: en.name, values: en.values } } : {}),
    ...(c.references
      ? { references: { table: nameOf(idx, c.references.entity), ...(c.references.column ? { column: c.references.column } : {}), ...(c.references.inferred ? { inferred: true } : {}) } }
      : {}),
    ...(c.provenance ? { provenance: provenanceOut(c.provenance) } : {}),
    ...(c.source ? { line: c.source.line + 1 } : {}),
  };
}

/** Compact text description of one entity (also served as the `dbnext://tables/{name}` resource). */
export function describeEntityText(model: SchemaModel, e: Entity, notes?: Notes): string {
  const idx = indexOf(model);
  const rel = idx.rels.get(e.id) ?? { outgoing: [], incoming: [] };
  const head = [`${qualifiedName(e)}${entityTag(e) || ` [${e.kind}]`}`];
  if (e.modelNames.length) head.push(`model ${e.modelNames.join(', ')}`);
  if (e.sources.length) head.push(sourcesOf(e.sources).join('+'));
  if (e.engine) head.push(ENGINES[e.engine]?.label ?? e.engine);
  if (e.group) head.push(`group ${e.group}`);
  if (e.source) head.push(at(e.source));
  const lines = [head.join(' · ')];
  if (e.provenance) {
    const p = e.provenance;
    lines.push(`Derived: ${provenanceSummary(p)}${isUncertain(p) && p.notes.length ? ` - ${clip(p.notes.join(' '))}` : ''}`);
  }
  if (e.comment) lines.push(`Comment: ${clip(e.comment, 400)}`);
  const note = tableNote(notes, e.id);
  if (note) lines.push(`Note: ${clip(note, 600)}`);
  lines.push(`Columns (${e.columns.length}):`);
  for (const c of e.columns) lines.push(columnText(idx, e, c, notes));
  if (e.indexes.length) lines.push(`Indexes: ${e.indexes.map((i) => `${i.unique ? 'UNIQUE ' : ''}${i.name ?? ''}(${i.columns.join(',')})`).join('; ')}`);
  const out = rel.outgoing.filter((r) => r.cardinality !== 'many-to-many');
  const many = rel.outgoing.filter((r) => r.cardinality === 'many-to-many');
  if (out.length) {
    lines.push('References:');
    for (const r of out) lines.push(`  ${cols(r.fromColumns)} -> ${nameOf(idx, r.to)}.${cols(r.toColumns)}  ${relationFlags(r)}`);
  }
  if (rel.incoming.length) {
    lines.push('Referenced by:');
    for (const r of rel.incoming) lines.push(`  ${nameOf(idx, r.from)}.${cols(r.fromColumns)} -> ${cols(r.toColumns)}  ${relationFlags(r)}`);
  }
  if (many.length) {
    lines.push('Many-to-many:');
    for (const r of many) {
      const via = throughName(idx, r);
      lines.push(`  <-> ${nameOf(idx, r.from === e.id ? r.to : r.from)}${via ? ` via ${via}` : ''}  ${relationFlags(r)}`);
    }
  }
  if (e.files.length > 1) lines.push(`Files: ${e.files.join(', ')}`);
  return lines.join('\n');
}

function describeTable(ctx: McpToolContext, args: Args): McpToolResult {
  const model = ctx.model;
  const e = requireEntity(model, reqString(args, 'table'));
  const idx = indexOf(model);
  const rel = idx.rels.get(e.id) ?? { outgoing: [], incoming: [] };
  const note = tableNote(ctx.notes, e.id);
  return text(describeEntityText(model, e, ctx.notes), {
    id: e.id,
    name: e.name,
    ...(e.schema ? { schema: e.schema } : {}),
    kind: e.kind,
    models: e.modelNames,
    sources: sourcesOf(e.sources),
    ...(e.engine ? { engine: e.engine } : {}),
    ...(e.group ? { group: e.group } : {}),
    ...(e.comment ? { comment: e.comment } : {}),
    ...(note ? { note } : {}),
    ...(e.external ? { external: true } : {}),
    ...(e.joinTable ? { joinTable: true } : {}),
    ...loc(e.source),
    files: e.files,
    ...(e.provenance ? { provenance: provenanceOut(e.provenance) } : {}),
    columns: e.columns.map((c) => columnOut(idx, e, c, ctx.notes)),
    indexes: e.indexes.map((i) => ({ ...(i.name ? { name: i.name } : {}), columns: i.columns, unique: i.unique })),
    relationsOut: rel.outgoing.map((r) => relationOut(idx, r)),
    relationsIn: rel.incoming.map((r) => relationOut(idx, r)),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// search_schema
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface SearchMatch {
  kind: 'table' | 'view' | 'collection' | 'column' | 'enum' | 'enum value';
  name: string;
  table?: string;
  detail?: string;
  score: number;
  ref?: SourceRef;
}

const KIND_ORDER: Readonly<Record<SearchMatch['kind'], number>> = { table: 0, view: 0, collection: 0, enum: 1, column: 2, 'enum value': 3 };
const MIN_SCORE = 30;

/** Fuzzy search over table / model / column / enum names; best matches first. */
export function searchSchema(model: SchemaModel, query: string, kinds: ReadonlySet<'table' | 'column' | 'enum'> = new Set(['table', 'column', 'enum'])): SearchMatch[] {
  const idx = indexOf(model);
  const cache = idx.keyCache;
  const spaced = query.replace(/\./g, ' ');
  const out: SearchMatch[] = [];
  for (const e of model.entities) {
    const table = qualifiedName(e);
    if (kinds.has('table')) {
      const score = Math.max(matchScore(query, table, cache), matchScore(query, e.name, cache), ...e.modelNames.map((m) => matchScore(query, m, cache)));
      if (score >= MIN_SCORE) {
        const detail = `${e.columns.length} cols${e.modelNames.length ? `, model ${e.modelNames.join(', ')}` : ''}${e.external ? ', external' : ''}`;
        out.push({ kind: e.kind, name: table, detail, score, ref: e.source });
      }
    }
    if (kinds.has('column')) {
      for (const c of e.columns) {
        const score = Math.max(matchScore(query, c.name, cache), Math.round(0.9 * matchScore(spaced, `${e.name} ${c.name}`, cache)));
        if (score < MIN_SCORE) continue;
        const target = c.references ? ` -> ${nameOf(idx, c.references.entity)}.${c.references.column ?? '?'}${c.references.inferred ? ' (inferred)' : ''}` : '';
        out.push({ kind: 'column', name: c.name, table, detail: `${columnType(c) || '?'}${c.primaryKey ? ' PK' : ''}${target}`, score, ref: c.source ?? e.source });
      }
    }
  }
  if (kinds.has('enum')) {
    for (const en of model.enums) {
      const name = en.schema ? `${en.schema}.${en.name}` : en.name;
      const score = Math.max(matchScore(query, name, cache), matchScore(query, en.name, cache));
      if (score >= MIN_SCORE) out.push({ kind: 'enum', name, detail: en.values.slice(0, 12).join('|') + (en.values.length > 12 ? '|…' : ''), score, ref: en.source });
      for (const v of en.values) {
        const vs = matchScore(query, v, cache);
        if (vs >= 90) out.push({ kind: 'enum value', name: v, table: name, score: vs - 5, ref: en.source });
      }
    }
  }
  return out.sort((a, b) => b.score - a.score || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.length - b.name.length || naturalCompare(`${a.table ?? ''}.${a.name}`, `${b.table ?? ''}.${b.name}`));
}

function searchTool(model: SchemaModel, args: Args): McpToolResult {
  const query = reqString(args, 'query');
  const limit = optInt(args, 'limit', 15, 1, 100);
  const list = optStringList(args, 'kinds');
  const allowed = ['table', 'column', 'enum'] as const;
  const kinds = new Set<(typeof allowed)[number]>();
  for (const k of list ?? allowed) {
    const v = k.toLowerCase().replace(/s$/, '');
    if (!(allowed as readonly string[]).includes(v)) throw new ToolError(`"kinds" entries must be table, column or enum.`);
    kinds.add(v as (typeof allowed)[number]);
  }
  const all = searchSchema(model, query, kinds);
  const shown = all.slice(0, limit);
  const lines = [all.length ? `${plural(all.length, 'match', 'matches')} for "${query}"${all.length > shown.length ? `, best ${shown.length}` : ''}:` : `No match for "${query}". Try a shorter or different word, or list_tables.`];
  for (const m of shown) {
    const name = m.kind === 'column' ? `${m.table}.${m.name}` : m.kind === 'enum value' ? `${m.table}: ${m.name}` : m.name;
    lines.push(`${m.kind} ${name}${m.detail ? ` (${m.detail})` : ''}${m.ref ? ` · ${at(m.ref)}` : ''}`);
  }
  return text(lines.join('\n'), {
    query,
    total: all.length,
    matches: shown.map((m) => ({ kind: m.kind, name: m.name, ...(m.table ? { table: m.table } : {}), ...(m.detail ? { detail: m.detail } : {}), score: m.score, ...loc(m.ref) })),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// get_relations
// ─────────────────────────────────────────────────────────────────────────────────────────────

function edgesOf(idx: ModelIndex, id: string, inferred: boolean): Relation[] {
  const list = idx.adjacency.get(id) ?? [];
  return inferred ? list : list.filter((r) => r.kind !== 'inferred');
}

function otherEnd(r: Relation, id: string): string {
  return r.from === id ? r.to : r.from;
}

/** Breadth-first distances from `start` up to `depth` hops. */
function neighbourhood(idx: ModelIndex, start: string, depth: number, inferred: boolean): Map<string, number> {
  const dist = new Map([[start, 0]]);
  let frontier = [start];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const r of edgesOf(idx, id, inferred)) {
        const o = otherEnd(r, id);
        if (!dist.has(o)) {
          dist.set(o, d);
          next.push(o);
        }
      }
    }
    frontier = next;
  }
  return dist;
}

function sqlIdent(name: string): string {
  return name
    .split('.')
    .map((p) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? p : `"${p.replace(/"/g, '""')}"`))
    .join('.');
}

/** `FROM a JOIN b ON b.id = a.b_id …` for a path, when every step has known, matching key columns. */
function joinChain(idx: ModelIndex, tables: string[], steps: Relation[]): string | undefined {
  if (new Set(tables).size !== tables.length) return undefined;
  const parts = [`FROM ${sqlIdent(nameOf(idx, tables[0]))}`];
  for (let i = 0; i < steps.length; i++) {
    const r = steps[i];
    const here = tables[i];
    const next = tables[i + 1];
    if (r.cardinality === 'many-to-many' || !r.fromColumns.length || r.fromColumns.length !== r.toColumns.length) return undefined;
    const hereCols = r.from === here ? r.fromColumns : r.toColumns;
    const nextCols = r.from === here ? r.toColumns : r.fromColumns;
    const a = sqlIdent(nameOf(idx, here));
    const b = sqlIdent(nameOf(idx, next));
    parts.push(`JOIN ${b} ON ${nextCols.map((c, k) => `${b}.${sqlIdent(c)} = ${a}.${sqlIdent(hereCols[k])}`).join(' AND ')}`);
  }
  return parts.join(' ');
}

const MAX_PATHS = 5;

/** Up to MAX_PATHS shortest paths from `start` to `goal` (as table id lists plus the relation of each step). */
function shortestPaths(idx: ModelIndex, start: string, goal: string, maxHops: number, inferred: boolean): { tables: string[]; steps: Relation[] }[] {
  const dist = new Map([[start, 0]]);
  const preds = new Map<string, { from: string; rel: Relation }[]>();
  let frontier = [start];
  for (let d = 1; d <= maxHops && frontier.length && !dist.has(goal); d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const r of edgesOf(idx, id, inferred)) {
        const o = otherEnd(r, id);
        if (o === id) continue;
        const known = dist.get(o);
        if (known === undefined) {
          dist.set(o, d);
          next.push(o);
        }
        if ((known ?? d) === d) {
          const list = preds.get(o) ?? [];
          list.push({ from: id, rel: r });
          preds.set(o, list);
        }
      }
    }
    frontier = next;
  }
  if (!dist.has(goal)) return [];
  const paths: { tables: string[]; steps: Relation[] }[] = [];
  const walk = (id: string, tables: string[], steps: Relation[]) => {
    if (paths.length >= MAX_PATHS) return;
    if (id === start) {
      paths.push({ tables: [start, ...tables], steps: [...steps] });
      return;
    }
    for (const p of preds.get(id) ?? []) walk(p.from, [id, ...tables], [p.rel, ...steps]);
  };
  walk(goal, [], []);
  return paths;
}

function getRelations(model: SchemaModel, args: Args): McpToolResult {
  const idx = indexOf(model);
  const start = requireEntity(model, reqString(args, 'table'));
  const toArg = optString(args, 'to');
  const inferred = optBool(args, 'include_inferred', true);
  const startName = qualifiedName(start);
  const note = inferred ? '' : ' (inferred relations excluded)';

  if (toArg) {
    const goal = requireEntity(model, toArg);
    if (goal.id === start.id) throw new ToolError('"table" and "to" are the same table.');
    const maxHops = optInt(args, 'depth', 6, 1, 10);
    const paths = shortestPaths(idx, start.id, goal.id, maxHops, inferred);
    const goalName = qualifiedName(goal);
    const hops = paths[0]?.steps.length ?? 0;
    const outPaths = paths.map((p) => {
      const join = joinChain(idx, p.tables, p.steps);
      return { tables: p.tables.map((id) => nameOf(idx, id)), steps: p.steps.map((r) => relationOut(idx, r)), ...(join ? { join } : {}) };
    });
    const lines: string[] = [];
    if (!paths.length) {
      lines.push(`No connection between ${startName} and ${goalName} within ${maxHops} hops${note}.`);
    } else {
      lines.push(`${startName} -> ${goalName}: ${plural(paths.length, 'shortest path')}${paths.length === MAX_PATHS ? ' (first 5)' : ''}, ${plural(hops, 'hop')}${note}`);
      paths.forEach((p, i) => {
        lines.push(`${i + 1}. ${outPaths[i].tables.join(' - ')}`);
        for (const r of p.steps) lines.push(`   ${relationText(idx, r)}`);
        if (outPaths[i].join) lines.push(`   ${outPaths[i].join}`);
      });
    }
    return text(lines.join('\n'), { mode: 'path', table: startName, to: goalName, hops, paths: outPaths });
  }

  const depth = optInt(args, 'depth', 1, 1, 4);
  const limit = optInt(args, 'limit', 80, 1, 400);
  const dist = neighbourhood(idx, start.id, depth, inferred);
  const seen = new Set<string>();
  const rels: { r: Relation; d: number }[] = [];
  for (const [id, d] of dist) {
    if (d >= depth) continue;
    for (const r of edgesOf(idx, id, inferred)) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      rels.push({ r, d: d + 1 });
    }
  }
  rels.sort((a, b) => a.d - b.d || naturalCompare(relationText(idx, a.r), relationText(idx, b.r)));
  const shown = rels.slice(0, limit);
  const tables = [...dist].sort((a, b) => a[1] - b[1] || naturalCompare(nameOf(idx, a[0]), nameOf(idx, b[0]))).map(([id, d]) => ({ name: nameOf(idx, id), distance: d }));
  const inferredCount = shown.filter((x) => x.r.kind === 'inferred').length;
  const lines = [
    rels.length
      ? `${startName}: ${plural(tables.length - 1, 'table')} within ${plural(depth, 'hop')}, ${plural(rels.length, 'relation')}${inferredCount ? ` (${inferredCount} inferred)` : ''}${note}${shown.length < rels.length ? `; first ${shown.length} shown` : ''}`
      : `${startName} has no relations${note}.`,
  ];
  for (const { r, d } of shown) lines.push(`${depth > 1 ? `[${d}] ` : ''}${relationText(idx, r)}`);
  return text(lines.join('\n'), {
    mode: 'neighbourhood',
    table: startName,
    depth,
    tables,
    relations: shown.map((x) => relationOut(idx, x.r)),
    truncated: shown.length < rels.length,
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// get_diagram
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_WHOLE_DIAGRAM = 60;
const MAX_DIAGRAM_TABLES = 150;

function getDiagram(model: SchemaModel, args: Args): McpToolResult {
  const idx = indexOf(model);
  const names = optStringList(args, 'tables');
  const format = optEnum(args, 'format', ['mermaid', 'dbml'] as const, 'mermaid');
  const columns = optEnum(args, 'columns', ['auto', 'all', 'keys', 'none'] as const, 'auto');
  const inferred = optBool(args, 'include_inferred', true);
  if (!model.entities.length) throw new ToolError('No database schema was found in this project, so there is nothing to draw.');
  let ids: string[] | undefined;
  let scope = `all ${plural(model.entities.length, 'table')}`;
  let truncated = false;
  if (names) {
    const roots = names.map((n) => requireEntity(model, n).id);
    const depth = optInt(args, 'depth', 1, 0, 3);
    const dist = new Map<string, number>();
    for (const root of roots) {
      for (const [id, d] of neighbourhood(idx, root, depth, inferred)) if (d < (dist.get(id) ?? Infinity)) dist.set(id, d);
    }
    const ordered = [...dist].sort((a, b) => a[1] - b[1] || naturalCompare(nameOf(idx, a[0]), nameOf(idx, b[0]))).map(([id]) => id);
    truncated = ordered.length > MAX_DIAGRAM_TABLES;
    ids = ordered.slice(0, MAX_DIAGRAM_TABLES);
    scope = `${plural(ids.length, 'table')}: ${roots.map((id) => nameOf(idx, id)).join(', ')}${depth ? ` + neighbours to depth ${depth}` : ''}${truncated ? ` (capped at ${MAX_DIAGRAM_TABLES})` : ''}`;
  } else if (model.entities.length > MAX_WHOLE_DIAGRAM) {
    throw new ToolError(
      `The schema has ${model.entities.length} tables; pass "tables" (plus "depth") to draw a readable subset, or read the dbnext://schema.mermaid resource for everything.`,
    );
  }
  const diagram =
    format === 'dbml'
      ? toDbml(model, { entityIds: ids, inferred }).trimEnd()
      : toMermaid(model, { entityIds: ids, inferred, columns, maxLength: 20_000 });
  return text(`${format === 'dbml' ? 'DBML' : 'Mermaid ER diagram'} of ${scope}:\n\`\`\`${format}\n${diagram}\n\`\`\``);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// rescan
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_LISTED = 50;

async function rescanTool(ctx: McpToolContext): Promise<McpToolResult> {
  if (!ctx.rescan) throw new ToolError('This server cannot rescan.');
  const before = ctx.model;
  const after = await ctx.rescan();
  const diff = diffSchemas(before, after);
  const summary = diffSummaryText(diff);
  const names = (kind: 'added' | 'removed' | 'changed') => diff.entities.filter((e) => e.kind === kind).map((e) => e.name);
  const added = names('added');
  const removed = names('removed');
  const modified = names('changed');
  const list = (label: string, xs: string[]) => (xs.length ? ` ${label}: ${xs.slice(0, MAX_LISTED).join(', ')}${xs.length > MAX_LISTED ? ', …' : ''}.` : '');
  const lines = [
    `Rescanned in ${after.stats.durationMs} ms: ${after.entities.length ? summaryText(after) : 'no schema found'}.`,
    `${summary}.${list('Added', added)}${list('Removed', removed)}${list('Changed', modified)}`,
  ];
  return text(lines.join('\n'), {
    changed: diff.summary.total > 0,
    summary,
    counts: counts(after),
    added: added.slice(0, MAX_LISTED),
    removed: removed.slice(0, MAX_LISTED),
    modified: modified.slice(0, MAX_LISTED),
    durationMs: after.stats.durationMs,
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Dispatch
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function findTool(name: string): McpTool | undefined {
  return MCP_TOOLS.find((t) => t.name === name);
}

/**
 * Runs a tool. Bad arguments, unknown tables and unexpected failures come back as `isError`
 * results (tool execution errors the agent can read and recover from), never as exceptions.
 */
export async function callTool(ctx: McpToolContext, name: string, args: Args = {}): Promise<McpToolResult> {
  try {
    switch (name) {
      case 'schema_overview':
        return schemaOverview(ctx.model);
      case 'list_tables':
        return listTables(ctx.model, args);
      case 'describe_table':
        return describeTable(ctx, args);
      case 'search_schema':
        return searchTool(ctx.model, args);
      case 'get_relations':
        return getRelations(ctx.model, args);
      case 'get_diagram':
        return getDiagram(ctx.model, args);
      case 'rescan':
        return await rescanTool(ctx);
      default:
        throw new ToolError(`Unknown tool "${name}".`);
    }
  } catch (e) {
    const message = e instanceof ToolError ? e.message : `Internal error: ${e instanceof Error ? e.message : String(e)}`;
    return { content: [{ type: 'text', text: message }], isError: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Resources
// ─────────────────────────────────────────────────────────────────────────────────────────────

const TABLE_PREFIX = 'dbnext://tables/';

export const MCP_RESOURCES: readonly McpResource[] = [
  { uri: 'dbnext://schema.json', name: 'schema.json', title: 'Database model (JSON)', description: 'The full DBNext model: entities, columns, relations, enums, engines, provenance.', mimeType: 'application/json' },
  { uri: 'dbnext://schema.mermaid', name: 'schema.mermaid', title: 'ER diagram (Mermaid)', description: 'Mermaid erDiagram of every table.', mimeType: 'text/vnd.mermaid' },
  { uri: 'dbnext://schema.dbml', name: 'schema.dbml', title: 'Schema (DBML)', description: 'The schema as DBML (dbdiagram.io).', mimeType: 'text/plain' },
];

export const MCP_RESOURCE_TEMPLATES: readonly McpResourceTemplate[] = [
  { uriTemplate: `${TABLE_PREFIX}{name}`, name: 'table', title: 'Table description', description: 'Columns, keys, indexes and relations of one table (same text as describe_table).', mimeType: 'text/plain' },
];

/** URI of a table resource: its qualified name when that resolves back to it, else its id. */
export function tableUri(model: SchemaModel, e: Entity): string {
  const name = qualifiedName(e);
  return `${TABLE_PREFIX}${encodeURIComponent(findEntity(model, name).entity === e ? name : e.id)}`;
}

const PAGE_SIZE = 200;

/** Static resources first, then one resource per table, paginated with an opaque numeric cursor. */
export function listResources(model: SchemaModel, cursor?: string): { resources: McpResource[]; nextCursor?: string } {
  const start = cursor === undefined ? 0 : Number(cursor);
  if (!Number.isInteger(start) || start < 0) throw new ToolError('Invalid cursor.');
  const tables: McpResource[] = model.entities
    .filter((e) => !e.external)
    .map((e) => ({ uri: tableUri(model, e), name: qualifiedName(e), title: `${e.kind} ${qualifiedName(e)}`, mimeType: 'text/plain' }));
  const all = [...MCP_RESOURCES, ...tables];
  const page = all.slice(start, start + PAGE_SIZE);
  return start + PAGE_SIZE < all.length ? { resources: page, nextCursor: String(start + PAGE_SIZE) } : { resources: page };
}

/** Contents of a `dbnext://` resource, or `undefined` when there is no such resource. */
export function readResource(ctx: McpToolContext, uri: string): McpResourceContents | undefined {
  const model = ctx.model;
  switch (uri) {
    case 'dbnext://schema.json':
      return { uri, mimeType: 'application/json', text: JSON.stringify(model) };
    case 'dbnext://schema.mermaid':
      return { uri, mimeType: 'text/vnd.mermaid', text: toMermaid(model) };
    case 'dbnext://schema.dbml':
      return { uri, mimeType: 'text/plain', text: toDbml(model) };
  }
  if (!uri.startsWith(TABLE_PREFIX)) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(uri.slice(TABLE_PREFIX.length));
  } catch {
    return undefined;
  }
  const found = findEntity(model, name);
  return found.entity ? { uri, mimeType: 'text/plain', text: describeEntityText(model, found.entity, ctx.notes) } : undefined;
}
