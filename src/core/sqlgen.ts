/**
 * SQL DDL generation: turns a resolved `SchemaModel` into CREATE statements for one SQL dialect.
 *
 * Built on `logicalType()` (one neutral type per column whatever the source technology), so a schema
 * read from Prisma, Django or MySQL DDL can be written out as PostgreSQL, MySQL, SQLite or SQL Server.
 * DBNext only generates the text and never runs it. Whatever cannot be expressed safely (views whose
 * query is unknown, document collections, relations guessed from naming conventions, defaults that are
 * application code) becomes a `--` comment rather than SQL that might not parse or might do the
 * wrong thing.
 *
 * `SqlWriter` holds the per-dialect building blocks (quoting, column definitions, defaults,
 * constraints, indexes, comments) that `migrationSql.ts` reuses, so a table created by `toDdl` and the
 * same table altered by a migration agree on types and on generated constraint / index names.
 *
 * Pure TypeScript, no Node or VS Code APIs.
 */

import { relationActions } from './codegen/common';
import { dialectForEngine, identityColumnSql, logicalType, sqlType, type LogicalType, type SqlDialect } from './logicalType';
import type { Column, Entity, EnumDef, IndexDef, Relation, SchemaModel } from './model';
import { normalizeSchema } from './resolve';

export type { SqlDialect } from './logicalType';

export const SQL_DIALECTS: readonly SqlDialect[] = ['postgresql', 'mysql', 'sqlite', 'sqlserver'];

export const SQL_DIALECT_LABELS: Readonly<Record<SqlDialect, string>> = {
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  sqlite: 'SQLite',
  sqlserver: 'SQL Server',
};

export function isSqlDialect(value: unknown): value is SqlDialect {
  return typeof value === 'string' && (SQL_DIALECTS as readonly string[]).includes(value);
}

export interface DdlOptions {
  dialect: SqlDialect;
  /** Only these entities. Foreign keys to tables outside the subset become comments. */
  entityIds?: readonly string[];
  /** Default true. */
  includeIndexes?: boolean;
  /** Table and column comments. Default true. */
  includeComments?: boolean;
  /** `CREATE TABLE IF NOT EXISTS` and the dialect's equivalents. Default false. */
  ifNotExists?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Identifiers
// ─────────────────────────────────────────────────────────────────────────────────────────────

function words(s: string): Set<string> {
  return new Set(s.split(/\s+/).filter(Boolean));
}

/** Reserved (or quoting-worthy) in every dialect. Quoting a word that turns out to be allowed is harmless. */
const CORE = `all alter and any as asc between both by case cast check collate column constraint create cross current_date
current_time current_timestamp default delete desc distinct drop else end except exists false fetch for foreign from full
grant group having in index inner insert intersect into is join key leading left like limit natural not null of offset on
or order outer primary references right row rows select set some table then to trailing true union unique update using
values when where with`;

const RESERVED: Readonly<Record<SqlDialect, ReadonlySet<string>>> = {
  postgresql: words(`${CORE} analyse analyze array asymmetric authorization binary collation concurrently current_catalog
    current_role current_schema current_user deferrable do freeze ilike initially isnull lateral localtime localtimestamp
    notnull only overlaps placing returning session_user similar symmetric tablesample user variadic verbose window`),
  mysql: words(`${CORE} accessible add before bigint blob call cascade change char character condition continue convert
    cursor database databases dec decimal declare delayed describe deterministic div double each elseif enclosed escaped
    exit explain float force fulltext function generated get groups high_priority if ignore infile inout int integer
    interval iterate keys kill lag lead leave linear lines load localtime localtimestamp lock long loop low_priority match
    maxvalue mod modifies numeric optimize option optionally out outfile over partition precision procedure purge range rank
    read real regexp release rename repeat replace require resignal restrict return revoke rlike schema schemas sensitive
    separator show signal smallint spatial specific sql sqlexception sqlstate sqlwarning ssl starting stored straight_join
    system terminated tinyint trigger undo unlock unsigned usage use utc_date utc_time utc_timestamp varbinary varchar
    varying virtual while window write xor year_month zerofill`),
  sqlite: words(`${CORE} abort action add after analyze attach autoincrement before begin cascade commit conflict database
    deferrable deferred detach each escape exclusive explain fail glob if ignore immediate indexed initially instead isnull
    match nothing notnull plan pragma query raise recursive regexp reindex release rename replace restrict returning
    rollback savepoint temp temporary transaction trigger vacuum view virtual window`),
  sqlserver: words(`${CORE} add authorization backup begin break browse bulk cascade checkpoint close clustered coalesce
    compute contains containstable continue convert current current_user cursor database dbcc deallocate declare deny disk
    distributed double dump errlvl escape exec execute exit external file fillfactor freetext freetexttable function goto
    holdlock identity identity_insert identitycol if kill lineno load merge national nocheck nonclustered nullif off offsets
    open opendatasource openquery openrowset openxml option over percent pivot plan precision print proc procedure public
    raiserror read readtext reconfigure replication restore restrict return revert revoke rowcount rowguidcol rule save
    schema securityaudit session_user setuser shutdown statistics system_user textsize top tran transaction trigger
    truncate try_convert tsequal unpivot updatetext use user view waitfor while within writetext`),
};

const PLAIN_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Longest identifier each engine keeps (PostgreSQL silently truncates longer names). */
const MAX_IDENT: Readonly<Record<SqlDialect, number>> = { postgresql: 63, mysql: 64, sqlite: 128, sqlserver: 128 };

/**
 * Quotes an identifier only when the dialect needs it: characters outside `[A-Za-z0-9_]`, a leading
 * digit, a reserved word, or (PostgreSQL, which folds unquoted names to lower case) upper-case letters.
 */
export function quoteIdent(name: string, dialect: SqlDialect): string {
  const needed =
    !PLAIN_IDENT.test(name) || RESERVED[dialect].has(name.toLowerCase()) || (dialect === 'postgresql' && name !== name.toLowerCase());
  if (!needed) return name;
  switch (dialect) {
    case 'mysql':
      return `\`${name.replace(/`/g, '``')}\``;
    case 'sqlserver':
      return `[${name.replace(/]/g, ']]')}]`;
    default:
      return `"${name.replace(/"/g, '""')}"`;
  }
}

