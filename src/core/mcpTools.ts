/**
 * Model Context Protocol tools and resources over a resolved `SchemaModel`: what AI coding agents
 * (Claude Code, Cursor, Copilot, Windsurf…) call to learn the project's database before they write
 * queries, migrations or ORM code. Pure functions, no Node / VS Code APIs: the stdio server
 * (`src/cli/mcp.ts` through `mcpProtocol.ts`) feeds them the scanned model and notes.
 *
 * Agents pay per token, so every result carries a terse plain-text rendering in `content` that is
 * complete enough to act on, and the full data in `structuredContent` (described by `outputSchema`).
 * Line numbers in results are 1-based (the model stores 0-based lines).
 *
 * The data comes from the schema query layer (schemaQuery.ts), which the VS Code language model
 * tools and `@dbnext` share: this module only validates arguments and renders.
 */

import { CODEGEN_TARGET_IDS } from './codegen';
import { diffSchemas, diffSummaryText } from './diff';
import { toMermaid } from './export';
import { toDbml } from './exportDiagrams';
import { columnType, isUncertain, modelCounts, provenanceSummary, qualifiedName, summaryText } from './format';
import { DELETE_ACTION_LABELS, SQL_DIALECTS, describeStep, impactOf, joinKinds, toSelectSql, type ImpactEdge, type ImpactEffect, type JoinStep, type SqlDialect } from './joinPath';
import { RULES, isRuleId, type RuleId, type RuleLevel } from './lint';
import { lintCounts } from './lintReport';
import { ENGINES, SOURCE_LABELS, type Cardinality, type Entity, type Provenance, type Relation, type RelationKind, type SchemaModel, type SourceKind, type SourceRef } from './model';
import { naturalCompare } from './naming';
import type { Notes } from './notes';
import {
  DEFAULT_AI_SEED_ROWS,
  DEFAULT_MAX_JOINS,
  MAX_AI_SEED_ROWS,
  codegenTargetOf,
  columnBrief,
  dialectOf,
  entityName,
  generateCodeFor,
  generateDdlFor,
  generateSeedFor,
  generatedText,
  impactText,
  joinClause,
  joinPlanText,
  lintFindings,
  lintText,
  listTables as listEntities,
  lookupEntity,
  overviewOf,
  parseDialect,
  planJoins,
  relationById,
  relationCount,
  relationsAround,
  searchSchema,
  sourceKindOf,
  suggestEntities,
  tableDetails,
  type ColumnDetails,
  type Join,
  type SearchKind,
} from './schemaQuery';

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
  /** Schema Doctor rule levels configured for the project (`dbnext.lint.rules`). */
  lintRules?: Partial<Record<RuleId, RuleLevel>>;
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
const KIND_CHOICE = choice(['foreign-key', 'orm', 'inferred'], '`inferred` = guessed from naming conventions, not declared.');
const JOIN_STEP_SCHEMA = obj(
  {
    from: str('Table already in the query.'),
    to: str('Table this join adds.'),
    join: choice(['JOIN', 'LEFT JOIN'], 'LEFT JOIN where a nullable foreign key is followed (and below it).'),
    on: str('The reference used, foreign key holder first: `orders.user_id -> users.id`.'),
    fromColumns: arr(str(), 'Columns of `from`, pairwise equal to `toColumns`.'),
    toColumns: arr(str()),
    kind: KIND_CHOICE,
    cardinality: choice(['many-to-one', 'one-to-one', 'many-to-many']),
    optional: bool('The foreign key is nullable.'),
    joinTable: str('Many-to-many join table that is not in the model, joined through.'),
    guessed: bool('Some column names were guessed from naming conventions.'),
  },
  ['from', 'to', 'join', 'on', 'fromColumns', 'toColumns', 'kind', 'cardinality', 'optional'],
);
const DELETE_ACTIONS = ['CASCADE', 'SET NULL', 'SET DEFAULT', 'RESTRICT', 'NO ACTION', 'not declared'];
const IMPACT_EDGE_SCHEMA = obj(
  {
    from: str('Table holding the foreign key.'),
    fromColumns: arr(str()),
    to: str('Referenced table.'),
    toColumns: arr(str()),
    onDelete: choice(DELETE_ACTIONS),
    declared: str('ON DELETE as written in the source.'),
    kind: KIND_CHOICE,
    manyToMany: bool('Link row of a many-to-many relation (held by its join table).'),
    file: str(),
    line: int(),
  },
  ['from', 'fromColumns', 'to', 'toColumns', 'onDelete', 'kind'],
);
const EFFECTS: readonly ImpactEffect[] = ['cascade', 'blocked', 'set null', 'set default', 'unknown', 'indirect'];
const SEVERITIES = ['error', 'warning', 'info'] as const;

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
      'Without `to`: the relations around a table up to `depth` hops (default 1, max 4). With `to`: the cheapest ways two tables connect (up to `depth` joins, default 6; declared foreign keys preferred), each with a ready-to-use SQL FROM/JOIN chain, the same paths as find_join_path. Inferred relations (guessed from naming) are included and labelled unless include_inferred is false.',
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
    name: 'find_join_path',
    title: 'How to join tables',
    description:
      "How to join two or more tables in SQL: the cheapest chain of relations (declared foreign keys preferred over ORM associations, then relations inferred from naming), up to `alternatives` other ways for two tables (e.g. billing vs shipping address), the tree connecting three or more, and a ready SELECT with the exact join columns in the project's SQL dialect (or `dialect`). The same answer as the DB Map's path mode. Call it before writing a query that combines tables instead of guessing join columns.",
    inputSchema: obj(
      {
        tables: { ...arr(str(), 'Two or more tables (names, qualified names, ids or model names), e.g. ["users", "products"].'), minItems: 2, maxItems: 10 },
        dialect: choice(
          SQL_DIALECTS.map((d) => d.id),
          'SQL dialect of the generated query (default: the database the tables live in).',
        ),
        alternatives: int('Two tables: how many ways to list, the best included (default 3, max 5).', { minimum: 1, maximum: 5 }),
        include_inferred: bool('Use relations guessed from naming conventions (default true).'),
      },
      ['tables'],
    ),
    outputSchema: obj(
      {
        tables: arr(str()),
        dialect: str(),
        connected: bool(),
        paths: arr(
          obj(
            {
              tables: arr(str(), 'Tables in join order: the first goes in FROM.'),
              joins: int(),
              weight: int('Join cost: 2 per foreign key, 3 per ORM association, 5 per inferred relation.'),
              inferred: int('Joins over relations inferred from naming.'),
              guessed: bool(),
              steps: arr(JOIN_STEP_SCHEMA),
              join: str('FROM / JOIN clauses.'),
            },
            ['tables', 'joins', 'steps', 'join'],
          ),
          'Two tables: best first, then the alternatives. Three or more: the connecting tree.',
        ),
        sql: str('SELECT statement for the first path (or the tree).'),
        unreachable: arr(str(), 'Requested tables no relation connects to the others.'),
      },
      ['tables', 'dialect', 'connected', 'paths', 'unreachable'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'delete_impact',
    title: 'Delete impact',
    description:
      'What deleting a row of a table does to the rest of the schema: every table that references it directly or transitively, layer by layer, with the effect on each (rows deleted by CASCADE, delete blocked by RESTRICT / NO ACTION, SET NULL, SET DEFAULT, or no ON DELETE declared) and the foreign keys it goes through. Call it before writing a DELETE, a cleanup job, or a migration that drops or changes a referenced table.',
    inputSchema: obj(
      {
        table: TABLE_ARG,
        max_tables: int('Most dependent tables to list (default 100, max 500).', { minimum: 1, maximum: 500 }),
      },
      ['table'],
    ),
    outputSchema: obj(
      {
        table: str(),
        summary: str(),
        counts: obj(Object.fromEntries(EFFECTS.map((e) => [e, int()])), [...EFFECTS]),
        total: int('Dependent tables.'),
        layers: arr(
          obj(
            {
              distance: int('References between this layer and the deleted table (1 = references it directly).'),
              tables: arr(obj({ name: str(), effect: choice(EFFECTS), via: arr(IMPACT_EDGE_SCHEMA) }, ['name', 'effect', 'via'])),
            },
            ['distance', 'tables'],
          ),
        ),
        selfReferences: arr(IMPACT_EDGE_SCHEMA),
        notes: arr(str()),
        truncated: bool(),
      },
      ['table', 'summary', 'counts', 'total', 'layers', 'notes', 'truncated'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'lint_schema',
    title: 'Schema Doctor findings',
    description:
      "Design problems in the project's schema found by DBNext's Schema Doctor: tables without a primary key, foreign keys whose type differs from the referenced key or that have no index, SET NULL on NOT NULL columns, join tables allowing duplicates, duplicate indexes, money stored as floats, reserved words as names, invalid enum defaults and more. Each finding has a severity, rule id, message, fix and file:line. Filter by table, minimum severity or rules. Use it when reviewing a schema or before changing a table.",
    inputSchema: obj({
      table: str('Only findings about this table and the relations it takes part in.'),
      min_severity: choice(SEVERITIES, 'Lowest severity to report (default info: everything).'),
      rules: arr(
        choice(RULES.map((r) => r.id)),
        'Only these rules (rules that are off by default are turned on).',
      ),
      limit: int('Most findings to list (default 50, max 500).', { minimum: 1, maximum: 500 }),
    }),
    outputSchema: obj(
      {
        table: str(),
        total: int(),
        counts: obj({ error: int(), warning: int(), info: int() }, ['error', 'warning', 'info']),
        findings: arr(
          obj(
            { rule: str(), severity: choice(SEVERITIES), message: str(), table: str(), column: str(), hint: str(), file: str(), line: int() },
            ['rule', 'severity', 'message'],
          ),
        ),
        truncated: bool(),
      },
      ['total', 'counts', 'findings', 'truncated'],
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
    name: 'generate_code',
    title: 'Generate ORM / type code',
    description:
      "Translates the scanned schema, whatever it was read from, into another technology's schema code that maps the same tables and columns: Prisma, Drizzle, SQLAlchemy 2.0, Django, TypeORM, TypeScript row types, Zod or Pydantic. Optionally for some tables only (foreign keys to the others become plain columns). Output is cut at about 40 KB; ask for fewer tables to get the rest.",
    inputSchema: obj(
      {
        target: choice(CODEGEN_TARGET_IDS, 'Technology to generate.'),
        tables: arr(str(), 'Only these tables (default: all).'),
      },
      ['target'],
    ),
    annotations: READ_ONLY,
  },
  {
    name: 'generate_ddl',
    title: 'Generate SQL DDL',
    description:
      "CREATE TABLE / INDEX / constraint statements for the scanned schema in one SQL dialect (default: the project's), whatever the schema was read from (an ORM, migrations or DDL of another database). Uncertain parts (views, relations inferred from naming, application-side defaults) become comments. Optionally for some tables only. Output is cut at about 40 KB.",
    inputSchema: obj({
      dialect: choice(
        SQL_DIALECTS.map((d) => d.id),
        "SQL dialect (default: the project's database).",
      ),
      tables: arr(str(), 'Only these tables (default: all).'),
      if_not_exists: bool('Use CREATE ... IF NOT EXISTS (default false).'),
    }),
    annotations: READ_ONLY,
  },
  {
    name: 'generate_seed',
    title: 'Generate seed data',
    description:
      `Realistic, referentially valid sample rows for the scanned schema: parents before children, foreign keys pointing at generated parents, unique columns unique. SQL INSERT statements (default, in the project's dialect) or JSON fixtures. Deterministic for a given seed. At most ${MAX_AI_SEED_ROWS} rows per table (default ${DEFAULT_AI_SEED_ROWS}); for more, use the \`dbnext seed\` command line. Output is cut at about 40 KB.`,
    inputSchema: obj({
      tables: arr(str(), 'Only these tables, plus the tables their NOT NULL foreign keys need (default: all).'),
      rows: int(`Rows per table (default ${DEFAULT_AI_SEED_ROWS}, max ${MAX_AI_SEED_ROWS}).`, { minimum: 1, maximum: MAX_AI_SEED_ROWS }),
      dialect: choice(
        SQL_DIALECTS.map((d) => d.id),
        "SQL dialect of the INSERT statements (default: the project's database).",
      ),
      format: choice(['sql', 'json'], '`sql` (default): INSERT statements. `json`: { table: [rows] } fixtures.'),
      seed: int('Random seed: the same seed gives the same rows (default 1).'),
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
    'Start with schema_overview; find names with search_schema (snake/camel/plural tolerant); read a table with describe_table; see its neighbours with get_relations; draw a subset with get_diagram.',
    "Before writing a query that combines tables, call find_join_path (join chain, alternatives and a ready SELECT in the project's dialect). Before deleting rows or changing a referenced table, call delete_impact (cascades, blocking references, SET NULL). lint_schema lists design problems (Schema Doctor).",
    'generate_code (Prisma, Drizzle, SQLAlchemy, Django, TypeORM, TypeScript, Zod, Pydantic), generate_ddl (CREATE statements per SQL dialect) and generate_seed (sample INSERTs or JSON) write code from the schema; pass "tables" to keep them small.',
    'Relations of kind "inferred" are guesses from naming conventions, not declared constraints. Locations are file:line relative to the project root.',
    'The map updates when schema files change; call rescan right after editing them if results look stale.',
  ].join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Resolving tables
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The entity an agent names, or a ToolError listing the candidates / close names it can retry with. */
function requireEntity(model: SchemaModel, query: string): Entity {
  const found = lookupEntity(model, query);
  if (found.entity) return found.entity;
  if (found.candidates.length > 1) {
    const list = found.candidates.map((e) => `${qualifiedName(e)} (id ${e.id}${e.kind !== 'table' ? `, ${e.kind}` : ''})`).join(', ');
    throw new ToolError(`"${query}" is ambiguous: ${list}. Pass the id.`);
  }
  const suggestions = suggestEntities(model, query).map((e) => qualifiedName(e));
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

function throughName(model: SchemaModel, r: Relation): string | undefined {
  return r.through ? entityName(model, r.through) : r.throughName;
}

/** `posts.author_id -> users.id  n:1 FK ON DELETE CASCADE` / `posts <-> tags via posts_tags  n:m ORM`. */
function relationText(model: SchemaModel, r: Relation): string {
  if (r.cardinality === 'many-to-many') {
    const via = throughName(model, r);
    return `${entityName(model, r.from)} <-> ${entityName(model, r.to)}${via ? ` via ${via}` : ''}  ${relationFlags(r)}`;
  }
  return `${entityName(model, r.from)}.${cols(r.fromColumns)} -> ${entityName(model, r.to)}.${cols(r.toColumns)}  ${relationFlags(r)}`;
}

function relationOut(model: SchemaModel, r: Relation): Record<string, unknown> {
  const via = throughName(model, r);
  return {
    from: entityName(model, r.from),
    fromColumns: r.fromColumns,
    to: entityName(model, r.to),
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
  const c = counts(model);
  const o = overviewOf(model, TOP);
  const largest = o.largest.map((x) => ({ name: qualifiedName(x.entity), columns: x.columns }));
  const mostConnected = o.mostConnected.map((x) => ({ name: qualifiedName(x.entity), relations: x.relations }));
  const { schemas, relationKinds } = o;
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

function tableRow(model: SchemaModel, e: Entity): Record<string, unknown> {
  return {
    id: e.id,
    name: qualifiedName(e),
    kind: e.kind,
    columns: e.columns.length,
    relations: relationCount(model, e.id),
    sources: sourcesOf(e.sources),
    ...(e.modelNames.length ? { models: e.modelNames } : {}),
    ...(e.external ? { external: true } : {}),
    ...(e.joinTable ? { joinTable: true } : {}),
    ...loc(e.source),
  };
}

function listTables(model: SchemaModel, args: Args): McpToolResult {
  const filter = optString(args, 'filter');
  const schema = optString(args, 'schema')?.toLowerCase();
  const sourceArg = optString(args, 'source');
  const source = sourceArg ? sourceKindOf(sourceArg) : undefined;
  if (sourceArg && !source) {
    const present = model.sources.map((s) => s.kind).join(', ');
    throw new ToolError(`Unknown source "${sourceArg}". Sources in this project: ${present || 'none'}.`);
  }
  const kind = optString(args, 'kind') ? optEnum(args, 'kind', ['table', 'view', 'collection', 'external'] as const, 'table') : undefined;
  const offset = optInt(args, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const limit = optInt(args, 'limit', 100, 1, 500);
  const all = listEntities(model, { text: filter, schema, source, kind });
  const page = all.slice(offset, offset + limit);
  const next = offset + page.length < all.length ? offset + page.length : undefined;
  const criteria = [filter && `filter "${filter}"`, schema && `schema ${schema}`, source && `source ${SOURCE_LABELS[source]}`, kind && `kind ${kind}`].filter(Boolean).join(', ');
  const lines = [`${page.length ? `${offset + 1}-${offset + page.length}` : '0'} of ${all.length}${criteria ? ` (${criteria})` : ''}${next !== undefined ? `; more with offset=${next}` : ''}`];
  for (const e of page) {
    const where = at(e.source);
    lines.push(`${qualifiedName(e)}${entityTag(e)} · ${e.columns.length} cols · ${relationCount(model, e.id)} rels · ${sourcesOf(e.sources).join('+') || '-'}${where ? ` · ${where}` : ''}`);
  }
  if (!all.length && model.entities.length) lines.push('No match. Try search_schema for fuzzy matching.');
  return text(lines.join('\n'), { total: all.length, offset, ...(next !== undefined ? { nextOffset: next } : {}), tables: page.map((e) => tableRow(model, e)) });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// describe_table
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_ENUM_VALUES = 30;

function columnText(model: SchemaModel, d: ColumnDetails): string {
  const c = d.column;
  const parts = [c.name, columnType(c) || '?'];
  if (c.primaryKey) parts.push('PK');
  else if (!c.nullable) parts.push('NOT NULL');
  if (c.unique && !c.primaryKey) parts.push('UNIQUE');
  if (c.generated) parts.push('AUTO');
  if (c.default !== undefined && c.default !== '') parts.push(`DEFAULT ${clip(c.default, 80)}`);
  if (c.references) parts.push(`-> ${entityName(model, c.references.entity)}.${c.references.column ?? '?'}${c.references.inferred ? ' (inferred)' : ''}`);
  const en = d.enumDef;
  if (en) {
    const shown = en.values.slice(0, MAX_ENUM_VALUES).join('|');
    parts.push(`enum ${en.name}(${shown}${en.values.length > MAX_ENUM_VALUES ? `|…+${en.values.length - MAX_ENUM_VALUES}` : ''})`);
  }
  if (c.provenance && isUncertain(c.provenance)) parts.push(`[${provenanceSummary(c.provenance)}]`);
  const remarks = [c.comment && clip(c.comment), d.note && `note: ${clip(d.note)}`].filter(Boolean);
  return `  ${parts.join(' ')}${remarks.length ? ` -- ${remarks.join('; ')}` : ''}`;
}

function columnOut(model: SchemaModel, d: ColumnDetails): Record<string, unknown> {
  const c = d.column;
  const en = d.enumDef;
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
    ...(d.note ? { note: d.note } : {}),
    ...(en ? { enum: { name: en.name, values: en.values } } : {}),
    ...(c.references
      ? { references: { table: entityName(model, c.references.entity), ...(c.references.column ? { column: c.references.column } : {}), ...(c.references.inferred ? { inferred: true } : {}) } }
      : {}),
    ...(c.provenance ? { provenance: provenanceOut(c.provenance) } : {}),
    ...(c.source ? { line: c.source.line + 1 } : {}),
  };
}

/** Compact text description of one entity (also served as the `dbnext://tables/{name}` resource). */
export function describeEntityText(model: SchemaModel, e: Entity, notes?: Notes): string {
  const d = tableDetails(model, e, notes);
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
  if (d.note) lines.push(`Note: ${clip(d.note, 600)}`);
  lines.push(`Columns (${e.columns.length}):`);
  for (const c of d.columns) lines.push(columnText(model, c));
  if (e.indexes.length) lines.push(`Indexes: ${e.indexes.map((i) => `${i.unique ? 'UNIQUE ' : ''}${i.name ?? ''}(${i.columns.join(',')})`).join('; ')}`);
  const out = d.outgoing.filter((r) => r.cardinality !== 'many-to-many');
  const many = d.outgoing.filter((r) => r.cardinality === 'many-to-many');
  if (out.length) {
    lines.push('References:');
    for (const r of out) lines.push(`  ${cols(r.fromColumns)} -> ${entityName(model, r.to)}.${cols(r.toColumns)}  ${relationFlags(r)}`);
  }
  if (d.incoming.length) {
    lines.push('Referenced by:');
    for (const r of d.incoming) lines.push(`  ${entityName(model, r.from)}.${cols(r.fromColumns)} -> ${cols(r.toColumns)}  ${relationFlags(r)}`);
  }
  if (many.length) {
    lines.push('Many-to-many:');
    for (const r of many) {
      const via = throughName(model, r);
      lines.push(`  <-> ${entityName(model, r.from === e.id ? r.to : r.from)}${via ? ` via ${via}` : ''}  ${relationFlags(r)}`);
    }
  }
  if (e.files.length > 1) lines.push(`Files: ${e.files.join(', ')}`);
  return lines.join('\n');
}

function describeTable(ctx: McpToolContext, args: Args): McpToolResult {
  const model = ctx.model;
  const e = requireEntity(model, reqString(args, 'table'));
  const d = tableDetails(model, e, ctx.notes);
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
    ...(d.note ? { note: d.note } : {}),
    ...(e.external ? { external: true } : {}),
    ...(e.joinTable ? { joinTable: true } : {}),
    ...loc(e.source),
    files: e.files,
    ...(e.provenance ? { provenance: provenanceOut(e.provenance) } : {}),
    columns: d.columns.map((c) => columnOut(model, c)),
    indexes: e.indexes.map((i) => ({ ...(i.name ? { name: i.name } : {}), columns: i.columns, unique: i.unique })),
    relationsOut: d.outgoing.map((r) => relationOut(model, r)),
    relationsIn: d.incoming.map((r) => relationOut(model, r)),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// search_schema
// ─────────────────────────────────────────────────────────────────────────────────────────────

const SEARCH_KIND_ARGS: readonly SearchKind[] = ['table', 'column', 'enum'];

function searchTool(ctx: McpToolContext, args: Args): McpToolResult {
  const model = ctx.model;
  const query = reqString(args, 'query');
  const limit = optInt(args, 'limit', 15, 1, 100);
  const kinds = new Set<SearchKind>();
  for (const k of optStringList(args, 'kinds') ?? SEARCH_KIND_ARGS) {
    const v = k.toLowerCase().replace(/s$/, '');
    if (!(SEARCH_KIND_ARGS as readonly string[]).includes(v)) throw new ToolError(`"kinds" entries must be table, column or enum.`);
    kinds.add(v as SearchKind);
  }
  const all = searchSchema(model, query, { kinds, notes: ctx.notes });
  const shown = all.slice(0, limit).map((m) => {
    let detail: string | undefined;
    if (m.column) detail = columnBrief(model, m.column);
    else if (m.kind === 'enum' && m.enumDef) detail = m.enumDef.values.slice(0, 12).join('|') + (m.enumDef.values.length > 12 ? '|…' : '');
    else if (m.entity) detail = `${m.entity.columns.length} cols${m.entity.modelNames.length ? `, model ${m.entity.modelNames.join(', ')}` : ''}${m.entity.external ? ', external' : ''}`;
    return { ...m, detail };
  });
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
// get_relations and find_join_path
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_PATHS = 5;

/** A join step as a relation (foreign key holder first), for get_relations' `steps`. */
function stepRelationOut(model: SchemaModel, s: JoinStep): Record<string, unknown> {
  const r = relationById(model, s.relationId);
  const [holder, holderCols, target, targetCols] = s.direction === 'forward' ? [s.from, s.fromColumns, s.to, s.toColumns] : [s.to, s.toColumns, s.from, s.fromColumns];
  const via = s.hiddenJoinTable ? s.hiddenJoinTable.name : r && throughName(model, r);
  return {
    from: entityName(model, holder),
    fromColumns: holderCols,
    to: entityName(model, target),
    toColumns: targetCols,
    cardinality: s.cardinality,
    kind: s.kind,
    optional: s.optional,
    ...(r?.onDelete ? { onDelete: r.onDelete } : {}),
    ...(r?.onUpdate ? { onUpdate: r.onUpdate } : {}),
    ...(via ? { through: via } : {}),
    ...(r?.name ? { name: r.name } : {}),
    ...(r?.provenance ? { confidence: r.provenance.confidence } : {}),
    ...loc(r?.source),
  };
}

function getRelations(model: SchemaModel, args: Args): McpToolResult {
  const start = requireEntity(model, reqString(args, 'table'));
  const toArg = optString(args, 'to');
  const inferred = optBool(args, 'include_inferred', true);
  const startName = qualifiedName(start);
  const note = inferred ? '' : ' (inferred relations excluded)';

  if (toArg) {
    const goal = requireEntity(model, toArg);
    if (goal.id === start.id) throw new ToolError('"table" and "to" are the same table.');
    const maxJoins = optInt(args, 'depth', DEFAULT_MAX_JOINS, 1, 10);
    const plan = planJoins(model, [start.id, goal.id], { alternatives: MAX_PATHS, inferred, maxJoins });
    const dialect = dialectOf(model, plan.tables);
    return text(joinPlanText(model, plan, { dialect, maxJoins, noInferred: !inferred }), {
      mode: 'path',
      table: startName,
      to: qualifiedName(goal),
      hops: plan.joins[0]?.steps.length ?? 0,
      paths: plan.joins.map((j) => ({
        tables: j.tables.map((id) => entityName(model, id)),
        steps: j.steps.map((s) => stepRelationOut(model, s)),
        join: joinClause(j, model, dialect).join(' '),
      })),
    });
  }

  const depth = optInt(args, 'depth', 1, 1, 4);
  const limit = optInt(args, 'limit', 80, 1, 400);
  const around = relationsAround(model, start.id, { depth, inferred });
  const rels = [...around.relations].sort((a, b) => a.distance - b.distance || naturalCompare(relationText(model, a.relation), relationText(model, b.relation)));
  const shown = rels.slice(0, limit);
  const tables = [...around.tables]
    .sort((a, b) => a.distance - b.distance || naturalCompare(entityName(model, a.id), entityName(model, b.id)))
    .map((t) => ({ name: entityName(model, t.id), distance: t.distance }));
  const inferredCount = shown.filter((x) => x.relation.kind === 'inferred').length;
  const lines = [
    rels.length
      ? `${startName}: ${plural(tables.length - 1, 'table')} within ${plural(depth, 'hop')}, ${plural(rels.length, 'relation')}${inferredCount ? ` (${inferredCount} inferred)` : ''}${note}${shown.length < rels.length ? `; first ${shown.length} shown` : ''}`
      : `${startName} has no relations${note}.`,
  ];
  for (const x of shown) lines.push(`${depth > 1 ? `[${x.distance}] ` : ''}${relationText(model, x.relation)}`);
  return text(lines.join('\n'), {
    mode: 'neighbourhood',
    table: startName,
    depth,
    tables,
    relations: shown.map((x) => relationOut(model, x.relation)),
    truncated: shown.length < rels.length,
  });
}

const MAX_JOIN_TABLES = 10;

function joinOut(model: SchemaModel, j: Join, dialect: SqlDialect): Record<string, unknown> {
  const kinds = joinKinds(j.steps);
  return {
    tables: j.tables.map((id) => entityName(model, id)),
    joins: j.steps.length,
    ...(j.weight !== undefined ? { weight: j.weight } : {}),
    inferred: j.steps.filter((s) => s.kind === 'inferred').length,
    guessed: j.steps.some((s) => s.guessed),
    steps: j.steps.map((s, i) => ({
      from: entityName(model, s.from),
      to: entityName(model, s.to),
      join: kinds[i],
      on: describeStep(s, (id) => entityName(model, id)),
      fromColumns: s.fromColumns,
      toColumns: s.toColumns,
      kind: s.kind,
      cardinality: s.cardinality,
      optional: s.optional,
      ...(s.hiddenJoinTable?.name ? { joinTable: s.hiddenJoinTable.name } : {}),
      ...(s.guessed ? { guessed: true } : {}),
    })),
    join: joinClause(j, model, dialect).join(' '),
  };
}

function findJoinPathTool(model: SchemaModel, args: Args): McpToolResult {
  const names = optStringList(args, 'tables') ?? [];
  if (names.length < 2) throw new ToolError('"tables" needs at least two tables, e.g. ["users", "products"].');
  if (names.length > MAX_JOIN_TABLES) throw new ToolError(`"tables" takes at most ${MAX_JOIN_TABLES} tables.`);
  const ids = [...new Set(names.map((n) => requireEntity(model, n).id))];
  if (ids.length < 2) throw new ToolError('"tables" names the same table twice: pass at least two different tables.');
  const dialectArg = optString(args, 'dialect');
  const dialect = dialectArg ? parseDialect(dialectArg) : dialectOf(model, ids);
  if (!dialect) throw new ToolError(`"dialect" must be one of ${SQL_DIALECTS.map((d) => d.id).join(', ')}.`);
  const inferred = optBool(args, 'include_inferred', true);
  const plan = planJoins(model, ids, { alternatives: optInt(args, 'alternatives', 3, 1, MAX_PATHS), inferred });
  return text(joinPlanText(model, plan, { dialect, select: true, noInferred: !inferred }), {
    tables: ids.map((id) => entityName(model, id)),
    dialect,
    connected: plan.joins.length > 0,
    paths: plan.joins.map((j) => joinOut(model, j, dialect)),
    ...(plan.joins.length ? { sql: toSelectSql(plan.joins[0], model, { dialect }) } : {}),
    unreachable: plan.unreachable.map((id) => entityName(model, id)),
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// delete_impact
// ─────────────────────────────────────────────────────────────────────────────────────────────

function impactEdgeOut(model: SchemaModel, e: ImpactEdge): Record<string, unknown> {
  return {
    from: entityName(model, e.from),
    fromColumns: e.fromColumns,
    to: entityName(model, e.to),
    toColumns: e.toColumns,
    onDelete: DELETE_ACTION_LABELS[e.action],
    ...(e.declared ? { declared: e.declared } : {}),
    kind: e.kind,
    ...(e.manyToMany ? { manyToMany: true } : {}),
    ...loc(relationById(model, e.relationId)?.source),
  };
}

function deleteImpactTool(model: SchemaModel, args: Args): McpToolResult {
  const e = requireEntity(model, reqString(args, 'table'));
  const max = optInt(args, 'max_tables', 100, 1, 500);
  const impact = impactOf(model, e.id);
  let left = max;
  const layers: Record<string, unknown>[] = [];
  impact.layers.forEach((layer, i) => {
    const shown = layer.slice(0, Math.max(0, left));
    left -= shown.length;
    if (shown.length) {
      layers.push({ distance: i + 1, tables: shown.map((n) => ({ name: entityName(model, n.id), effect: n.effect, via: n.via.map((v) => impactEdgeOut(model, v)) })) });
    }
  });
  return text(impactText(model, impact, max), {
    table: qualifiedName(e),
    summary: impact.summary,
    counts: impact.counts,
    total: impact.nodes.length,
    layers,
    selfReferences: impact.selfReferences.map((s) => impactEdgeOut(model, s)),
    notes: impact.notes,
    truncated: impact.nodes.length > max,
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// lint_schema
// ─────────────────────────────────────────────────────────────────────────────────────────────

function lintTool(ctx: McpToolContext, args: Args): McpToolResult {
  const model = ctx.model;
  const tableArg = optString(args, 'table');
  const e = tableArg ? requireEntity(model, tableArg) : undefined;
  const minSeverity = optEnum(args, 'min_severity', SEVERITIES, 'info');
  const only = optStringList(args, 'rules');
  const limit = optInt(args, 'limit', 50, 1, 500);
  const rules: Partial<Record<RuleId, RuleLevel>> = { ...ctx.lintRules };
  for (const id of only ?? []) {
    if (!isRuleId(id)) throw new ToolError(`Unknown rule "${id}". Rules: ${RULES.map((r) => r.id).join(', ')}.`);
    // Asking for a rule turns it on, even when it is off by default or in the settings.
    if ((rules[id] ?? RULES.find((r) => r.id === id)?.severity) === 'off') rules[id] = 'info';
  }
  const findings = lintFindings(model, { entityId: e?.id, minSeverity, rules }).filter((f) => !only || only.includes(f.rule));
  const shown = findings.slice(0, limit);
  return text(lintText(findings, { limit, scope: e && qualifiedName(e) }), {
    ...(e ? { table: qualifiedName(e) } : {}),
    total: findings.length,
    counts: lintCounts(findings),
    findings: shown.map((f) => ({
      rule: f.rule,
      severity: f.severity,
      message: f.message,
      ...(f.entityId ? { table: entityName(model, f.entityId) } : {}),
      ...(f.column ? { column: f.column } : {}),
      ...(f.hint ? { hint: f.hint } : {}),
      ...loc(f.ref),
    })),
    truncated: findings.length > shown.length,
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// get_diagram
// ─────────────────────────────────────────────────────────────────────────────────────────────

const MAX_WHOLE_DIAGRAM = 60;
const MAX_DIAGRAM_TABLES = 150;

function getDiagram(model: SchemaModel, args: Args): McpToolResult {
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
      for (const t of relationsAround(model, root, { depth, inferred }).tables) if (t.distance < (dist.get(t.id) ?? Infinity)) dist.set(t.id, t.distance);
    }
    const ordered = [...dist].sort((a, b) => a[1] - b[1] || naturalCompare(entityName(model, a[0]), entityName(model, b[0]))).map(([id]) => id);
    truncated = ordered.length > MAX_DIAGRAM_TABLES;
    ids = ordered.slice(0, MAX_DIAGRAM_TABLES);
    scope = `${plural(ids.length, 'table')}: ${roots.map((id) => entityName(model, id)).join(', ')}${depth ? ` + neighbours to depth ${depth}` : ''}${truncated ? ` (capped at ${MAX_DIAGRAM_TABLES})` : ''}`;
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
// generate_code, generate_ddl, generate_seed
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Entity ids of the `tables` argument, or `undefined` for the whole schema. */
function tableIds(model: SchemaModel, args: Args): string[] | undefined {
  const names = optStringList(args, 'tables');
  return names?.length ? [...new Set(names.map((n) => requireEntity(model, n).id))] : undefined;
}

function dialectArg(model: SchemaModel, args: Args, ids: readonly string[] | undefined): SqlDialect {
  const value = optString(args, 'dialect');
  const dialect = value ? parseDialect(value) : dialectOf(model, ids);
  if (!dialect) throw new ToolError(`"dialect" must be one of ${SQL_DIALECTS.map((d) => d.id).join(', ')}.`);
  return dialect;
}

function requireTables(model: SchemaModel): void {
  if (!model.entities.length) throw new ToolError('No database schema was found in this project, so there is nothing to generate from.');
}

function generateCodeTool(model: SchemaModel, args: Args): McpToolResult {
  requireTables(model);
  const value = reqString(args, 'target');
  const target = codegenTargetOf(value);
  if (!target) throw new ToolError(`Unknown "target" "${value}". Targets: ${CODEGEN_TARGET_IDS.join(', ')}.`);
  return text(generatedText(generateCodeFor(model, target, tableIds(model, args))));
}

function generateDdlTool(model: SchemaModel, args: Args): McpToolResult {
  requireTables(model);
  const ids = tableIds(model, args);
  return text(generatedText(generateDdlFor(model, dialectArg(model, args, ids), { ids, ifNotExists: optBool(args, 'if_not_exists', false) })));
}

function generateSeedTool(model: SchemaModel, args: Args): McpToolResult {
  requireTables(model);
  const ids = tableIds(model, args);
  const rows = optInt(args, 'rows', DEFAULT_AI_SEED_ROWS, 1, MAX_AI_SEED_ROWS);
  const format = optEnum(args, 'format', ['sql', 'json'] as const, 'sql');
  const seed = optInt(args, 'seed', 1, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  return text(generatedText(generateSeedFor(model, { ids, rows, format, seed, dialect: dialectArg(model, args, ids) })));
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
        return searchTool(ctx, args);
      case 'get_relations':
        return getRelations(ctx.model, args);
      case 'find_join_path':
        return findJoinPathTool(ctx.model, args);
      case 'delete_impact':
        return deleteImpactTool(ctx.model, args);
      case 'lint_schema':
        return lintTool(ctx, args);
      case 'get_diagram':
        return getDiagram(ctx.model, args);
      case 'generate_code':
        return generateCodeTool(ctx.model, args);
      case 'generate_ddl':
        return generateDdlTool(ctx.model, args);
      case 'generate_seed':
        return generateSeedTool(ctx.model, args);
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
  return `${TABLE_PREFIX}${encodeURIComponent(lookupEntity(model, name).entity === e ? name : e.id)}`;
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
  const found = lookupEntity(model, name);
  return found.entity ? { uri, mimeType: 'text/plain', text: describeEntityText(model, found.entity, ctx.notes) } : undefined;
}
