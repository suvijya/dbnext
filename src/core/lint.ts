/**
 * Schema Doctor: a linter for the resolved schema model. It looks for design problems (missing
 * primary keys, foreign keys whose type differs from the referenced key, unindexed foreign keys,
 * money stored as floats…) and reports them as findings with a source location.
 *
 * Precision matters more than recall: the model is reconstructed from source code, so a rule only
 * fires when the facts it relies on are actually known. Concretely:
 *  - relations guessed from naming conventions, or with low confidence, are ignored (except by the
 *    rules that are about exactly that), and so are columns that exist only because an association
 *    implies them (`provenance.derivation === 'implied'`) and `external` placeholder tables;
 *  - index rules only run on tables whose indexes are really described by their sources (DDL,
 *    migrations, schema.prisma, schema.rb…), not on ORM-only models where indexes are implicit;
 *  - engine behaviour is taken into account (InnoDB indexes foreign keys by itself, Django adds an
 *    index to every ForeignKey…).
 *
 * Pure TypeScript without Node / VS Code / DOM APIs: runs in the extension host (desktop and web),
 * the webview and the CLI.
 */

import { qualifiedName } from './format';
import type { Column, Entity, EnumDef, IndexDef, Relation, SchemaModel, SourceKind, SourceRef } from './model';
import { words } from './naming';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type LintSeverity = 'error' | 'warning' | 'info';
/** Severity of a rule as configured; `off` disables it. */
export type RuleLevel = LintSeverity | 'off';

export const RULE_LEVELS: readonly RuleLevel[] = ['off', 'info', 'warning', 'error'];

/**
 * The rule catalogue: drives the settings schema, the docs and SARIF `tool.driver.rules`.
 * `severity` is the default level. Keep the ids stable: they are user settings and SARIF rule ids.
 */
const CATALOGUE = [
  {
    id: 'no-primary-key',
    severity: 'warning',
    title: 'Table without a primary key',
    description: 'A table has no primary key and no unique NOT NULL key, so rows cannot be addressed reliably (updates, deletes, replication, ORMs).',
  },
  {
    id: 'fk-type-mismatch',
    severity: 'warning',
    title: 'Foreign key type differs from the referenced column',
    description: 'A foreign key column is narrower than, or of another type than, the column it references (integer referencing bigint, text referencing uuid): it overflows as ids grow or forces a cast on every join.',
  },
  {
    id: 'fk-not-indexed',
    severity: 'info',
    title: 'Foreign key without an index',
    description: 'No index starts with the foreign key columns, so joins and ON DELETE checks on the parent scan the whole table. Only checked where indexes are declared in the sources and the engine does not add them itself.',
  },
  {
    id: 'fk-to-non-unique',
    severity: 'warning',
    title: 'Foreign key references non-unique columns',
    description: 'A declared foreign key references columns that are neither the primary key nor covered by a unique constraint of the target table.',
  },
  {
    id: 'set-null-on-required',
    severity: 'error',
    title: 'ON DELETE / ON UPDATE SET NULL on a NOT NULL column',
    description: 'The referential action sets a NOT NULL foreign key column to NULL, so deleting or updating the parent row fails.',
  },
  {
    id: 'not-null-fk-cycle',
    severity: 'warning',
    title: 'Cycle of NOT NULL foreign keys',
    description: 'Tables reference each other through NOT NULL foreign keys, so no row can be inserted first unless the constraints are deferrable.',
  },
  {
    id: 'join-table-without-unique',
    severity: 'warning',
    title: 'Join table allows duplicate pairs',
    description: 'A many-to-many join table has no primary key or unique constraint over its foreign key columns, so the same pair can be linked twice.',
  },
  {
    id: 'duplicate-index',
    severity: 'warning',
    title: 'Duplicate index',
    description: 'An index has exactly the same columns as the primary key, a unique constraint or another index (or a Prisma @id is also @unique), and only costs writes and storage. Partial and non-B-tree indexes are not compared.',
  },
  {
    id: 'redundant-index',
    severity: 'info',
    title: 'Redundant prefix index',
    description: 'A non-unique index is a leading prefix of another index, which can serve the same lookups. Partial and non-B-tree indexes are not compared.',
  },
  {
    id: 'external-reference',
    severity: 'info',
    title: 'Reference to an undefined table',
    description: 'A relation points at a table that is not defined in the scanned sources (a framework table, another service, or a typo).',
  },
  {
    id: 'missing-foreign-key',
    severity: 'info',
    title: 'Reference without a foreign key constraint',
    description: 'A column looks like a reference to another table (user_id → users.id) in a table that declares other foreign keys, but no constraint enforces this one.',
  },
  {
    id: 'reserved-word',
    severity: 'info',
    title: 'Reserved SQL word used as a name',
    description: 'A table or column is named after a reserved SQL keyword of its database (user, order, group…), so every hand-written query must quote it.',
  },
  {
    id: 'mixed-naming',
    severity: 'info',
    title: 'Mixed naming styles in a table',
    description: 'The columns of a table mix snake_case, camelCase and PascalCase names.',
  },
  {
    id: 'money-float',
    severity: 'warning',
    title: 'Money stored as a floating-point number',
    description: 'A money-like column (price, amount, cost, total, balance…) uses float / double / real, which cannot represent cents exactly. Use decimal / numeric or integer cents.',
  },
  {
    id: 'enum-default-invalid',
    severity: 'error',
    title: 'Enum default is not an enum value',
    description: "An enum column's default value is not one of the values of its enum, so inserts relying on the default fail.",
  },
  {
    id: 'negative-boolean',
    severity: 'info',
    title: 'Negatively named boolean',
    description: 'A boolean column has a negative name (not_*, is_not_*, dont_*, never_*), which leads to double negations in code and queries.',
  },
  {
    id: 'polymorphic-association',
    severity: 'info',
    title: 'Polymorphic association',
    description: 'A *_type + *_id column pair stores references to several tables; no foreign key can enforce them.',
  },
  {
    id: 'inconsistent-timestamps',
    severity: 'info',
    title: 'Inconsistent timestamp column names',
    description: 'Tables of the same technology name their creation / update timestamps differently (created_at, createdAt, inserted_at…).',
  },
  {
    id: 'wide-table',
    severity: 'info',
    title: 'Very wide table',
    description: 'A table has more than 60 columns, which often means it mixes several concerns.',
  },
  {
    id: 'isolated-table',
    severity: 'off',
    title: 'Table without relations',
    description: 'A table neither references nor is referenced by any other table.',
  },
] as const satisfies readonly { id: string; severity: RuleLevel; title: string; description: string }[];

export type RuleId = (typeof CATALOGUE)[number]['id'];

export interface LintRule {
  id: RuleId;
  /** Default level. */
  severity: RuleLevel;
  title: string;
  /** One-line description. */
  description: string;
}

export const RULES: readonly LintRule[] = CATALOGUE;