/** String literal. MySQL also treats backslashes as escapes by default; SQL Server needs `N'…'` for non-ASCII text. */
export function sqlLiteral(value: string, dialect: SqlDialect): string {
  let s = value.replace(/'/g, "''");
  if (dialect === 'mysql') s = s.replace(/\\/g, '\\\\');
  // eslint-disable-next-line no-control-regex
  const prefix = dialect === 'sqlserver' && /[^\x00-\x7f]/.test(value) ? 'N' : '';
  return `${prefix}'${s}'`;
}

const LINE_BREAKS = new RegExp(`[\\r\\n${String.fromCharCode(0x0b, 0x0c, 0x85, 0x2028, 0x2029)}]+`, 'g');

/** Comments out every line of a statement that is not a comment already. */
export function commentOut(sql: string): string {
  return sql
    .split('\n')
    .map((l) => (l.trimStart().startsWith('--') ? l : `-- ${l}`))
    .join('\n');
}

/** Text safe to put after `--`: model strings come from untrusted repositories and must not end the comment. */
export function commentText(text: string): string {
  return text.replace(LINE_BREAKS, ' ').trim();
}

/** Deterministic 8-hex-digit FNV-1a hash, used to keep shortened generated names unique. */
function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Shortens a generated name to the dialect's identifier limit, keeping it unique with a hash suffix. */
export function fitName(name: string, dialect: SqlDialect): string {
  const max = MAX_IDENT[dialect];
  return name.length <= max ? name : `${name.slice(0, max - 9)}_${shortHash(name)}`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Defaults
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A column default, recognised independently of how the source technology spelled it. */
export type DefaultValue =
  | { kind: 'none' }
  | { kind: 'string'; value: string }
  | { kind: 'number'; value: string }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'now'; part?: 'date' | 'time' }
  | { kind: 'uuid' }
  /** A list default of an array column (`'{}'`, `'{a,b}'`, `[]`, `list`): written per dialect (PostgreSQL array or JSON). */
  | { kind: 'array'; items: (string | null)[] }
  /** `nextval(…)`, `autoincrement()`: covered by the identity / auto-increment clause. */
  | { kind: 'sequence' }
  /** SQL written for the target engine itself: passed through unchanged. */
  | { kind: 'expression'; sql: string }
  | { kind: 'unknown'; text: string; reason?: string };

/** Current-timestamp spellings (lower case, spaces and a trailing `()` / `(n)` removed). */
const NOW = words(`now current_timestamp localtimestamp getdate getutcdate sysdatetime sysutcdatetime sysdatetimeoffset
  utc_timestamp clock_timestamp statement_timestamp transaction_timestamp datetime('now') datetime('now','localtime')
  func.now sa.func.now sqlalchemy.func.now fn.now knex.fn.now sequelize.fn('now') sequelize.now datatypes.now
  sequelize.literal('current_timestamp') timezone.now django.utils.timezone.now datetime.now datetime.utcnow
  datetime.datetime.now datetime.datetime.utcnow datetime.today date.now newdate time.now datetime.utc_now instant.now
  localdatetime.now offsetdatetime.now zoneddatetime.now datetime.utcnow datetimeoffset.utcnow datetimeoffset.now
  dbfunctions.now carbon::now current_timestamp()`);
const TODAY = words(`current_date curdate date.today datetime.date.today localdate.now dateonly.fromdatetime`);
const NOW_TIME = words(`current_time curtime localtime localtime.now`);
const UUID = words(`gen_random_uuid uuid_generate_v4 uuid_generate_v1 uuid_generate_v1mc uuid_generate_v7 uuidv7 uuidv4 uuid
  uuid4 uuid.uuid4 uuid.uuid1 uuid_v4 newid newsequentialid uuid.randomuuid randomuuid crypto.randomuuid datatypes.uuidv4
  datatypes.uuidv1 sequelize.uuidv4 sequelize.uuidv1 guid.newguid uuid.new_v4 uuid.new uuid.newv4 str::uuid`);
/** Values the ORM generates in the application: no database default exists for them. */
const APP_GENERATED = words(`cuid cuid2 nanoid ulid objectid auto`);

function stripCall(s: string): string {
  return s.replace(/\(\s*\d*\s*\)$/, '');
}

/** `((0))` → `0` (SQL Server stores defaults wrapped in parentheses). */
function stripParens(s: string): string {
  let out = s.trim();
  while (out.startsWith('(') && out.endsWith(')') && closingParen(out, 0) === out.length - 1) out = out.slice(1, -1).trim();
  return out;
}

function closingParen(s: string, open: number): number {
  let depth = 0;
  let quote = '';
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Quotes and parentheses balanced, no statement separator: safe to pass through as one expression. */
function balanced(s: string): boolean {
  let depth = 0;
  let quote = '';
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth < 0) return false;
    else if (c === ';') return false;
  }
  return depth === 0 && !quote && !s.includes('--') && !s.includes('/*');
}

/** Removes trailing PostgreSQL casts at the top level: `'active'::user_status` → `'active'`. */
function stripCasts(s: string): string {
  let out = s;
  for (;;) {
    const at = topLevelCast(out);
    if (at < 0) return out;
    out = stripParens(out.slice(0, at));
  }
}

function topLevelCast(s: string): number {
  let depth = 0;
  let quote = '';
  let last = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ':' && s[i + 1] === ':' && depth === 0) last = i;
  }
  return last;
}