const RULE_BY_ID: ReadonlyMap<string, LintRule> = new Map(RULES.map((r) => [r.id, r]));

export interface LintFinding {
  rule: RuleId;
  severity: LintSeverity;
  message: string;
  entityId?: string;
  column?: string;
  relationId?: string;
  /** Where to fix it (0-based line). */
  ref?: SourceRef;
  /** How to fix it. */
  hint?: string;
}

export interface LintOptions {
  /** Per-rule level overrides; rules not listed keep their default level. */
  rules?: Partial<Record<RuleId, RuleLevel>>;
}

export function isRuleId(value: unknown): value is RuleId {
  return typeof value === 'string' && RULE_BY_ID.has(value);
}

/** `warn` / `note` / `none`… → a RuleLevel; undefined for anything else. */
export function parseRuleLevel(value: unknown): RuleLevel | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (v === 'off' || v === 'none' || v === 'false') return 'off';
  if (v === 'info' || v === 'information' || v === 'note' || v === 'hint') return 'info';
  if (v === 'warning' || v === 'warn') return 'warning';
  if (v === 'error') return 'error';
  return undefined;
}

/** Accepts `{ [ruleId]: level }` from settings or files; unknown rules and levels are dropped. */
export function sanitizeRuleLevels(value: unknown): Partial<Record<RuleId, RuleLevel>> {
  const out: Partial<Record<RuleId, RuleLevel>> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, level] of Object.entries(value as Record<string, unknown>)) {
    const parsed = parseRuleLevel(level);
    if (isRuleId(id) && parsed) out[id] = parsed;
  }
  return out;
}

const SEVERITY_RANK: Readonly<Record<LintSeverity, number>> = { error: 3, warning: 2, info: 1 };

export function severityRank(s: LintSeverity): number {
  return SEVERITY_RANK[s] ?? 0;
}

/** Runs every enabled rule over the model. Findings are sorted by file, line and rule. */
export function lintSchema(model: SchemaModel, options: LintOptions = {}): LintFinding[] {
  const view = new ModelView(model);
  const out: LintFinding[] = [];
  for (const rule of RULES) {
    const level = options.rules?.[rule.id] ?? rule.severity;
    if (level === 'off') continue;
    for (const f of CHECKS[rule.id](view)) out.push(clean({ ...f, rule: rule.id, severity: level }));
  }
  return out.sort(compareFindings);
}

function compareFindings(a: LintFinding, b: LintFinding): number {
  const fa = a.ref?.file;
  const fb = b.ref?.file;
  if (fa !== fb) return fa === undefined ? 1 : fb === undefined ? -1 : fa < fb ? -1 : 1;
  return (a.ref?.line ?? 0) - (b.ref?.line ?? 0) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0);
}

/** Drops undefined optional fields so findings serialise compactly (they travel to the webview). */
function clean(f: LintFinding): LintFinding {
  const out: LintFinding = { rule: f.rule, severity: f.severity, message: f.message };
  if (f.entityId !== undefined) out.entityId = f.entityId;
  if (f.column !== undefined) out.column = f.column;
  if (f.relationId !== undefined) out.relationId = f.relationId;
  if (f.ref) out.ref = { file: f.ref.file, line: f.ref.line };
  if (f.hint !== undefined) out.hint = f.hint;
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Model view and shared helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Draft = Omit<LintFinding, 'rule' | 'severity'>;
type Check = (v: ModelView) => Draft[];

const lower = (s: string): string => s.toLowerCase();

class ModelView {
  readonly byId: Map<string, Entity>;
  readonly enums: Map<string, EnumDef>;
  /** Non many-to-many relations by the entity holding the foreign key. */
  readonly outgoing = new Map<string, Relation[]>();
  /** Entities taking part in at least one relation (either side or as a join table). */
  readonly connected = new Set<string>();

  constructor(readonly model: SchemaModel) {
    this.byId = new Map(model.entities.map((e) => [e.id, e]));
    this.enums = new Map(model.enums.map((e) => [e.id, e]));
    for (const r of model.relations) {
      this.connected.add(r.from);
      this.connected.add(r.to);
      if (r.through) this.connected.add(r.through);
      if (r.cardinality === 'many-to-many') continue;
      const list = this.outgoing.get(r.from);
      if (list) list.push(r);
      else this.outgoing.set(r.from, [r]);
    }
  }

  /** Defined, reasonably certain tables (no views, collections or external placeholders). */
  tables(): Entity[] {
    return this.model.entities.filter((e) => e.kind === 'table' && trustedEntity(e));
  }

  /** Tables whose complete definition was seen (not only ALTER TABLE / add_column contributions). */
  completeTables(): Entity[] {
    return this.tables().filter((e) => !e.partial);
  }

  /** Defined, reasonably certain tables and document collections. */
  stores(): Entity[] {
    return this.model.entities.filter((e) => e.kind !== 'view' && trustedEntity(e));
  }

  name(id: string): string {
    const e = this.byId.get(id);
    return e ? qualifiedName(e) : id;
  }
}

function trustedEntity(e: Entity): boolean {
  return !e.external && e.provenance?.confidence !== 'low';
}

/** A relation that was declared (constraint or ORM association), not guessed. */
function trustedRelation(r: Relation): boolean {
  return r.kind !== 'inferred' && r.provenance?.derivation !== 'inferred' && r.provenance?.confidence !== 'low';
}

function implied(c: Column): boolean {
  return c.provenance?.derivation === 'implied';
}

function columnOf(e: Entity, name: string): Column | undefined {
  const n = lower(name);
  return e.columns.find((c) => lower(c.name) === n);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a.map(lower));
  return b.every((x) => s.has(lower(x)));
}

function subsetOf(a: readonly string[], b: readonly string[]): boolean {
  const s = new Set(b.map(lower));
  return a.every((x) => s.has(lower(x)));
}

function pkNames(e: Entity): string[] {
  return e.columns.filter((c) => c.primaryKey).map((c) => c.name);
}

/** Referenced columns of a relation (the target's primary key when the relation does not name them). */
function targetColumns(r: Relation, to: Entity): string[] {
  return r.toColumns.length ? r.toColumns : pkNames(to);
}

const DDL_FILE = /\.(sql|prisma|dbml|zmodel)$|(^|\/)(schema|structure)\.rb$|(^|\/)(db|database|migrations?|migrate|priv|prisma|sql|ddl|schema|liquibase|changelog)\//i;

/** Best place to point at for a table-level finding: the DDL / schema definition if there is one. */
function entityRef(e: Entity): SourceRef | undefined {
  const refs = e.provenance?.refs ?? [];
  return refs.find((r) => DDL_FILE.test(r.file)) ?? e.source ?? refs[0];
}

function columnRef(e: Entity, c: Column | undefined): SourceRef | undefined {
  return c?.source ?? entityRef(e);
}

function col(e: Entity, c: string): string {
  return `${qualifiedName(e)}.${c}`;
}

function list(names: readonly string[], max = 4): string {
  const shown = names.slice(0, max).join(', ');
  return names.length > max ? `${shown}, … (+${names.length - max})` : shown;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Technologies whose parsers know the primary key (explicit in the source or added by convention). */
const PK_KINDS = new Set<SourceKind>([
  'sql', 'dbml', 'diesel', 'liquibase', 'prisma', 'zenstack', 'rails', 'laravel', 'knex', 'drizzle', 'django', 'sqlalchemy',
  'sqlmodel', 'peewee', 'tortoise', 'ecto', 'ent', 'exposed', 'jpa', 'hibernate', 'doctrine', 'doctrinemap', 'typeorm',
  'mikroorm', 'sequelize', 'seaorm',
]);

/** Technologies whose sources list every index of a table (so a missing index is a fact). */
const INDEX_KINDS = new Set<SourceKind>(['sql', 'liquibase', 'prisma', 'zenstack', 'rails', 'ecto', 'drizzle']);

/** Technologies whose parsers capture primary keys and unique constraints (single and composite). */
const UNIQUE_KINDS = new Set<SourceKind>(['sql', 'liquibase', 'prisma', 'zenstack', 'rails', 'ecto', 'drizzle', 'django', 'laravel', 'knex', 'dbml']);

/** Are the indexes of this table fully known, and does the engine leave foreign keys unindexed? */
function indexesKnown(e: Entity): boolean {
  if (e.engine === 'mysql' || e.engine === 'mariadb') return false; // InnoDB indexes foreign keys itself
  if (e.sources.includes('django')) return false; // ForeignKey adds db_index=True
  if (e.sources.some((k) => k !== 'rails' && INDEX_KINDS.has(k))) return true;
  // Rails migrations add an index for every `t.references` without saying so; schema.rb lists them all.
  return e.sources.includes('rails') && e.files.some((f) => /(^|\/)schema\.rb$/.test(f));
}

function uniquesKnown(e: Entity): boolean {
  return e.sources.some((k) => UNIQUE_KINDS.has(k));
}

/** Column sets (lower-case) that are guaranteed unique: primary key, unique indexes, unique columns. */
function uniqueSets(e: Entity): string[][] {
  const sets: string[][] = [];
  const pk = pkNames(e);
  if (pk.length) sets.push(pk);
  for (const ix of e.indexes) if (ix.unique && ix.columns.length) sets.push(ix.columns);
  for (const c of e.columns) if (c.unique && !c.primaryKey) sets.push([c.name]);
  return sets;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Type families (loose comparison of column types across technologies)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export type TypeFamily =
  | 'tinyint'
  | 'smallint'
  | 'mediumint'
  | 'int'
  | 'bigint'
  | 'uuid'
  | 'string'
  | 'objectid'
  | 'decimal'
  | 'float'
  | 'boolean'
  | 'date'
  | 'datetime'
  | 'json';

const FAMILY_WORDS: Readonly<Record<TypeFamily, string>> = {
  tinyint: 'tinyint int1 i8 u8 byte sbyte tinyinteger unsignedtinyinteger tinyincrements',
  smallint:
    'smallint int2 smallserial serial2 short int16 i16 u16 uint16 smallinteger unsignedsmallinteger smallintegerfield positivesmallintegerfield smallautofield smallincrements smallintfield',
  mediumint: 'mediumint middleint int3 mediuminteger unsignedmediuminteger mediumincrements',
  int: 'int integer int4 int32 i32 u32 uint32 serial serial4 integerfield positiveintegerfield autofield intfield increments unsignedinteger',
  bigint:
    'bigint int8 int64 i64 u64 uint64 bigserial serial8 long biginteger unsignedbiginteger bigintegerfield positivebigintegerfield bigautofield bigintfield bigincrements foreignid',
  uuid: 'uuid guid uniqueidentifier uuidfield binary_id uuid4 foreignuuid',
  string:
    'varchar character_varying nvarchar nchar char character bpchar text tinytext mediumtext longtext ntext string str citext clob nclob varchar2 nvarchar2 charfield textfield slugfield emailfield urlfield',
  objectid: 'objectid',
  decimal: 'decimal numeric dec decimalfield money smallmoney bigdecimal decimal128',
  float: 'float float4 float8 double double_precision real floatfield f32 f64 float32 float64 binary_float binary_double smallfloat',
  boolean: 'bool boolean booleanfield nullbooleanfield bit',
  date: 'date datefield localdate',
  datetime:
    'datetime datetime2 datetimeoffset smalldatetime timestamp timestamptz timestamp_with_time_zone timestamp_without_time_zone datetimefield naive_datetime naive_datetime_usec utc_datetime utc_datetime_usec instant localdatetime offsetdatetime zoneddatetime datetimetz',
  json: 'json jsonb jsonfield map',
};

const FAMILY_OF: ReadonlyMap<string, TypeFamily> = new Map(
  (Object.entries(FAMILY_WORDS) as [TypeFamily, string][]).flatMap(([family, ws]) => ws.split(' ').map((w) => [w, family] as const)),
);

/** Go ORMs: `int` / `uint` are 64-bit on the usual platforms, unlike SQL `int`. */
const GO_KINDS = new Set<SourceKind>(['gorm', 'bun', 'ent']);

/**
 * Loose family of a column type as written in any technology (`int4`, `Integer`, `IntegerField`,
 * `serial` → `int`; `Long`, `bigserial`, `BigAutoField` → `bigint`…). Undefined when unknown or
 * ambiguous (`number`, enums, custom types), so callers never compare guesses.
 */
export function typeFamily(type: string, kinds: readonly SourceKind[] = []): TypeFamily | undefined {
  let t = type.trim().toLowerCase();
  if (!t) return undefined;
  if (/^tinyint\s*\(\s*1\s*\)/.test(t)) return 'boolean'; // MySQL boolean
  t = t.replace(/\(.*$/s, '').replace(/\[\]$/, '').replace(/[?!]+$/, '');
  const dot = t.lastIndexOf('.');
  if (dot >= 0) t = t.slice(dot + 1); // models.BigAutoField, DataTypes.INTEGER, Schema.Types.ObjectId, db.Uuid
  t = t.replace(/\b(unsigned|signed|zerofill)\b/g, ' ').trim().replace(/\s+/g, '_');
  if ((t === 'int' || t === 'uint') && kinds.some((k) => GO_KINDS.has(k))) return undefined;
  return FAMILY_OF.get(t);
}

/** Integer families by storage width. */
const INTEGER_WIDTH: ReadonlyMap<TypeFamily, number> = new Map([
  ['tinyint', 1],
  ['smallint', 2],
  ['mediumint', 3],
  ['int', 4],
  ['bigint', 8],
]);

/**
 * Primary keys added by an ORM / migration convention (Rails `create_table`, Django, Ecto…) carry
 * no source location, and their type is the convention's current default, which older schemas
 * predate (Rails < 5.1 used integer ids): too uncertain to compare against.
 */
function conventionalKey(c: Column): boolean {
  return c.primaryKey && !!c.generated && !c.source;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rules: keys and constraints
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A unique key whose columns are all NOT NULL, or a composite unique key (typical of join tables). */
function hasNaturalKey(e: Entity): boolean {
  for (const ix of e.indexes) {
    if (!ix.unique || !ix.columns.length) continue;
    if (ix.columns.length > 1) return true;
    const c = columnOf(e, ix.columns[0]);
    if (c && !c.nullable) return true;
  }
  return e.columns.some((c) => c.unique && !c.nullable);
}

const noPrimaryKey: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.completeTables()) {
    if (e.joinTable || !e.sources.some((k) => PK_KINDS.has(k))) continue;
    if (!e.columns.some((c) => !implied(c)) || e.columns.some((c) => c.primaryKey) || hasNaturalKey(e)) continue;
    out.push({
      entityId: e.id,
      message: `Table ${qualifiedName(e)} has no primary key.`,
      hint: 'Add a primary key (a surrogate id or the natural key): without one, rows cannot be updated or deleted reliably and logical replication and most ORMs fail.',
      ref: entityRef(e),
    });
  }
  return out;
};

interface FkPair {
  from: Column;
  to: Column;
}

/** Column pairs of a trusted, non many-to-many relation between two defined entities. */
function fkPairs(v: ModelView, r: Relation): { from: Entity; to: Entity; pairs: FkPair[] } | undefined {
  if (r.cardinality === 'many-to-many' || !trustedRelation(r)) return undefined;
  const from = v.byId.get(r.from);
  const to = v.byId.get(r.to);
  if (!from || !to || !trustedEntity(from) || !trustedEntity(to)) return undefined;
  const toCols = targetColumns(r, to);
  if (!r.fromColumns.length || toCols.length !== r.fromColumns.length) return undefined;
  const pairs: FkPair[] = [];
  for (const [i, name] of r.fromColumns.entries()) {
    const fc = columnOf(from, name);
    const tc = columnOf(to, toCols[i]);
    if (!fc || !tc) return undefined;
    pairs.push({ from: fc, to: tc });
  }
  return { from, to, pairs };
}

const fkTypeMismatch: Check = (v) => {
  const out: Draft[] = [];
  const seen = new Set<string>();
  for (const r of v.model.relations) {
    const fk = fkPairs(v, r);
    if (!fk) continue;
    for (const { from: fc, to: tc } of fk.pairs) {
      // Implied columns copy the target type; conventional keys have a guessed type.
      if (implied(fc) || conventionalKey(tc) || fc.isArray || tc.isArray) continue;
      const fa = typeFamily(fc.type, fk.from.sources);
      const ta = typeFamily(tc.type, fk.to.sources);
      if (!fa || !ta || fa === ta) continue;
      const fw = INTEGER_WIDTH.get(fa);
      const tw = INTEGER_WIDTH.get(ta);
      // A wider integer foreign key (bigint referencing an integer id) cannot overflow: only narrowing is reported.
      if (fw !== undefined && tw !== undefined && fw > tw) continue;
      const key = `${fk.from.id}\0${lower(fc.name)}\0${fk.to.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        entityId: fk.from.id,
        column: fc.name,
        relationId: r.id,
        message: `Foreign key ${col(fk.from, fc.name)} is ${fc.type} but references ${col(fk.to, tc.name)} of type ${tc.type}.`,
        hint:
          fw !== undefined && tw !== undefined
            ? `Use ${tc.type} for ${fc.name} too: the narrower column overflows once ${qualifiedName(fk.to)} ids pass its range.`
            : 'Use the same type on both sides: mismatched types prevent the constraint or force a cast on every join.',
        ref: columnRef(fk.from, fc),
      });
    }
  }
  return out;
};

/** Does an index (or the primary key / a unique column) start with exactly these columns? */
function coveredByIndex(e: Entity, cols: readonly string[]): boolean {
  if (cols.length === 1) {
    const c = columnOf(e, cols[0]);
    if (c?.unique) return true;
  }
  // Composite primary keys: the declared column order is not part of the model, so any member counts.
  const pk = pkNames(e);
  if (pk.length && (pk.length === 1 ? sameSet(pk, cols) : subsetOf(cols, pk))) return true;
  return e.indexes.some((ix) => ix.columns.length >= cols.length && sameSet(ix.columns.slice(0, cols.length), cols));
}

const fkNotIndexed: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.completeTables()) {
    if (!indexesKnown(e)) continue;
    const seen = new Set<string>();
    for (const r of v.outgoing.get(e.id) ?? []) {
      const fk = fkPairs(v, r);
      if (!fk || fk.pairs.some((p) => implied(p.from))) continue;
      const cols = fk.pairs.map((p) => p.from.name);
      const key = cols.map(lower).sort().join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      if (coveredByIndex(e, cols)) continue;
      const what = cols.length === 1 ? col(e, cols[0]) : `${qualifiedName(e)} (${cols.join(', ')})`;
      out.push({
        entityId: e.id,
        column: cols[0],
        relationId: r.id,
        message: `Foreign key ${what} → ${qualifiedName(fk.to)} has no index.`,
        hint: `Add an index on (${cols.join(', ')}): joins from ${qualifiedName(fk.to)} and deletes of its rows otherwise scan ${qualifiedName(e)}.`,
        ref: columnRef(e, fk.pairs[0].from),
      });
    }
  }
  return out;
};

const fkToNonUnique: Check = (v) => {
  const out: Draft[] = [];
  for (const r of v.model.relations) {
    if (r.kind !== 'foreign-key' || !r.toColumns.length) continue;
    const fk = fkPairs(v, r);
    if (!fk || !uniquesKnown(fk.to) || fk.to.kind !== 'table' || fk.to.partial) continue;
    const target = fk.pairs.map((p) => p.to.name);
    if (uniqueSets(fk.to).some((set) => subsetOf(set, target))) continue;
    out.push({
      entityId: fk.from.id,
      column: fk.pairs[0].from.name,
      relationId: r.id,
      message: `Foreign key ${col(fk.from, fk.pairs[0].from.name)} references ${qualifiedName(fk.to)} (${target.join(', ')}), which is neither its primary key nor unique.`,
      hint: `Reference the primary key of ${qualifiedName(fk.to)}, or add a unique constraint on (${target.join(', ')}). PostgreSQL rejects this constraint.`,
      ref: r.source ?? columnRef(fk.from, fk.pairs[0].from),
    });
  }
  return out;
};

const SET_NULL = /^\s*(set[\s_]*null|nullify|setnull)\s*$/i;

const setNullOnRequired: Check = (v) => {
  const out: Draft[] = [];
  for (const r of v.model.relations) {
    const actions = [r.onDelete && SET_NULL.test(r.onDelete) ? 'DELETE' : '', r.onUpdate && SET_NULL.test(r.onUpdate) ? 'UPDATE' : ''].filter(Boolean);
    if (!actions.length) continue;
    const fk = fkPairs(v, r);
    if (!fk) continue;
    const required = fk.pairs.map((p) => p.from).filter((c) => !c.nullable && !implied(c));
    if (!required.length) continue;
    out.push({
      entityId: fk.from.id,
      column: required[0].name,
      relationId: r.id,
      message: `ON ${actions.join(' / ON ')} SET NULL on ${qualifiedName(fk.from)} → ${qualifiedName(fk.to)}, but ${list(required.map((c) => c.name))} ${required.length === 1 ? 'is' : 'are'} NOT NULL.`,
      hint: 'Make the column nullable, or use CASCADE / RESTRICT: deleting or updating the referenced row fails otherwise.',
      ref: r.source ?? columnRef(fk.from, required[0]),
    });
  }
  return out;
};

interface Edge {
  to: string;
  relation: Relation;
  column: Column;
}

/**
 * Technologies whose model associations (`belongs_to`, `belongsTo`…) are not database constraints:
 * only their migrations' foreign keys (relation kind `foreign-key`) are enforced.
 */
const ASSOCIATION_ONLY = new Set<SourceKind>(['rails', 'laravel', 'ecto', 'mongoose', 'graphql', 'mongovalidator']);

/** The database enforces the relation (an insert without the referenced row fails). */
function enforced(r: Relation): boolean {
  return r.kind === 'foreign-key' || r.sources.some((k) => !ASSOCIATION_ONLY.has(k));
}

const notNullFkCycle: Check = (v) => {
  // Graph of NOT NULL, enforced foreign keys between defined tables.
  const graph = new Map<string, Edge[]>();
  for (const r of v.model.relations) {
    const fk = fkPairs(v, r);
    if (!fk || r.optional || !enforced(r) || fk.from.kind !== 'table' || fk.to.kind !== 'table') continue;
    if (fk.pairs.some((p) => p.from.nullable || implied(p.from))) continue;
    // A column "referencing" itself (`has_one … primary_key: :code, foreign_key: :code`) links rows by value only.
    if (fk.from === fk.to && fk.pairs.every((p) => p.from === p.to)) continue;
    const edges = graph.get(fk.from.id);
    const edge = { to: fk.to.id, relation: r, column: fk.pairs[0].from };
    if (edges) edges.push(edge);
    else graph.set(fk.from.id, [edge]);
  }
  const out: Draft[] = [];
  for (const scc of stronglyConnected(graph)) {
    const members = new Set(scc);
    const cyclic = scc.length > 1 || (graph.get(scc[0]) ?? []).some((e) => e.to === scc[0]);
    if (!cyclic) continue;
    const names = scc.map((id) => v.name(id)).sort();
    for (const id of scc) {
      const e = v.byId.get(id)!;
      for (const edge of graph.get(id) ?? []) {
        if (!members.has(edge.to)) continue;
        const self = edge.to === id;
        out.push({
          entityId: id,
          column: edge.column.name,
          relationId: edge.relation.id,
          message: self
            ? `${col(e, edge.column.name)} is a NOT NULL foreign key to ${qualifiedName(e)} itself: the first row cannot be inserted.`
            : `${col(e, edge.column.name)} → ${v.name(edge.to)} is part of a cycle of NOT NULL foreign keys (${names.join(', ')}): no row can be inserted first.`,
          hint: 'Make one foreign key of the cycle nullable, or declare it DEFERRABLE INITIALLY DEFERRED and insert both rows in one transaction.',
          ref: columnRef(e, edge.column),
        });
      }
    }
  }
  return out;
};

/** Tarjan's strongly connected components (iterative, so deep graphs cannot overflow the stack). */
function stronglyConnected(graph: ReadonlyMap<string, readonly Edge[]>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  let counter = 0;
  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    const work: { id: string; i: number }[] = [{ id: root, i: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);
    while (work.length) {
      const top = work[work.length - 1];
      const edges = graph.get(top.id) ?? [];
      if (top.i < edges.length) {
        const next = edges[top.i++].to;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter++);
          stack.push(next);
          onStack.add(next);
          work.push({ id: next, i: 0 });
        } else if (onStack.has(next)) {
          low.set(top.id, Math.min(low.get(top.id)!, index.get(next)!));
        }
        continue;
      }
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].id;
        low.set(parent, Math.min(low.get(parent)!, low.get(top.id)!));
      }
      if (low.get(top.id) === index.get(top.id)) {
        const scc: string[] = [];
        let id: string;
        do {
          id = stack.pop()!;
          onStack.delete(id);
          scc.push(id);
        } while (id !== top.id);
        out.push(scc);
      }
    }
  }
  return out;
}

const joinTableWithoutUnique: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.completeTables()) {
    if (!e.joinTable || !uniquesKnown(e)) continue;
    const fks = (v.outgoing.get(e.id) ?? []).filter((r) => r.fromColumns.length);
    if (fks.length < 2) continue;
    const union = [...new Set(fks.flatMap((r) => r.fromColumns.map(lower)))];
    if (uniqueSets(e).some((set) => set.length && subsetOf(set, union))) continue;
    out.push({
      entityId: e.id,
      message: `Join table ${qualifiedName(e)} has no primary key or unique constraint over (${union.join(', ')}), so the same pair can be stored twice.`,
      hint: `Add a composite primary key or a unique index on (${union.join(', ')}).`,
      ref: entityRef(e),
    });
  }
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rules: indexes
// ─────────────────────────────────────────────────────────────────────────────────────────────

function indexLabel(ix: IndexDef): string {
  return ix.name ? `${ix.name} (${ix.columns.join(', ')})` : `(${ix.columns.join(', ')})`;
}

function sameOrdered(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((c, i) => lower(c) === lower(b[i]));
}

/**
 * Files that describe the current schema as a whole (dumps, schema.prisma…), as opposed to
 * migrations, whose history may add indexes that were dropped or renamed since.
 */
const CURRENT_SCHEMA_FILE = /(^|\/)(schema\.rb|structure\.sql)$|\.(prisma|zmodel|dbml)$/;

/**
 * The indexes the duplicate / prefix rules compare. When a current-schema file describes the
 * table, indexes added only by migrations are ignored: they may have been removed in a way the
 * scan cannot follow (renames, raw SQL).
 */
function currentIndexes(e: Entity): IndexDef[] {
  if (!e.files.some((f) => CURRENT_SCHEMA_FILE.test(f))) return e.indexes;
  return e.indexes.filter((ix) => !ix.source || CURRENT_SCHEMA_FILE.test(ix.source.file));
}

/** Kinds where a column-level unique flag on the primary key is explicit and creates a second index. */
const EXPLICIT_UNIQUE_KINDS = new Set<SourceKind>(['prisma', 'zenstack']);

/**
 * Plain B-tree index over whole rows: partial indexes (`WHERE …`) and other methods (GIN, GiST…)
 * serve different queries, so they are never reported as duplicates or prefixes of another index.
 */
function plainIndex(ix: IndexDef): boolean {
  return !ix.where && !ix.using;
}

const duplicateIndex: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.tables()) {
    const pk = pkNames(e);
    const flagged = new Set<IndexDef>();
    const flag = (ix: IndexDef, why: string) => {
      if (flagged.has(ix)) return;
      flagged.add(ix);
      out.push({
        entityId: e.id,
        column: ix.columns[0],
        message: `Index ${indexLabel(ix)} on ${qualifiedName(e)} duplicates ${why}.`,
        hint: 'Drop it: every write maintains both, for no read benefit.',
        ref: ix.source ?? entityRef(e),
      });
    };
    if (pk.length === 1 && e.sources.some((k) => EXPLICIT_UNIQUE_KINDS.has(k))) {
      const c = columnOf(e, pk[0]);
      if (c?.unique && !implied(c)) {
        out.push({
          entityId: e.id,
          column: c.name,
          message: `Primary key ${col(e, c.name)} is also marked unique, which creates a second unique index on the same column.`,
          hint: 'Remove @unique: the primary key is already unique and indexed.',
          ref: columnRef(e, c),
        });
      }
    }
    const indexes = currentIndexes(e);
    for (const [i, ix] of indexes.entries()) {
      if (!ix.columns.length || !plainIndex(ix)) continue;
      if (pk.length === 1 && sameOrdered(ix.columns, pk)) {
        flag(ix, 'the primary key');
        continue;
      }
      if (!ix.unique && ix.columns.length === 1 && columnOf(e, ix.columns[0])?.unique) {
        flag(ix, `the unique constraint on ${ix.columns[0]}`);
        continue;
      }
      for (const other of indexes.slice(0, i)) {
        // Same columns in the same order; the resolver merges indexes that also share uniqueness.
        if (!plainIndex(other) || !sameOrdered(ix.columns, other.columns)) continue;
        if (!ix.unique) flag(ix, `the unique index ${indexLabel(other)}`);
        else if (!other.unique) flag(other, `the unique index ${indexLabel(ix)}`);
      }
    }
  }
  return out;
};

const redundantIndex: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.tables()) {
    const pk = pkNames(e);
    const indexes = currentIndexes(e);
    for (const ix of indexes) {
      if (ix.unique || !ix.columns.length || !plainIndex(ix)) continue;
      if (pk.length === 1 && sameOrdered(ix.columns, pk)) continue; // reported by duplicate-index
      const wider = indexes.find(
        (o) => o !== ix && plainIndex(o) && o.columns.length > ix.columns.length && sameOrdered(o.columns.slice(0, ix.columns.length), ix.columns),
      );
      if (!wider) continue;
      out.push({
        entityId: e.id,
        column: ix.columns[0],
        message: `Index ${indexLabel(ix)} on ${qualifiedName(e)} is a prefix of ${indexLabel(wider)}.`,
        hint: 'The wider index serves the same lookups: drop the shorter one (unless a smaller index is worth it for very hot queries).',
        ref: ix.source ?? entityRef(e),
      });
    }
  }
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rules: references
// ─────────────────────────────────────────────────────────────────────────────────────────────

const externalReference: Check = (v) => {
  const out: Draft[] = [];
  const seen = new Set<string>();
  for (const r of v.model.relations) {
    if (r.kind === 'inferred') continue;
    for (const [holder, target] of r.cardinality === 'many-to-many' ? [[r.from, r.to], [r.to, r.from]] : [[r.from, r.to]]) {
      const to = v.byId.get(target);
      const from = v.byId.get(holder);
      if (!to?.external || !from || from.external) continue;
      const key = `${holder}\0${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const via = r.cardinality === 'many-to-many' ? '' : ` (${r.fromColumns.join(', ') || '?'})`;
      out.push({
        entityId: holder,
        column: r.cardinality === 'many-to-many' ? undefined : r.fromColumns[0],
        relationId: r.id,
        message: `${qualifiedName(from)}${via} references ${qualifiedName(to)}, which is not defined in the scanned sources.`,
        hint: 'Fine for framework or other-service tables; otherwise check the spelling of the target or include the files that define it.',
        ref: r.source ?? entityRef(from),
      });
    }
  }
  return out;
};

const MISSING_FK_KINDS = new Set<SourceKind>(['sql', 'liquibase', 'rails', 'ecto', 'drizzle', 'prisma', 'zenstack', 'knex', 'laravel']);

const missingForeignKey: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.tables()) {
    if (!e.sources.some((k) => MISSING_FK_KINDS.has(k))) continue;
    const rels = v.outgoing.get(e.id) ?? [];
    if (!rels.some((r) => r.kind === 'foreign-key')) continue; // the table uses constraints elsewhere
    for (const r of rels) {
      if (r.kind !== 'inferred' || r.fromColumns.length !== 1) continue;
      const to = v.byId.get(r.to);
      const c = columnOf(e, r.fromColumns[0]);
      if (!to || !trustedEntity(to) || !c || implied(c)) continue;
      out.push({
        entityId: e.id,
        column: c.name,
        relationId: r.id,
        message: `${col(e, c.name)} looks like a reference to ${qualifiedName(to)}.${r.toColumns[0] ?? 'id'}, but no foreign key constraint declares it.`,
        hint: `Add a foreign key constraint (other columns of ${qualifiedName(e)} have one), or rename the column if it is not a reference.`,
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rules: naming
// ─────────────────────────────────────────────────────────────────────────────────────────────

const PG_RESERVED =
  'all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently ' +
  'constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default ' +
  'deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner ' +
  'intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or order ' +
  'outer overlaps placing primary references returning right select session_user similar some symmetric system_user table tablesample then ' +
  'to trailing true union unique user using variadic verbose when where window with';

const MYSQL_RESERVED =
  'accessible add all alter analyze and as asc asensitive before between bigint binary blob both by call cascade case change char character ' +
  'check collate column condition constraint continue convert create cross cube cume_dist current_date current_time current_timestamp ' +
  'current_user cursor database databases day_hour day_microsecond day_minute day_second dec decimal declare default delayed delete ' +
  'dense_rank desc describe deterministic distinct distinctrow div double drop dual each else elseif empty enclosed escaped except exists ' +
  'exit explain false fetch first_value float float4 float8 for force foreign from fulltext generated get grant group grouping groups having ' +
  'high_priority hour_microsecond hour_minute hour_second if ignore in index infile inner inout insensitive insert int int1 int2 int3 int4 ' +
  'int8 integer intersect interval into io_after_gtids io_before_gtids is iterate join json_table key keys kill lag last_value lateral lead ' +
  'leading leave left like limit linear lines load localtime localtimestamp lock long longblob longtext loop low_priority match maxvalue ' +
  'mediumblob mediumint mediumtext middleint minute_microsecond minute_second mod modifies natural not no_write_to_binlog nth_value ntile ' +
  'null numeric of on optimize optimizer_costs option optionally or order out outer outfile over partition percent_rank precision primary ' +
  'procedure purge range rank read read_write reads real recursive references regexp release rename repeat replace require resignal ' +
  'restrict return revoke right rlike row row_number rows schema schemas second_microsecond select sensitive separator set show signal ' +
  'smallint spatial specific sql sqlexception sqlstate sqlwarning sql_big_result sql_calc_found_rows sql_small_result ssl starting stored ' +
  'straight_join system table terminated then tinyblob tinyint tinytext to trailing trigger true undo union unique unlock unsigned update ' +
  'usage use using utc_date utc_time utc_timestamp values varbinary varchar varcharacter varying virtual when where while window with write ' +
  'xor year_month zerofill';

const PG_WORDS: ReadonlySet<string> = new Set(PG_RESERVED.split(' '));
const MYSQL_WORDS: ReadonlySet<string> = new Set(MYSQL_RESERVED.split(' '));
/** Engine unknown (or another engine): words reserved in both PostgreSQL and MySQL, plus the standard's USER. */
const COMMON_WORDS: ReadonlySet<string> = new Set([...PG_WORDS].filter((w) => MYSQL_WORDS.has(w)).concat('user'));

function reservedWords(e: Entity): { words: ReadonlySet<string>; label: string } {
  if (e.engine === 'postgresql' || e.engine === 'cockroachdb') return { words: PG_WORDS, label: 'PostgreSQL' };
  if (e.engine === 'mysql' || e.engine === 'mariadb') return { words: MYSQL_WORDS, label: 'MySQL' };
  return { words: COMMON_WORDS, label: 'SQL' };
}

/** Only unquoted-looking names: mixed-case names are case-sensitive quoted identifiers, not keywords. */
function keywordCandidate(name: string): string | undefined {
  return name === lower(name) || name === name.toUpperCase() ? lower(name) : undefined;
}

const reservedWord: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.tables()) {
    const { words: reserved, label } = reservedWords(e);
    const t = keywordCandidate(e.name);
    if (t && reserved.has(t)) {
      out.push({
        entityId: e.id,
        message: `Table name "${e.name}" is a reserved ${label} word.`,
        hint: `Rename it (e.g. "${t}s" or "app_${t}"): every hand-written query has to quote it${t === 'user' ? ', and an unquoted `user` means the current database user in PostgreSQL' : ''}.`,
        ref: entityRef(e),
      });
    }
    for (const c of e.columns) {
      const n = keywordCandidate(c.name);
      if (!n || !reserved.has(n) || implied(c)) continue;
      out.push({
        entityId: e.id,
        column: c.name,
        message: `Column ${col(e, c.name)} is named after the reserved ${label} word "${n}".`,
        hint: 'Rename it to something more specific (e.g. sort_order, group_name, read_at) so queries do not have to quote it.',
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

type Style = 'snake_case' | 'camelCase' | 'PascalCase';

function styleOf(name: string): Style | undefined {
  if (/^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(name)) return 'snake_case';
  if (/^[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+$/.test(name)) return 'camelCase';
  if (/^[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$/.test(name)) return 'PascalCase';
  return undefined; // single words, UPPER_CASE, _id… carry no style
}

const mixedNaming: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.stores()) {
    const byStyle = new Map<Style, Column[]>();
    for (const c of e.columns) {
      if (implied(c)) continue;
      const s = styleOf(c.name);
      if (!s) continue;
      const cols = byStyle.get(s);
      if (cols) cols.push(c);
      else byStyle.set(s, [c]);
    }
    if (byStyle.size < 2) continue;
    const groups = [...byStyle].sort((a, b) => b[1].length - a[1].length);
    const minority = groups[groups.length - 1][1][0];
    out.push({
      entityId: e.id,
      column: minority.name,
      message: `Column names of ${qualifiedName(e)} mix ${groups.map(([s, cs]) => `${s} (${list(cs.map((c) => c.name), 2)})`).join(' and ')}.`,
      hint: `Pick one convention (${groups[0][0]} is the most used here) and map the others, e.g. with the ORM's column-name option.`,
      ref: columnRef(e, minority),
    });
  }
  return out;
};

const MONEY_WORDS = new Set(
  'price prices amount amounts cost costs total totals subtotal balance balances fee fees salary salaries tax taxes discount revenue payment payments charge charges refund refunds wage wages budget payout payouts deposit income expense expenses spend spent earnings commission'.split(' '),
);
const NOT_MONEY_WORDS = new Set(
  'cents cent pct percent percentage rate ratio count counts quantity qty score points weight distance duration time seconds secs ms minutes hours days size bytes km miles factor multiplier probability lat lng latitude longitude'.split(' '),
);

const moneyFloat: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.stores()) {
    for (const c of e.columns) {
      if (implied(c) || typeFamily(c.type, e.sources) !== 'float') continue;
      const ws = words(c.name).map(lower);
      if (!ws.some((w) => MONEY_WORDS.has(w)) || ws.some((w) => NOT_MONEY_WORDS.has(w))) continue;
      out.push({
        entityId: e.id,
        column: c.name,
        message: `${col(e, c.name)} looks like a money amount but is stored as ${c.type}.`,
        hint: 'Floating-point numbers cannot represent most decimal fractions exactly (0.1 + 0.2 ≠ 0.3). Use decimal / numeric, or an integer number of cents.',
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

const negativeBoolean: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.stores()) {
    for (const c of e.columns) {
      if (implied(c) || typeFamily(c.type, e.sources) !== 'boolean') continue;
      const ws = words(c.name).map(lower);
      const head = ws[0] === 'is' || ws[0] === 'has' || ws[0] === 'should' ? ws[1] : ws[0];
      if (ws.length < 2 || !head || !/^(not|dont|never)$/.test(head)) continue;
      out.push({
        entityId: e.id,
        column: c.name,
        message: `Boolean ${col(e, c.name)} has a negative name.`,
        hint: 'Prefer the positive form (visible instead of not_visible) to avoid double negations such as "not not_visible".',
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

const polymorphicAssociation: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.stores()) {
    for (const c of e.columns) {
      const m = /^(.+?)(_type|Type)$/.exec(c.name);
      if (!m || m[1].length < 2) continue;
      const id = columnOf(e, m[2] === '_type' ? `${m[1]}_id` : `${m[1]}Id`);
      if (!id || id.primaryKey || implied(c) || implied(id)) continue;
      // `client_type` + a text `client_id` (OAuth) is not a reference: the id must look like a key.
      const idFamily = typeFamily(id.type, e.sources);
      const typeColFamily = typeFamily(c.type, e.sources);
      if (id.type && !(idFamily && (INTEGER_WIDTH.has(idFamily) || idFamily === 'uuid' || idFamily === 'objectid'))) continue;
      if (typeColFamily && typeColFamily !== 'string') continue;
      // A declared foreign key on the id column means it is not polymorphic after all.
      const declared = (v.outgoing.get(e.id) ?? []).some((r) => trustedRelation(r) && r.fromColumns.some((x) => lower(x) === lower(id.name)));
      if (declared) continue;
      out.push({
        entityId: e.id,
        column: c.name,
        message: `${qualifiedName(e)}.${c.name} + ${id.name} form a polymorphic association: no foreign key can enforce it.`,
        hint: 'Accept it knowingly (orphans are possible), or use one nullable foreign key column per target table with a CHECK that exactly one is set.',
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

/**
 * Row timestamp spellings. Deliberately excludes `modified_at`, `last_updated`… which are as often
 * domain data (an advisory's upstream modification time) as row bookkeeping.
 */
const CREATED_NAMES = [
  'created_at', 'createdAt', 'CreatedAt', 'inserted_at', 'insertedAt', 'InsertedAt', 'created_on', 'createdOn', 'CreatedOn', 'created',
  'date_created', 'dateCreated', 'creation_date', 'creationDate', 'CreationDate', 'create_time', 'createTime', 'created_date', 'createdDate',
  'CreatedDate',
];
const UPDATED_NAMES = [
  'updated_at', 'updatedAt', 'UpdatedAt', 'updated_on', 'updatedOn', 'UpdatedOn', 'date_updated', 'dateUpdated', 'update_time', 'updateTime',
  'updated_date', 'updatedDate', 'UpdatedDate',
];

const inconsistentTimestamps: Check = (v) => {
  const out: Draft[] = [];
  for (const [kind, names] of [['creation', CREATED_NAMES], ['update', UPDATED_NAMES]] as const) {
    const known = new Set<string>(names);
    // Entities of different technologies / engines are usually different applications.
    const groups = new Map<string, { e: Entity; cols: Column[] }[]>();
    for (const e of v.stores()) {
      const cols = e.columns.filter((x) => {
        if (!known.has(x.name) || implied(x)) return false;
        const f = typeFamily(x.type, e.sources);
        return !f || f === 'datetime' || f === 'date';
      });
      if (!cols.length) continue;
      const key = `${e.sources[0] ?? ''}|${e.engine ?? ''}`;
      const g = groups.get(key);
      if (g) g.push({ e, cols });
      else groups.set(key, [{ e, cols }]);
    }
    for (const items of groups.values()) {
      const counts = new Map<string, number>();
      for (const { cols } of items) for (const c of cols) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
      if (counts.size < 2) continue;
      const ranked = [...counts].sort((a, b) => b[1] - a[1]);
      const [major, majorCount] = ranked[0];
      if (majorCount < 2 || majorCount === ranked[1][1]) continue; // no clear convention
      for (const { e, cols } of items) {
        if (cols.some((c) => c.name === major)) continue;
        const c = cols[0];
        out.push({
          entityId: e.id,
          column: c.name,
          message: `${col(e, c.name)} names the ${kind} timestamp differently from ${plural(majorCount, 'other table')}, which use ${major}.`,
          hint: `Use ${major} consistently (or map the column name in the ORM).`,
          ref: columnRef(e, c),
        });
      }
    }
  }
  return out;
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Rules: values and shape
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Literal value of a default expression (`'paid'`, `'paid'::status`, `PAID`), undefined for expressions and references. */
function literalDefault(raw: string): string | undefined {
  let s = raw.trim();
  s = s.replace(/::[\w."\s]+(\[\])?$/, '').trim();
  while (/^\(.*\)$/s.test(s)) s = s.slice(1, -1).trim();
  const q = /^(['"`])(.*)\1$/s.exec(s);
  if (q) return q[2].replace(/''/g, "'");
  if (/^(null|none|nil|undefined|true|false)$/i.test(s) || /^-?\d/.test(s)) return undefined;
  // Bare identifiers (Prisma `@default(ACTIVE)`); member references (`Status.ACTIVE`) are checked by the compiler.
  return /^[A-Za-z_][\w-]*$/.test(s) ? s : undefined;
}

const enumDefaultInvalid: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.stores()) {
    for (const c of e.columns) {
      if (!c.enumRef || c.default === undefined || c.isArray) continue;
      const en = v.enums.get(c.enumRef);
      if (!en?.values.length) continue;
      const value = literalDefault(c.default);
      if (value === undefined || en.values.includes(value)) continue;
      if (en.values.some((x) => lower(x) === lower(value))) continue; // case-insensitive engines / member names
      out.push({
        entityId: e.id,
        column: c.name,
        message: `Default '${value}' of ${col(e, c.name)} is not a value of enum ${en.name} (${list(en.values, 6)}).`,
        hint: `Use one of the enum values as default, or add '${value}' to ${en.name}.`,
        ref: columnRef(e, c),
      });
    }
  }
  return out;
};

const WIDE_TABLE_COLUMNS = 60;

const wideTable: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.tables()) {
    const n = e.columns.filter((c) => !implied(c)).length;
    if (n <= WIDE_TABLE_COLUMNS) continue;
    out.push({
      entityId: e.id,
      message: `Table ${qualifiedName(e)} has ${n} columns.`,
      hint: 'Consider splitting rarely used or optional groups of columns into 1:1 tables, or moving sparse attributes to a JSON column.',
      ref: entityRef(e),
    });
  }
  return out;
};

const isolatedTable: Check = (v) => {
  const out: Draft[] = [];
  for (const e of v.completeTables()) {
    if (v.connected.has(e.id) || e.joinTable) continue;
    out.push({
      entityId: e.id,
      message: `Table ${qualifiedName(e)} has no relations to other tables.`,
      hint: 'Fine for configuration or log tables; otherwise a foreign key may be missing.',
      ref: entityRef(e),
    });
  }
  return out;
};

const CHECKS: Readonly<Record<RuleId, Check>> = {
  'no-primary-key': noPrimaryKey,
  'fk-type-mismatch': fkTypeMismatch,
  'fk-not-indexed': fkNotIndexed,
  'fk-to-non-unique': fkToNonUnique,
  'set-null-on-required': setNullOnRequired,
  'not-null-fk-cycle': notNullFkCycle,
  'join-table-without-unique': joinTableWithoutUnique,
  'duplicate-index': duplicateIndex,
  'redundant-index': redundantIndex,
  'external-reference': externalReference,
  'missing-foreign-key': missingForeignKey,
  'reserved-word': reservedWord,
  'mixed-naming': mixedNaming,
  'money-float': moneyFloat,
  'enum-default-invalid': enumDefaultInvalid,
  'negative-boolean': negativeBoolean,
  'polymorphic-association': polymorphicAssociation,
  'inconsistent-timestamps': inconsistentTimestamps,
  'wide-table': wideTable,
  'isolated-table': isolatedTable,
};