/** SQL written inside an ORM wrapper: Prisma `dbgenerated("…")`, `sql\`…\``, `text('…')`, `literal('…')`, TypeORM `() => "…"`. */
function unwrapSql(s: string): string | undefined {
  const m =
    /^(?:dbgenerated|(?:sa\.|sqlalchemy\.)?text|(?:sequelize\.)?literal|knex\.raw|db\.raw|raw)\s*\(\s*(["'`])([\s\S]*)\1\s*\)$/i.exec(s) ??
    /^\(\s*\)\s*=>\s*(["'`])([\s\S]*)\1$/.exec(s) ??
    /^sql\s*(`)([\s\S]*)`$/.exec(s);
  return m && !m[2].includes('${') ? m[2] : undefined;
}

const STRING_KINDS = new Set(['string', 'text', 'char', 'enum', 'uuid', 'unknown']);
const INTEGER_KINDS = new Set(['smallint', 'integer', 'bigint']);
const NUMBER_KINDS = new Set(['smallint', 'integer', 'bigint', 'float', 'double', 'decimal']);
const TIME_KINDS = new Set(['date', 'time', 'datetime', 'timestamptz', 'string', 'text', 'char', 'unknown']);

export interface DefaultContext {
  /** The default was written in SQL for the target engine (SQL DDL of that engine, or a live catalog). */
  native: boolean;
  /** Wrapped SQL (`dbgenerated("…")`) is SQL of the entity's engine: passed through when it is the target's. */
  sameEngine: boolean;
  /** Values of the column's enum, when it uses one. */
  enumValues?: readonly string[];
}

/** Recognises a default as written by any source technology. */
export function parseDefault(raw: string, t: LogicalType, ctx: DefaultContext): DefaultValue {
  let s = raw.trim();
  if (!s) return STRING_KINDS.has(t.kind) && t.kind !== 'unknown' && !ctx.native ? { kind: 'string', value: '' } : { kind: 'none' };

  const wrapped = unwrapSql(s);
  if (wrapped !== undefined) return parseDefault(wrapped, t, { ...ctx, native: ctx.sameEngine });

  s = stripCasts(stripParens(s));
  const key = s.toLowerCase().replace(/\s+/g, '');
  const call = stripCall(key);

  if (/^(?:null|none|nil|undefined)$/.test(key)) return { kind: 'none' };
  if (t.array) {
    const items = arrayDefaultItems(s, call);
    if (items) return { kind: 'array', items };
  }
  if (/^nextval\(/.test(key) || /^(?:autoincrement|identity|serial|increment)$/.test(call)) return { kind: 'sequence' };
  if (NOW.has(call) || NOW.has(key)) return { kind: 'now' };
  if (TODAY.has(call)) return { kind: 'now', part: 'date' };
  if (NOW_TIME.has(call)) return { kind: 'now', part: 'time' };
  if (UUID.has(call)) return { kind: 'uuid' };
  if (APP_GENERATED.has(call) && call !== key) return { kind: 'unknown', text: raw.trim(), reason: 'generated by the application' };

  if (/^(?:true|false)$/.test(key)) return { kind: 'boolean', value: key === 'true' };
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/.test(key)) return { kind: 'number', value: s };
  if (t.kind === 'boolean' && /^b'[01]'$/.test(key)) return { kind: 'boolean', value: key === "b'1'" };

  const single = /^[NnEe]?'((?:[^']|'')*)'$/.exec(s);
  if (single && !(s[0] === 'E' || s[0] === 'e' ? single[1].includes('\\') : false)) return { kind: 'string', value: single[1].replace(/''/g, "'") };
  const double = /^"((?:[^"\\]|\\.)*)"$/.exec(s);
  if (double) {
    try {
      return { kind: 'string', value: JSON.parse(s) as string };
    } catch {
      return { kind: 'string', value: double[1] };
    }
  }
  const backtick = /^`([^`$\\]*)`$/.exec(s);
  if (backtick) return { kind: 'string', value: backtick[1] };

  if (t.kind === 'json') {
    if (/^(?:dict|object|map|hash|\{\})$/.test(call) || s === '{}') return { kind: 'string', value: '{}' };
    if (/^(?:list|array|\[\])$/.test(call) || s === '[]') return { kind: 'string', value: '[]' };
    if (/^[[{]/.test(s)) {
      try {
        return { kind: 'string', value: JSON.stringify(JSON.parse(s)) };
      } catch {
        // not JSON: fall through
      }
    }
  }

  if (ctx.enumValues?.length) {
    const bare = s.replace(/^:/, '').split(/::|\./).pop() ?? s;
    const hit = ctx.enumValues.find((v) => v === bare) ?? ctx.enumValues.find((v) => v.toLowerCase() === bare.toLowerCase());
    if (hit !== undefined) return { kind: 'string', value: hit };
  }

  // ORMs store string defaults without their quotes (`default: "draft"` → `draft`).
  if (!ctx.native && STRING_KINDS.has(t.kind) && t.kind !== 'uuid' && /^[\w .@/:+-]+$/.test(s) && !/\w\(/.test(s)) {
    return { kind: 'string', value: s };
  }
  if (ctx.native && balanced(s)) return { kind: 'expression', sql: s };
  return { kind: 'unknown', text: raw.trim() };
}

/**
 * Elements of a list default: PostgreSQL `'{}'` / `'{a,"b c",NULL}'` / `ARRAY['a']`, JSON `[]` /
 * `["a", 1]` (Prisma, Rails), `list` / `[]` factories (Django, SQLAlchemy). Undefined when not a list.
 */
function arrayDefaultItems(s: string, call: string): (string | null)[] | undefined {
  if (/^(?:list|array|set|tuple|\[\]|\{\}|array\[\])$/.test(call)) return [];
  const pg = /^[Ee]?'(\{[\s\S]*\})'$/.exec(s);
  if (pg) return pgArrayItems(pg[1].replace(/''/g, "'"));
  if (/^\[[\s\S]*\]$/.test(s)) {
    try {
      const parsed: unknown = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.every((x) => x === null || ['string', 'number', 'boolean'].includes(typeof x))) {
        return parsed.map((x) => (x === null ? null : String(x)));
      }
    } catch {
      // not JSON
    }
    return undefined;
  }
  const ctor = /^array\s*\[([\s\S]*)\]$/i.exec(s);
  if (ctor) {
    const out: (string | null)[] = [];
    for (const part of ctor[1].split(',').map((p) => stripCasts(p.trim())).filter(Boolean)) {
      const q = /^'((?:[^']|'')*)'$/.exec(part);
      if (q) out.push(q[1].replace(/''/g, "'"));
      else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(part) || /^(?:true|false)$/i.test(part)) out.push(part);
      else if (/^null$/i.test(part)) out.push(null);
      else return undefined;
    }
    return out;
  }
  return undefined;
}

/** Elements of a one-dimensional PostgreSQL array literal (`{a,"b,c",NULL}`); undefined for nested or malformed ones. */
function pgArrayItems(literal: string): (string | null)[] | undefined {
  const inner = literal.slice(1, -1).trim();
  if (!inner) return [];
  const out: (string | null)[] = [];
  let i = 0;
  while (i <= inner.length) {
    while (inner[i] === ' ') i++;
    if (inner[i] === '"') {
      let v = '';
      for (i++; i < inner.length && inner[i] !== '"'; i++) v += inner[i] === '\\' ? inner[++i] : inner[i];
      if (inner[i] !== '"') return undefined;
      out.push(v);
      i++;
      while (inner[i] === ' ') i++;
    } else {
      const end = inner.indexOf(',', i);
      const v = (end < 0 ? inner.slice(i) : inner.slice(i, end)).trim();
      if (/[{}"]/.test(v)) return undefined;
      out.push(/^null$/i.test(v) ? null : v);
      i = end < 0 ? inner.length : end;
    }
    if (i >= inner.length) break;
    if (inner[i] !== ',') return undefined;
    i++;
  }
  return out;
}

/** Element of a PostgreSQL array literal, quoted when needed. */
function pgArrayElement(v: string | null): string {
  if (v === null) return 'NULL';
  return /^[^\s{}",\\]+$/.test(v) && v.toUpperCase() !== 'NULL' ? v : `"${v.replace(/[\\"]/g, '\\$&')}"`;
}

export interface RenderedDefault {
  /** The expression to write after `DEFAULT`, when there is one. */
  sql?: string;
  /** Why a default of the source was not written. */
  note?: string;
}

/** Kinds that MySQL only accepts an expression default for (`DEFAULT ('{}')`, MySQL 8.0.13+). */
function mysqlNeedsParens(t: LogicalType): boolean {
  return t.array || t.kind === 'json' || t.kind === 'text' || t.kind === 'binary' || t.kind === 'unknown';
}

/** Writes a recognised default for `dialect`, or explains why it cannot. */
export function renderDefault(v: DefaultValue, t: LogicalType, dialect: SqlDialect): RenderedDefault {
  const my = dialect === 'mysql';
  const wrap = (sql: string): RenderedDefault => ({ sql: my && mysqlNeedsParens(t) ? `(${sql})` : sql });
  const bool = (b: boolean): RenderedDefault =>
    t.kind === 'boolean' && (dialect === 'postgresql' || my) ? { sql: b ? 'true' : 'false' } : { sql: b ? '1' : '0' };
  switch (v.kind) {
    case 'none':
      return {};
    case 'array': {
      if (!t.array) return { note: 'list default on a column that is not a list' };
      // PostgreSQL has native arrays; the other dialects store lists as JSON text (sqlType).
      if (dialect === 'postgresql') return { sql: sqlLiteral(`{${v.items.map(pgArrayElement).join(',')}}`, dialect) };
      const element = (x: string | null): unknown => {
        if (x === null) return null;
        if (NUMBER_KINDS.has(t.kind) && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(x)) return Number(x);
        if (t.kind === 'boolean' && /^(?:t|true|f|false)$/i.test(x)) return /^t/i.test(x);
        return x;
      };
      return wrap(sqlLiteral(JSON.stringify(v.items.map(element)), dialect));
    }
    case 'sequence':
      return t.autoIncrement ? {} : { note: 'sequence default not translated' };
    case 'string': {
      if (t.kind === 'boolean') {
        if (/^(?:true|t|1|yes|y|on)$/i.test(v.value)) return bool(true);
        if (/^(?:false|f|0|no|n|off)$/i.test(v.value)) return bool(false);
        return { note: `default '${v.value}' is not a boolean` };
      }
      if (NUMBER_KINDS.has(t.kind) && !t.array) {
        return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.value.trim()) ? { sql: v.value.trim() } : { note: `default '${v.value}' is not a number` };
      }
      return wrap(sqlLiteral(v.value, dialect));
    }
    case 'number':
      if (t.kind === 'boolean' && (v.value === '0' || v.value === '1')) return bool(v.value === '1');
      return wrap(v.value);
    case 'boolean':
      if (t.kind === 'boolean' || NUMBER_KINDS.has(t.kind)) return bool(v.value);
      return { note: `boolean default ${v.value} on a ${t.kind} column` };
    case 'now': {
      if (!TIME_KINDS.has(t.kind) || t.array) return { note: `current-time default on a ${t.kind} column` };
      const part = v.part ?? (t.kind === 'date' ? 'date' : t.kind === 'time' ? 'time' : undefined);
      switch (dialect) {
        case 'postgresql':
          return { sql: part === 'date' ? 'CURRENT_DATE' : part === 'time' ? 'CURRENT_TIME' : 'now()' };
        case 'mysql':
          if (part === 'date') return { sql: '(CURRENT_DATE)' };
          if (part === 'time') return { sql: '(CURRENT_TIME)' };
          return { sql: t.kind === 'datetime' || t.kind === 'timestamptz' ? 'CURRENT_TIMESTAMP' : '(CURRENT_TIMESTAMP)' };
        case 'sqlite':
          return { sql: part === 'date' ? 'CURRENT_DATE' : part === 'time' ? 'CURRENT_TIME' : 'CURRENT_TIMESTAMP' };
        case 'sqlserver':
          if (part === 'date') return { sql: 'CONVERT(date, SYSDATETIME())' };
          if (part === 'time') return { sql: 'CONVERT(time, SYSDATETIME())' };
          return { sql: t.kind === 'timestamptz' ? 'SYSDATETIMEOFFSET()' : 'SYSDATETIME()' };
      }
      break;
    }
    case 'uuid':
      if (t.array || !(t.kind === 'uuid' || t.kind === 'string' || t.kind === 'char' || t.kind === 'text' || (my && t.kind === 'binary'))) {
        return { note: `uuid default on a ${t.kind} column` };
      }
      switch (dialect) {
        case 'postgresql':
          return { sql: 'gen_random_uuid()' };
        case 'mysql':
          return { sql: t.kind === 'binary' ? '(UUID_TO_BIN(UUID()))' : '(UUID())' };
        case 'sqlserver':
          return { sql: 'NEWID()' };
        case 'sqlite':
          return { note: 'SQLite has no UUID function: generate the value in the application' };
      }
      break;
    case 'expression':
      // SQLite only accepts literals, CURRENT_* keywords and parenthesised expressions after DEFAULT.
      if (dialect === 'sqlite' && !/^(?:\(.*\)|'.*'|[+-]?[\d.]+|current_(?:timestamp|date|time)|null|true|false)$/is.test(v.sql)) {
        return { sql: `(${v.sql})` };
      }
      return { sql: v.sql };
    case 'unknown':
      return { note: `default ${v.text} not translated${v.reason ? ` (${v.reason})` : ''}` };
  }
  return {};
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Relations
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Relations that become FOREIGN KEY constraints: declared or ORM foreign keys (not guesses, not many-to-many). */
export function isConstraintRelation(r: Relation): boolean {
  return (r.kind === 'foreign-key' || r.kind === 'orm') && r.cardinality !== 'many-to-many' && r.fromColumns.length > 0;
}

/**
 * The constraint name written in the source. ORM relation names (Prisma `@relation("PostAuthor")`) name
 * the association, not the constraint, so only declared database foreign keys count.
 */
export function declaredFkName(r: Relation): string | undefined {
  return r.kind === 'foreign-key' && r.name?.trim() ? r.name.trim() : undefined;
}

const FK_ACTIONS: Readonly<Record<string, string>> = {
  cascade: 'CASCADE',
  setnull: 'SET NULL',
  nullify: 'SET NULL',
  restrict: 'RESTRICT',
  protect: 'RESTRICT',
  noaction: 'NO ACTION',
  donothing: 'NO ACTION',
  setdefault: 'SET DEFAULT',
};

/** `ON DELETE` / `ON UPDATE` action for the dialect (`Cascade`, `SET_NULL`, `:nullify`, `models.PROTECT`…), or undefined. */
export function fkAction(action: string | undefined, dialect: SqlDialect): string | undefined {
  if (!action) return undefined;
  const key = (action.split(/[.:]/).pop() ?? action).toLowerCase().replace(/[\s_-]+/g, '');
  const sql = FK_ACTIONS[key];
  if (sql === 'RESTRICT' && dialect === 'sqlserver') return 'NO ACTION';
  return sql;
}

/** `posts(author_id) -> users(id)`, for comments and warnings. */
export function relationText(r: Relation, nameOf: (id: string) => string): string {
  const to = r.toColumns.length ? `(${r.toColumns.join(', ')})` : '';
  return `${nameOf(r.from)}(${r.fromColumns.join(', ')}) -> ${nameOf(r.to)}${to}`;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SqlWriter
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface ColumnSqlOptions {
  /** Write `PRIMARY KEY` on the column (single-column key). */
  primaryKey?: boolean;
  /** Write `UNIQUE` on the column. */
  unique?: boolean;
  /** The column is part of a key or index: MySQL and SQL Server cannot index unbounded text. */
  keyed?: boolean;
  /** MySQL: write the column comment inline. */
  comment?: boolean;
  /** SQLite / SQL Server: write a CHECK constraint listing the enum values. Default true. */
  check?: boolean;
}

export interface ColumnSql {
  sql: string;
  /** Things that could not be translated, to write as `--` comments. */
  notes: string[];
}

export interface CreateTableOptions {
  ifNotExists?: boolean;
  comments?: boolean;
  /** Foreign keys written inside the CREATE TABLE. */
  foreignKeys?: readonly Relation[];
  /** MySQL: indexes written inside the CREATE TABLE (`KEY name (…)`). */
  inlineIndexes?: readonly IndexDef[];
  /** Create the table under another name (SQLite table rebuild). */
  name?: string;
  /** Foreign keys to tables defined outside the workspace are written by name (see `foreignKeySql`). */
  externalTargets?: boolean;
}

const MYSQL_NUMERIC = /^(?:tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|dec|fixed|float|double|double precision|real)(?:\(\s*\d+\s*(?:,\s*\d+\s*)?\))?(?: (?:unsigned|signed|zerofill))*$/;
const MYSQL_SIZED = /^(?:tinytext|text|mediumtext|longtext|tinyblob|blob|mediumblob|longblob|year)$|^binary\(\s*\d+\s*\)$|^(?:datetime|timestamp|time)(?:\(\s*[0-6]\s*\))?$/;

/**
 * The column's own MySQL spelling, for a MySQL column written as MySQL again: sizes and flags the
 * neutral type does not carry (`mediumtext`, `int unsigned`, `datetime(3)`, `binary(16)`, `year`,
 * `SET(…)`). Undefined when the spelling is not one of those.
 */
export function mysqlNativeType(raw: string, t: LogicalType): string | undefined {
  const s = raw.trim().replace(/\s+/g, ' ');
  if (t.kind === 'enum') return t.array && /^set\s*\((?:\s*'(?:[^'\\]|''|\\.)*'\s*,?)+\)$/i.test(s) ? s : undefined;
  if (t.array) return undefined;
  const lower = s.toLowerCase();
  if (MYSQL_NUMERIC.test(lower)) return INTEGER_KINDS.has(t.kind) || NUMBER_KINDS.has(t.kind) ? lower : undefined;
  return MYSQL_SIZED.test(lower) ? lower : undefined;
}

/** Writes SQL for one model in one dialect. */
export class SqlWriter {
  private readonly entityById: Map<string, Entity>;
  private readonly enumById: Map<string, EnumDef>;
  private readonly names = new Map<string, { schema?: string; name: string }>();

  constructor(
    readonly model: SchemaModel,
    readonly dialect: SqlDialect,
  ) {
    this.entityById = new Map(model.entities.map((e) => [e.id, e]));
    this.enumById = new Map(model.enums.map((e) => [e.id, e]));
    // SQLite has no schemas: tables are created by name only, with the schema as prefix on a clash.
    const count = new Map<string, number>();
    for (const e of model.entities) count.set(e.name.toLowerCase(), (count.get(e.name.toLowerCase()) ?? 0) + 1);
    for (const e of model.entities) {
      const schema = normalizeSchema(e.schema);
      if (dialect !== 'sqlite') this.names.set(e.id, { schema, name: e.name });
      else this.names.set(e.id, { name: schema && (count.get(e.name.toLowerCase()) ?? 0) > 1 ? `${schema}_${e.name}` : e.name });
    }
  }

  entity(id: string): Entity | undefined {
    return this.entityById.get(id);
  }

  enumDef(id: string | undefined): EnumDef | undefined {
    return id ? this.enumById.get(id) : undefined;
  }

  ident(name: string): string {
    return quoteIdent(name, this.dialect);
  }

  literal(value: string): string {
    return sqlLiteral(value, this.dialect);
  }

  /** Schema the table is created in (undefined for the default schema, and always for SQLite). */
  schemaOf(e: Entity): string | undefined {
    return this.names.get(e.id)?.schema;
  }

  /** Table name without schema and quotes, as used inside generated constraint and index names. */
  bareName(e: Entity): string {
    return this.names.get(e.id)?.name ?? e.name;
  }

  /** Quoted, schema-qualified table name. */
  table(e: Entity | string): string {
    const entity = typeof e === 'string' ? this.entityById.get(e) : e;
    if (!entity) return this.ident(String(e));
    const n = this.names.get(entity.id) ?? { name: entity.name };
    return n.schema ? `${this.ident(n.schema)}.${this.ident(n.name)}` : this.ident(n.name);
  }

  /** `N'dbo.users'` style literal of a table name, for SQL Server catalog functions such as OBJECT_ID. */
  tableLiteral(e: Entity): string {
    return sqlLiteral(this.table(e), this.dialect);
  }

  /** PostgreSQL enum type name (quoted, schema-qualified). */
  enumTypeName(en: EnumDef): string {
    const schema = normalizeSchema(en.schema);
    return schema ? `${this.ident(schema)}.${this.ident(en.name)}` : this.ident(en.name);
  }

  logical(e: Entity, c: Column): LogicalType {
    return logicalType(c, { model: this.model, sources: e.sources, engine: e.engine });
  }

  /** Defaults and unknown types of this entity are SQL written for the target engine (SQL DDL or a live catalog). */
  isNative(e: Entity): boolean {
    return this.sameEngine(e) && e.sources.every((s) => s === 'sql');
  }

  private sameEngine(e: Entity): boolean {
    return dialectForEngine(e.engine) === this.dialect;
  }

  primaryKey(e: Entity): Column[] {
    return e.columns.filter((c) => c.primaryKey);
  }

  findColumn(e: Entity, name: string): Column | undefined {
    const n = name.toLowerCase();
    return e.columns.find((c) => c.name.toLowerCase() === n);
  }

  /** Lower-case names of the columns used by keys, unique constraints, indexes and foreign keys of `e`. */
  keyedColumns(e: Entity): Set<string> {
    const out = new Set<string>();
    for (const c of e.columns) if (c.primaryKey || c.unique) out.add(c.name.toLowerCase());
    for (const i of e.indexes) for (const c of i.columns) out.add(c.toLowerCase());
    for (const r of this.model.relations) {
      if (!isConstraintRelation(r)) continue;
      if (r.from === e.id) for (const c of r.fromColumns) out.add(c.toLowerCase());
      if (r.to === e.id) for (const c of r.toColumns) out.add(c.toLowerCase());
    }
    return out;
  }

  /** Column type in the dialect, with what could not be translated. */
  columnType(e: Entity, c: Column, keyed = false): { sql: string; type: LogicalType; notes: string[] } {
    const t = this.logical(e, c);
    const notes: string[] = [];
    const d = this.dialect;
    let sql: string;
    if (t.kind === 'enum') {
      const en = this.enumDef(t.enumId);
      if (d === 'postgresql' && en) sql = sqlType(t, d, { enumName: this.enumTypeName(en) });
      else if (d === 'mysql' && en) sql = sqlType(t, d, { enumValues: en.values });
      else sql = sqlType(t, d);
    } else if (t.kind === 'unknown') {
      const raw = c.type.trim();
      if (raw && this.isNative(e) && /^[A-Za-z][\w ]*(?:\([\w\s,]*\))?(?:\[\])?$/.test(raw)) sql = raw;
      else {
        sql = sqlType(t, d);
        if (raw) notes.push(`${c.name}: type ${raw} has no ${SQL_DIALECT_LABELS[d]} equivalent, written as ${this.keyedType(sql, keyed)}`);
      }
    } else sql = sqlType(t, d);
    // MySQL to MySQL: keep what the neutral type cannot carry (mediumtext, unsigned, datetime(3), SET…).
    if (d === 'mysql' && t.kind !== 'unknown' && this.isNative(e)) sql = mysqlNativeType(c.type, t) ?? sql;

    return { sql: this.keyedType(sql, keyed), type: t, notes };
  }

  /** Key and index columns need a bounded type: MySQL cannot index text/blob, SQL Server caps keys at 900 bytes. */
  private keyedType(sql: string, keyed: boolean | undefined): string {
    if (!keyed) return sql;
    const d = this.dialect;
    if (d === 'mysql' && /^(?:tiny|medium|long)?text$|^json$/.test(sql)) return 'varchar(255)';
    if (d === 'mysql' && /^(?:tiny|medium|long)?blob$/.test(sql)) return 'varbinary(255)';
    if (d === 'sqlserver' && sql === 'nvarchar(max)') return 'nvarchar(450)';
    if (d === 'sqlserver' && sql === 'varbinary(max)') return 'varbinary(900)';
    return sql;
  }

  /** The auto-increment clause that follows the type (`GENERATED BY DEFAULT AS IDENTITY`, `AUTO_INCREMENT`, `IDENTITY(1,1)`). */
  identityClause(t: LogicalType): string {
    if (!t.autoIncrement || !INTEGER_KINDS.has(t.kind)) return '';
    const full = identityColumnSql(t, this.dialect);
    const base = sqlType({ ...t, array: false }, this.dialect);
    return full.startsWith(base) ? full.slice(base.length).trim() : '';
  }

  /** Recognised default of a column. */
  defaultValue(e: Entity, c: Column, t: LogicalType): DefaultValue {
    if (c.default === undefined) return t.kind === 'uuid' && c.generated && !t.array ? { kind: 'uuid' } : { kind: 'none' };
    return parseDefault(c.default, t, { native: this.isNative(e), sameEngine: this.sameEngine(e), enumValues: this.enumDef(t.enumId)?.values });
  }

  defaultSql(e: Entity, c: Column, t: LogicalType = this.logical(e, c)): RenderedDefault {
    return renderDefault(this.defaultValue(e, c, t), t, this.dialect);
  }

  /** `CHECK (status IN ('a', 'b'))` for enum columns in dialects without enum types. */
  enumCheck(c: Column, t: LogicalType): string | undefined {
    if (t.kind !== 'enum' || t.array || (this.dialect !== 'sqlite' && this.dialect !== 'sqlserver')) return undefined;
    const values = this.enumDef(t.enumId)?.values;
    if (!values?.length) return undefined;
    return `CHECK (${this.ident(c.name)} IN (${values.map((v) => this.literal(v)).join(', ')}))`;
  }

  /** Full column definition for CREATE TABLE / ADD COLUMN / MODIFY COLUMN. */
  columnSql(e: Entity, c: Column, options: ColumnSqlOptions = {}): ColumnSql {
    const d = this.dialect;
    const { sql: type, type: t, notes } = this.columnType(e, c, options.keyed);
    const identity = this.identityClause(t);
    const sqliteAuto = d === 'sqlite' && t.autoIncrement && INTEGER_KINDS.has(t.kind) && !t.array;
    if (sqliteAuto && !options.primaryKey) notes.push(`${c.name}: SQLite only auto-increments a single-column INTEGER PRIMARY KEY`);
    const parts = [this.ident(c.name), type];
    if (identity && d !== 'mysql') parts.push(identity);
    if (!c.nullable || c.primaryKey) parts.push('NOT NULL');
    if (!identity && !(sqliteAuto && options.primaryKey)) {
      const def = this.defaultSql(e, c, t);
      // MySQL wants the column's fractional seconds on its current-time default: datetime(3) DEFAULT CURRENT_TIMESTAMP(3).
      const fsp = d === 'mysql' && def.sql === 'CURRENT_TIMESTAMP' ? /^(?:datetime|timestamp)\((\d)\)$/.exec(type)?.[1] : undefined;
      if (def.sql) parts.push(`DEFAULT ${fsp ? `CURRENT_TIMESTAMP(${fsp})` : def.sql}`);
      else if (def.note) notes.push(`${c.name}: ${def.note}`);
    }
    if (identity && d === 'mysql') parts.push(identity);
    if (options.primaryKey) parts.push(sqliteAuto ? 'PRIMARY KEY AUTOINCREMENT' : 'PRIMARY KEY');
    if (options.unique) parts.push('UNIQUE');
    if (options.check !== false) {
      const check = this.enumCheck(c, t);
      if (check) parts.push(check);
    }
    if (options.comment && d === 'mysql' && c.comment?.trim()) parts.push(`COMMENT ${this.literal(c.comment.trim().slice(0, 1024))}`);
    return { sql: parts.join(' '), notes };
  }

  /** Unique index on exactly this one column (case-insensitive). */
  private hasUniqueIndexOn(e: Entity, column: string): boolean {
    const n = column.toLowerCase();
    return e.indexes.some((i) => i.unique && i.columns.length === 1 && i.columns[0].toLowerCase() === n);
  }

  /** The column carries its own UNIQUE constraint (not the primary key, not already a unique index). */
  inlineUnique(e: Entity, c: Column): boolean {
    return c.unique && !c.primaryKey && !this.hasUniqueIndexOn(e, c.name);
  }

  /** Name of the constraint / index: as declared, else the convention used by DBNext and PostgreSQL (`users_email_idx`). */
  indexName(e: Entity, i: IndexDef): string {
    return i.name?.trim() || fitName(`${this.bareName(e)}_${i.columns.join('_')}_${i.unique ? 'key' : 'idx'}`, this.dialect);
  }

  /** Indexes worth creating: known columns, not the primary key, one per column list. */
  usableIndexes(e: Entity): { index: IndexDef; skip?: string }[] {
    const pk = this.primaryKey(e).map((c) => c.name.toLowerCase()).join(',');
    const seen = new Set<string>();
    const out: { index: IndexDef; skip?: string }[] = [];
    for (const i of e.indexes) {
      if (!i.columns.length) continue;
      const cols = i.columns.map((c) => c.toLowerCase()).join(',');
      const sig = `${i.unique ? 'u' : ''}(${cols})`;
      if (seen.has(sig) || (i.unique && cols === pk)) continue;
      seen.add(sig);
      const missing = i.columns.filter((c) => !this.findColumn(e, c));
      out.push(missing.length ? { index: i, skip: `unknown column ${missing.join(', ')}` } : { index: i });
    }
    return out;
  }

  indexColumns(e: Entity, i: IndexDef): string {
    return i.columns.map((c) => this.ident(this.findColumn(e, c)?.name ?? c)).join(', ');
  }

  createIndexSql(e: Entity, i: IndexDef, ifNotExists = false, name = this.indexName(e, i)): string {
    const unique = i.unique ? 'UNIQUE ' : '';
    const on = `${this.table(e)} (${this.indexColumns(e, i)})`;
    if (this.dialect === 'sqlserver') {
      const stmt = `CREATE ${unique}INDEX ${this.ident(name)} ON ${on};`;
      return ifNotExists ? `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = ${this.literal(name)} AND object_id = OBJECT_ID(${this.tableLiteral(e)}))\n  ${stmt}` : stmt;
    }
    const ine = ifNotExists && this.dialect !== 'mysql' ? 'IF NOT EXISTS ' : '';
    return `CREATE ${unique}INDEX ${ine}${this.ident(name)} ON ${on};`;
  }

  /** MySQL index written inside CREATE TABLE. */
  inlineIndexSql(e: Entity, i: IndexDef): string {
    return `${i.unique ? 'UNIQUE KEY' : 'KEY'} ${this.ident(this.indexName(e, i))} (${this.indexColumns(e, i)})`;
  }

  /**
   * `[CONSTRAINT name] FOREIGN KEY (…) REFERENCES …`, or the reason it cannot be written: unknown
   * columns, or referenced columns that are not a primary key / unique (every engine rejects those).
   */
  foreignKeySql(r: Relation, options: { externalTargets?: boolean } = {}): { sql?: string; reason?: string; note?: string } {
    const from = this.entity(r.from);
    const to = this.entity(r.to);
    if (!from || !to) return { reason: 'unknown table' };
    const fromCols = r.fromColumns.map((c) => this.findColumn(from, c));
    if (fromCols.some((c) => !c)) return { reason: `unknown column in ${from.name}(${r.fromColumns.join(', ')})` };
    let target: string;
    if (to.external && options.externalTargets) {
      // A table defined outside the workspace: referenced by name, its keys are not known.
      const toNames = r.toColumns.length ? r.toColumns : this.primaryKey(to).map((c) => c.name);
      if (toNames.length && toNames.length !== fromCols.length) return { reason: 'column counts differ' };
      if (!toNames.length && this.dialect === 'mysql') return { reason: `the referenced columns of ${to.name} are unknown` };
      target = `${this.table(to)}${toNames.length ? ` (${toNames.map((c) => this.ident(c)).join(', ')})` : ''}`;
    } else {
      const toNames = r.toColumns.length ? r.toColumns : this.primaryKey(to).map((c) => c.name);
      const toCols = toNames.map((c) => this.findColumn(to, c));
      if (!toCols.length || toCols.some((c) => !c)) return { reason: `unknown referenced column in ${to.name}` };
      if (toCols.length !== fromCols.length) return { reason: 'column counts differ' };
      if (!this.isKey(to, toCols as Column[])) return { reason: `${to.name}(${toNames.join(', ')}) is not a primary key or unique` };
      target = `${this.table(to)} (${toCols.map((c) => this.ident(c!.name)).join(', ')})`;
    }
    const name = declaredFkName(r);
    let sql = `${name ? `CONSTRAINT ${this.ident(name)} ` : ''}FOREIGN KEY (${fromCols.map((c) => this.ident(c!.name)).join(', ')}) REFERENCES ${target}`;
    let { onDelete, onUpdate } = this.fkActions(r);
    let note: string | undefined;
    // SQL Server refuses cascading actions on a self reference (error 1785, "may cause cycles").
    const cascades = (a: string | undefined) => a === 'CASCADE' || a === 'SET NULL' || a === 'SET DEFAULT';
    if (this.dialect === 'sqlserver' && from === to && (cascades(onDelete) || cascades(onUpdate))) {
      note = `${from.name}(${r.fromColumns.join(', ')}): SQL Server does not allow ${[onDelete && `ON DELETE ${onDelete}`, onUpdate && `ON UPDATE ${onUpdate}`].filter(Boolean).join(' / ')} on a self reference; handle it in a trigger or the application`;
      onDelete = cascades(onDelete) ? undefined : onDelete;
      onUpdate = cascades(onUpdate) ? undefined : onUpdate;
    }
    if (onDelete && !(this.dialect === 'mysql' && onDelete === 'SET DEFAULT')) sql += ` ON DELETE ${onDelete}`;
    if (onUpdate && !(this.dialect === 'mysql' && onUpdate === 'SET DEFAULT')) sql += ` ON UPDATE ${onUpdate}`;
    return { sql, note };
  }

  /**
   * `ON DELETE` / `ON UPDATE` actions of a foreign key in this dialect, as the database has them: a
   * Prisma relation without `onDelete` / `onUpdate` gets Prisma's defaults (SET NULL when optional,
   * else RESTRICT; CASCADE on update), the same rule the code generators follow (`relationActions`).
   */
  fkActions(r: Relation): { onDelete?: string; onUpdate?: string } {
    const from = this.entity(r.from);
    const optional = !!from && r.fromColumns.some((n) => this.findColumn(from, n)?.nullable);
    const implicit = relationActions(r, optional);
    return {
      onDelete: fkAction(r.onDelete, this.dialect) ?? fkAction(implicit.onDelete, this.dialect),
      onUpdate: fkAction(r.onUpdate, this.dialect) ?? fkAction(implicit.onUpdate, this.dialect),
    };
  }

  /** The columns are the primary key, a unique column, or a unique index of `e`. */
  isKey(e: Entity, cols: readonly Column[]): boolean {
    const set = cols.map((c) => c.name.toLowerCase()).sort().join(',');
    const pk = this.primaryKey(e).map((c) => c.name.toLowerCase()).sort().join(',');
    if (set === pk) return true;
    if (cols.length === 1 && cols[0].unique) return true;
    return e.indexes.some((i) => i.unique && i.columns.map((c) => c.toLowerCase()).sort().join(',') === set);
  }

  /** `ALTER TABLE … ADD [CONSTRAINT …] FOREIGN KEY …;` */
  addForeignKeySql(r: Relation): { sql?: string; reason?: string; note?: string } {
    const fk = this.foreignKeySql(r);
    const from = this.entity(r.from);
    if (!fk.sql || !from) return fk;
    return { sql: `${fk.note ? `-- ${commentText(fk.note)}\n` : ''}ALTER TABLE ${this.table(from)} ADD ${fk.sql};`, note: fk.note };
  }

  /**
   * CREATE TABLE (plus PostgreSQL COMMENT ON statements). Primary keys of one column are written on
   * the column, composite ones as a table constraint.
   */
  createTableSql(e: Entity, options: CreateTableOptions = {}): string[] {
    const d = this.dialect;
    const comments = options.comments !== false;
    const pk = this.primaryKey(e);
    const keyed = this.keyedColumns(e);
    const lines: { sql: string; pre: string[] }[] = [];
    for (const c of e.columns) {
      const col = this.columnSql(e, c, {
        primaryKey: pk.length === 1 && pk[0] === c,
        unique: this.inlineUnique(e, c),
        keyed: keyed.has(c.name.toLowerCase()),
        comment: comments,
      });
      const pre = col.notes.map((n) => `-- ${commentText(n)}`);
      if (comments && c.comment?.trim() && d !== 'postgresql' && d !== 'mysql') pre.push(`-- ${commentText(c.comment)}`);
      lines.push({ sql: col.sql, pre });
    }
    if (pk.length > 1) lines.push({ sql: `PRIMARY KEY (${pk.map((c) => this.ident(c.name)).join(', ')})`, pre: [] });
    for (const i of options.inlineIndexes ?? []) lines.push({ sql: this.inlineIndexSql(e, i), pre: [] });
    for (const r of options.foreignKeys ?? []) {
      const fk = this.foreignKeySql(r, { externalTargets: options.externalTargets });
      if (fk.sql) lines.push({ sql: fk.sql, pre: fk.note ? [`-- ${commentText(fk.note)}`] : [] });
    }

    const name = options.name !== undefined ? this.ident(options.name) : this.table(e);
    const head =
      d === 'sqlserver'
        ? `${options.ifNotExists ? `IF OBJECT_ID(${this.literal(options.name ?? this.table(e))}, N'U') IS NULL\n` : ''}CREATE TABLE ${name} (`
        : `CREATE TABLE ${options.ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (`;
    const body: string[] = [];
    lines.forEach((l, i) => {
      for (const p of l.pre) body.push(`  ${p}`);
      body.push(`  ${l.sql}${i < lines.length - 1 ? ',' : ''}`);
    });
    const tableComment = comments && e.comment?.trim() ? e.comment.trim() : undefined;
    const tail = d === 'mysql' && tableComment ? `) COMMENT=${this.literal(tableComment.slice(0, 2048))};` : ');';
    const out: string[] = [];
    const pre = tableComment && d !== 'postgresql' && d !== 'mysql' ? `-- ${commentText(tableComment)}\n` : '';
    out.push(`${pre}${head}\n${body.join('\n')}\n${tail}`);
    if (comments && d === 'postgresql') out.push(...this.commentStatements(e, options.name));
    return out;
  }

  /** PostgreSQL `COMMENT ON TABLE / COLUMN` statements. */
  commentStatements(e: Entity, name?: string): string[] {
    if (this.dialect !== 'postgresql') return [];
    const table = name !== undefined ? this.ident(name) : this.table(e);
    const out: string[] = [];
    if (e.comment?.trim()) out.push(`COMMENT ON TABLE ${table} IS ${this.literal(e.comment.trim())};`);
    for (const c of e.columns) if (c.comment?.trim()) out.push(this.columnCommentSql(e, c, c.comment.trim(), name));
    return out;
  }

  columnCommentSql(e: Entity, c: Column, comment: string | undefined, name?: string): string {
    const table = name !== undefined ? this.ident(name) : this.table(e);
    return `COMMENT ON COLUMN ${table}.${this.ident(c.name)} IS ${comment ? this.literal(comment) : 'NULL'};`;
  }

  /** `CREATE TYPE … AS ENUM (…)` (PostgreSQL only). */
  createEnumSql(en: EnumDef, ifNotExists = false): string {
    const stmt = `CREATE TYPE ${this.enumTypeName(en)} AS ENUM (${en.values.map((v) => this.literal(v)).join(', ')});`;
    return ifNotExists ? `DO $$ BEGIN\n  ${stmt}\nEXCEPTION WHEN duplicate_object THEN NULL;\nEND $$;` : stmt;
  }

  /** Creates a non-default schema; MySQL schemas are databases, SQLite has none. */
  createSchemaSql(schema: string): string | undefined {
    switch (this.dialect) {
      case 'postgresql':
      case 'mysql':
        return `CREATE SCHEMA IF NOT EXISTS ${this.ident(schema)};`;
      case 'sqlserver':
        return `IF SCHEMA_ID(${this.literal(schema)}) IS NULL EXEC(${this.literal(`CREATE SCHEMA ${this.ident(schema)}`)});`;
      case 'sqlite':
        return undefined;
    }
  }

  /** Enums used by columns of these tables, in model order. */
  usedEnums(tables: readonly Entity[]): EnumDef[] {
    const ids = new Set<string>();
    for (const e of tables) {
      for (const c of e.columns) {
        const t = this.logical(e, c);
        if (t.kind === 'enum' && t.enumId) ids.add(t.enumId);
      }
    }
    return this.model.enums.filter((en) => ids.has(en.id));
  }

  /** `posts(author_id) -> users(id)` with schema-qualified names. */
  relationText(r: Relation): string {
    return relationText(r, (id) => {
      const e = this.entity(id);
      return e ? (normalizeSchema(e.schema) ? `${normalizeSchema(e.schema)}.${e.name}` : e.name) : id;
    });
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Dependency order
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Orders tables so that referenced tables come first (depth-first, model order as tie-breaker).
 * Foreign keys closing a cycle are returned as `deferred`: create the tables without them, then add
 * them with ALTER TABLE. Self references are never deferred (a table may reference itself).
 */
export function dependencyOrder(tables: readonly Entity[], foreignKeys: readonly Relation[]): { order: Entity[]; deferred: Set<Relation> } {
  const byId = new Map(tables.map((t) => [t.id, t]));
  const deps = new Map<string, Relation[]>();
  for (const r of foreignKeys) {
    if (r.from === r.to || !byId.has(r.from) || !byId.has(r.to)) continue;
    const list = deps.get(r.from);
    if (list) list.push(r);
    else deps.set(r.from, [r]);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const order: Entity[] = [];
  const deferred = new Set<Relation>();
  const visit = (id: string): void => {
    state.set(id, 'visiting');
    for (const r of deps.get(id) ?? []) {
      const s = state.get(r.to);
      if (s === 'visiting') deferred.add(r);
      else if (s === undefined) visit(r.to);
    }
    state.set(id, 'done');
    order.push(byId.get(id)!);
  };
  for (const t of tables) if (!state.has(t.id)) visit(t.id);
  return { order, deferred };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// toDdl
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Tables of the model that DDL is written for: not views, not document collections, not external placeholders. */
export function isSqlTable(e: Entity | undefined): e is Entity & { kind: 'table' } {
  return !!e && e.kind === 'table' && !e.external;
}

/** Statements creating `tables` (in dependency order) and the notes about what was left out. */
export function createTablesSql(
  w: SqlWriter,
  tables: readonly Entity[],
  options: {
    /** `true`, or only for these entity ids. */
    ifNotExists?: boolean | ReadonlySet<string>;
    comments?: boolean;
    indexes?: boolean;
    existing?: ReadonlySet<string>;
  },
): { tables: string[]; deferred: string[]; indexes: string[]; notes: string[] } {
  const d = w.dialect;
  const ids = new Set(tables.map((t) => t.id));
  const fks: Relation[] = [];
  const notes: string[] = [];
  for (const r of w.model.relations) {
    if (!ids.has(r.from) || !isConstraintRelation(r)) continue;
    const target = w.entity(r.to);
    if (!ids.has(r.to) && !(options.existing?.has(r.to) && isSqlTable(target))) continue;
    const fk = w.foreignKeySql(r);
    if (fk.sql) fks.push(r);
    else notes.push(`${w.relationText(r)}: not created (${fk.reason})`);
  }
  const { order, deferred } = dependencyOrder(tables, fks);
  const out = { tables: [] as string[], deferred: [] as string[], indexes: [] as string[], notes };
  const indexNames = new Set<string>();
  for (const e of order) {
    if (!e.columns.length) {
      out.tables.push(`-- ${commentText(`${w.table(e)}: no columns are known, not created`)}`);
      continue;
    }
    const ifNotExists = options.ifNotExists === true || (typeof options.ifNotExists === 'object' && options.ifNotExists.has(e.id));
    // SQLite checks foreign keys on writes only, so cycles need no ALTER TABLE (which it does not support).
    const inline = fks.filter((r) => r.from === e.id && (d === 'sqlite' || !deferred.has(r)));
    const indexes = options.indexes === false ? [] : w.usableIndexes(e);
    const usable = indexes.filter((i) => !i.skip).map((i) => i.index);
    for (const i of indexes) if (i.skip) notes.push(`index ${w.indexName(e, i.index)} on ${w.table(e)}: not created (${i.skip})`);
    out.tables.push(
      w.createTableSql(e, { ifNotExists, comments: options.comments, foreignKeys: inline, inlineIndexes: d === 'mysql' ? usable : [] }).join('\n'),
    );
    if (d !== 'mysql') {
      for (const i of usable) {
        // PostgreSQL and SQLite index names are unique per schema / database, not per table.
        let name = w.indexName(e, i);
        const scope = `${w.schemaOf(e) ?? ''}.${name.toLowerCase()}`;
        if (d !== 'sqlserver' && indexNames.has(scope)) name = fitName(`${w.bareName(e)}_${name}`, d);
        indexNames.add(`${w.schemaOf(e) ?? ''}.${name.toLowerCase()}`);
        out.indexes.push(w.createIndexSql(e, i, ifNotExists, name));
      }
    }
  }
  if (d !== 'sqlite') {
    for (const r of fks) {
      if (!deferred.has(r)) continue;
      const fk = w.addForeignKeySql(r);
      if (fk.sql) out.deferred.push(fk.sql);
    }
  }
  return out;
}

/** Whole schema (or `entityIds`) as DDL for one dialect. */
export function toDdl(model: SchemaModel, options: DdlOptions): string {
  const d = options.dialect;
  const w = new SqlWriter(model, d);
  const subset = options.entityIds ? new Set(options.entityIds) : undefined;
  const chosen = model.entities.filter((e) => !subset || subset.has(e.id));
  const tables = chosen.filter(isSqlTable);
  const other = chosen.filter((e) => !isSqlTable(e) && !e.external);
  const ids = new Set(tables.map((t) => t.id));
  const comments = options.includeComments !== false;

  const created = createTablesSql(w, tables, { ifNotExists: options.ifNotExists, comments, indexes: options.includeIndexes !== false });
  const enums = d === 'postgresql' ? w.usedEnums(tables) : [];
  const schemas = [...new Set(tables.map((t) => w.schemaOf(t)).filter((s): s is string => !!s))];

  const out: string[] = [
    `-- ${SQL_DIALECT_LABELS[d]} DDL generated by DBNext from ${commentText(model.workspaceName || 'the workspace')}: ${count(tables.length, 'table')}${enums.length ? `, ${count(enums.length, 'enum type')}` : ''}.`,
    '-- Types, defaults and constraints were translated from the source definitions: review before running.',
  ];
  if (d === 'sqlite' && tables.some((t) => normalizeSchema(t.schema))) out.push('-- SQLite has no schemas: tables are created without theirs.');
  out.push('');

  const section = (title: string, statements: string[]): void => {
    if (!statements.length) return;
    out.push(`-- ${title}`, ...statements, '');
  };
  section('Schemas', schemas.map((s) => w.createSchemaSql(s)).filter((s): s is string => !!s));
  section('Enum types', enums.map((en) => w.createEnumSql(en, options.ifNotExists)));
  if (created.tables.length) {
    out.push('-- Tables');
    for (const t of created.tables) out.push(t, '');
  }
  section('Foreign keys closing a cycle (added once both tables exist)', created.deferred);
  section('Indexes', created.indexes);

  // What is not written as SQL, and why.
  const skipped: string[] = [];
  for (const e of other) {
    skipped.push(
      e.kind === 'view'
        ? `-- View ${commentText(w.table(e))}: its query is not part of the model, not generated.`
        : `-- Collection ${commentText(e.name)}: a document collection has no SQL table, not generated.`,
    );
  }
  for (const n of created.notes) skipped.push(`-- ${commentText(n)}`);
  for (const r of model.relations) {
    if (!ids.has(r.from)) continue;
    const text = commentText(w.relationText(r));
    if (r.cardinality === 'many-to-many') {
      if (!r.through || !model.entities.some((e) => e.id === r.through)) skipped.push(`-- ${text}: many-to-many without a join table in the model.`);
      continue;
    }
    const target = model.entities.find((e) => e.id === r.to);
    const why =
      r.kind === 'inferred'
        ? 'guessed from column names, not declared'
        : !ids.has(r.to)
          ? target?.external
            ? `${target.name} is not defined in this workspace`
            : `${target?.name ?? r.to} is not part of this export`
          : undefined;
    if (!why) continue;
    skipped.push(`-- ${text}: ${commentText(why)}.`);
    const fk = w.addForeignKeySql(r);
    // Ready to uncomment once the referenced table exists (or once the guess is confirmed).
    if (fk.sql) skipped.push(commentOut(fk.sql));
  }
  section('Not generated', skipped);
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
