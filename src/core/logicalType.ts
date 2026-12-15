/**
 * Technology-neutral column types.
 *
 * `Column.type` keeps the type as written in the source, so the same idea is spelled `varchar(255)`
 * (SQL), `String` (Prisma, JPA, GraphQL), `CharField` (Django), `string` (Rails, Go), `Option<String>`
 * (SeaORM)… `logicalType()` folds every spelling the parsers emit into one small `LogicalType`, which
 * code generators (ORM models, SQL DDL, migrations, seed data) and the schema diff build on.
 *
 * Some spellings mean different things in different technologies (`int` is 64-bit in Go, `Date` is a
 * timestamp in JavaScript, `float` is 4 bytes in MySQL and Java but 8 bytes in PostgreSQL and
 * Python, `int8` is a byte in Go but a bigint in PostgreSQL). Pass the entity's `sources` / `engine`
 * as context to resolve those; without context the SQL meaning wins.
 *
 * Pure TypeScript, depends only on model.ts types: runs in the extension host, the browser build
 * and the webview.
 */

import type { Column, EngineId, SchemaModel, SourceKind } from './model';

export type LogicalKind =
  | 'string'
  | 'text'
  | 'char'
  | 'smallint'
  | 'integer'
  | 'bigint'
  | 'float'
  | 'double'
  | 'decimal'
  | 'boolean'
  | 'date'
  | 'time'
  | 'datetime'
  | 'timestamptz'
  | 'interval'
  | 'uuid'
  | 'json'
  | 'binary'
  | 'enum'
  | 'objectid'
  | 'unknown';

export interface LogicalType {
  kind: LogicalKind;
  /** Declared length of `string`, `char`, `binary` (and sized `text`) columns. Absent when not declared. */
  length?: number;
  /** `decimal` total digits. */
  precision?: number;
  /** `decimal` digits after the point. */
  scale?: number;
  /** The column stores a list of values (`text[]`, `List<int>`, `Vec<i32>`, `[]string`, `ARRAY(…)`, `isArray`). */
  array: boolean;
  /** `kind: 'enum'` only: `Column.enumRef` (the enum id in a resolved model) when known. */
  enumId?: string;
  /** Integer value produced by the database: serial, identity, AUTO_INCREMENT, AutoField, generated integer primary key… */
  autoIncrement: boolean;
  /** `Column.type` unchanged. */
  raw: string;
}

export interface LogicalTypeContext {
  /** Technologies the column comes from (`Entity.sources`): resolves spellings whose meaning depends on the language. */
  sources?: readonly SourceKind[];
  /** Database engine of the entity (`Entity.engine`): resolves engine-specific spellings (`tinyint(1)`, `float`, Oracle `DATE`). */
  engine?: EngineId;
  /**
   * When given, a column without a type that is a foreign key (`Column.references`, set by the resolver)
   * takes the type of the column it references (ORM associations often imply untyped `user_id` columns).
   */
  model?: SchemaModel;
}

export type SqlDialect = 'postgresql' | 'mysql' | 'sqlite' | 'sqlserver';

export interface SqlTypeOptions {
  /** `kind: 'enum'`, PostgreSQL: name of the enum type to use, as it should appear in the DDL (quote it yourself if needed). */
  enumName?: string;
  /** `kind: 'enum'`, MySQL: the values, rendered as `enum('a','b')`. */
  enumValues?: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Spelling tables
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Base type names, normalised by `keyOf` (lower-case, without spaces, `_` and `-`, package prefix
 * removed), for the spellings whose meaning does not depend on the technology. Context dependent
 * names are handled in `contextualKind`.
 */
const KINDS = new Map<string, LogicalKind>();

function define(kind: LogicalKind, names: string): void {
  for (const n of names.split(/\s+/)) if (n) KINDS.set(n, kind);
}

define(
  'string',
  `varchar charactervarying charvarying nvarchar nationalcharactervarying nationalcharvarying ncharvarying varchar2
   nvarchar2 varcharignorecase string str unicode charfield emailfield slugfield urlfield filefield imagefield filepathfield
   genericipaddressfield ipaddressfield ipfield cicharfield ciemailfield stringfield emailstr inet cidr macaddr macaddr8
   ipaddress macaddress symbol asciistring ascii sysname nullstring`,
);
define(
  'text',
  `text tinytext mediumtext longtext largetext ntext clob nclob dbclob textfield unicodetext longvarchar longnvarchar
   citext citextfield xml simplearray`,
);
define('char', 'char character nchar nationalchar nationalcharacter bpchar fixedcharfield fixedstring');
define(
  'smallint',
  `smallint int2 int16 short smallinteger smallintegerfield positivesmallintegerfield smallintfield tinyinteger
   byte sbyte ubyte i8 i16 u8 u16 uint8 uint16 ushort year unsignedtinyint unsignedsmallint nullint16 nullbyte
   smallserial serial2 smallautofield smallincrements tinyincrements`,
);
define(
  'integer',
  `int integer int4 int32 i32 u32 uint32 uinteger mediumint mediuminteger unsignedint unsignedinteger unsignedmediumint
   integerfield positiveintegerfield intfield intenumfield nullint32 serial serial4 autofield identityfield increments
   mediumincrements`,
);
define(
  'bigint',
  `bigint int64 i64 u64 uint64 isize usize ulong biginteger bigintegerfield positivebigintegerfield bigintfield
   unsignedbigint unsignedbiginteger counter varint nullint64 bigserial serial8 bigautofield bigincrements primarykey`,
);
define('float', 'real float4 float32 f32 single smallfloat binaryfloat');
define('double', 'double doubleprecision float8 float64 f64 doublefield binarydouble nullfloat64');
define('decimal', 'decimal numeric dec fixed money smallmoney bigdecimal decimalfield decimal128 currency bignumeric');
define('boolean', 'boolean bool booleanfield nullbooleanfield yesno truefalse numericboolean nullbool');
define('date', 'date datefield localdate dateonly naivedate dateimmutable date32 calendardate');
define('time', 'time timefield localtime timeonly naivetime timetz timewithtimezone timewithouttimezone timeusec timeimmutable offsettime');
define(
  'datetime',
  `datetime datetime2 smalldatetime timestamp timestampwithouttimezone datetimefield localdatetime naivedatetime
   naivedatetimeusec utcdatetime utcdatetimeusec datetimeimmutable datetimeinterface timestampntz datetime64 calendar
   timestampfield primitivedatetime`,
);
define(
  'timestamptz',
  `timestamptz timestampwithtimezone timestampwithlocaltimezone timestampltz timestamptzfield datetimetz datetimetzimmutable
   datetimeoffset instant offsetdatetime zoneddatetime datetimeutc datetimelocal datetimewithtimezone deletedat nulltime`,
);
define('interval', 'interval duration timespan timedelta durationfield timedeltafield dateinterval pginterval');
define('uuid', 'uuid guid uniqueidentifier uuidfield binaryuuidfield binaryid timeuuid uuidv1 uuidv4 uuidtype uuidchar uuidbinary');
define(
  'json',
  `json jsonb jsonfield binaryjsonfield hstore hstorefield map hash dict object mixed jsonvalue jsonnode jsonobject jsonarray
   jsondocument jsonelement simplejson array list variant super struct rawmessage jsonmap jsonbinary strings ints floats any`,
);
define(
  'binary',
  `binary varbinary binaryvarying blob tinyblob mediumblob longblob bytea bytes buffer bytearray largebinary binaryfield
   blobfield image raw longraw longvarbinary varbit bitvarying rowversion bindata uint8array serializable`,
);
define('enum', 'enum enumeration enumerationbyname customenumeration enum8 enum16 charenumfield enumfield');
define('objectid', 'objectid objectidfield pydanticobjectid');

/** Names that mean the database generates the (integer) value. */
const AUTO_INCREMENT = new Set([
  'serial', 'serial2', 'serial4', 'serial8', 'smallserial', 'bigserial', 'autofield', 'smallautofield', 'bigautofield',
  'increments', 'smallincrements', 'tinyincrements', 'mediumincrements', 'bigincrements', 'primarykey', 'identityfield',
]);

/** Fully qualified names whose last segment alone would be misread (Go `time.Time` is a timestamp, not a time). */
const QUALIFIED: ReadonlyMap<string, LogicalKind> = new Map<string, LogicalKind>([
  ['time.time', 'timestamptz'],
  ['null.time', 'timestamptz'],
  ['zero.time', 'timestamptz'],
  ['time.duration', 'interval'],
  ['serde_json::value', 'json'],
  ['json.rawmessage', 'json'],
  ['java.util.date', 'datetime'],
  ['java.sql.date', 'date'],
  ['java.sql.time', 'time'],
]);

/** Generic wrappers that only make a value optional / generated: `Option<T>`, `Nullable<T>`, `Generated<T>`. */
const PASS_WRAPPERS = new Set([
  'option', 'optional', 'nullable', 'maybe', 'mapped', 'lowcardinality', 'box', 'frozen', 'annotated', 'readonly',
  'generated', 'generatedalways', 'generatedbydefault', 'columntype', 'opt', 'hidden', 'sqlnull', 'null',
]);
/** Generic wrappers holding several values: `List<T>`, `Vec<T>`, `list[T]`, `Array(T)`, `ArrayField(T)`. */
const ARRAY_WRAPPERS = new Set([
  'list', 'array', 'vec', 'set', 'hashset', 'btreeset', 'sortedset', 'frozenset', 'icollection', 'collection',
  'ienumerable', 'ilist', 'ireadonlylist', 'ireadonlycollection', 'iset', 'seq', 'sequence', 'iterable',
  'mutablelist', 'mutableset', 'arraylist', 'linkedlist', 'arrayfield', 'vector',
]);
/** Generic wrappers that are serialised as a document: `Map<K, V>`, `dict[str, Any]`, `Json<T>`, `STRUCT<…>`. */
const JSON_WRAPPERS = new Set([
  'map', 'hashmap', 'treemap', 'linkedhashmap', 'btreemap', 'mutablemap', 'dictionary', 'idictionary',
  'ireadonlydictionary', 'dict', 'mapping', 'record', 'struct', 'json', 'jsonb', 'jsoncolumntype', 'jsonvalue',
]);

const GO_SOURCES: readonly SourceKind[] = ['gorm', 'ent', 'bun'];
/** Languages whose `float` is 32-bit. */
const FLOAT32_SOURCES: readonly SourceKind[] = ['jpa', 'hibernate', 'exposed', 'efcore', 'seaorm', 'diesel'];
/** Technologies whose `Float` is always 64-bit, whatever the engine. */
const FLOAT64_SOURCES: readonly SourceKind[] = ['prisma', 'graphql', 'mongoose', 'mongovalidator'];
/** Technologies where `Date` is a JavaScript / `java.util` timestamp, not a calendar date. */
const DATE_IS_TIMESTAMP_SOURCES: readonly SourceKind[] = ['typeorm', 'mikroorm', 'mongoose', 'kysely', 'jpa', 'sequelize'];
const MONGO_SOURCES: readonly SourceKind[] = ['mongoose', 'mongovalidator'];

const INTEGER_KINDS: ReadonlySet<LogicalKind> = new Set<LogicalKind>(['smallint', 'integer', 'bigint']);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// logicalType
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Ctx {
  sources: readonly SourceKind[];
  engine?: EngineId;
}

interface Parsed {
  kind: LogicalKind;
  length?: number;
  precision?: number;
  scale?: number;
  array: boolean;
  autoIncrement: boolean;
}

/** Maps a column to its technology-neutral type. Never throws; unrecognised spellings give `kind: 'unknown'`. */
export function logicalType(column: Column, context: LogicalTypeContext = {}): LogicalType {
  const raw = column.type ?? '';
  const ctx: Ctx = { sources: context.sources ?? [], engine: context.engine };
  const p = analyze(raw, ctx, 0);
  const array = !!column.isArray || p.array;

  if (column.enumRef) return { kind: 'enum', array, enumId: column.enumRef, autoIncrement: false, raw };

  if (p.kind === 'unknown' && !raw.trim() && column.references && context.model) {
    const target = referencedType(column, context.model);
    if (target) return { ...target, array: array || target.array, autoIncrement: false, raw };
  }

  const generatedKey =
    INTEGER_KINDS.has(p.kind) &&
    ((column.generated === true && column.primaryKey) || /\bnextval\s*\(|\bautoincrement\s*\(/i.test(column.default ?? ''));
  const out: LogicalType = { kind: p.kind, array, autoIncrement: p.autoIncrement || generatedKey, raw };
  if (p.length !== undefined) out.length = p.length;
  if (p.precision !== undefined) out.precision = p.precision;
  if (p.scale !== undefined) out.scale = p.scale;
  return out;
}

function referencedType(column: Column, model: SchemaModel): LogicalType | undefined {
  const ref = column.references;
  const entity = ref ? model.entities.find((e) => e.id === ref.entity) : undefined;
  if (!ref || !entity) return undefined;
  const target = ref.column ? entity.columns.find((c) => c.name === ref.column) : entity.columns.find((c) => c.primaryKey);
  if (!target || target === column || !target.type.trim()) return undefined;
  return logicalType(target, { sources: entity.sources, engine: entity.engine });
}

const UNKNOWN: Parsed = { kind: 'unknown', array: false, autoIncrement: false };

function analyze(input: string, ctx: Ctx, depth: number): Parsed {
  let s = input.trim();
  if (!s || depth > 8) return UNKNOWN;

  // Nullable / non-null markers: C# / Kotlin `int?`, GraphQL `String!`, Go `*string`, Rust `&str`.
  s = s.replace(/[!?]+$/, '').trim();
  s = s.replace(/^(?:\*|\?|&(?:'\w+\s+)?(?:mut\s+)?)+/, '').trim();

  // Unions (TypeScript `string | null`, Python `str | None`).
  const parts = splitTop(s, '|').filter((x) => !/^(?:null|undefined|none|type\(none\))$/i.test(x));
  if (parts.length === 0) return UNKNOWN;
  if (parts.length > 1) return parts.every((x) => /^(['"]).*\1$/.test(x)) ? plain('enum') : UNKNOWN;
  s = parts[0];

  // Go maps and slices.
  if (/^map\s*\[/i.test(s)) return plain('json');
  if (s.startsWith('[]')) return arrayOf(s.slice(2), ctx, depth);

  // Array suffixes: `text[]`, `integer[3][3]`, `byte[]`; SQL standard `INTEGER ARRAY`.
  const suffix = /^(.*?\S)((?:\s*\[\s*\d*\s*\])+)$/.exec(s);
  if (suffix) return arrayOf(suffix[1], ctx, depth);
  // GraphQL / Mongoose list shorthand `[String]`, `[Int!]` (capitalised, unlike SQL Server's quoted `[int]`).
  const list = /^\[\s*([A-Z][\w.]*)\s*!?\s*\]$/.exec(s);
  if (list) return arrayOf(list[1], ctx, depth);
  const sqlArray = /^(.*\S)\s+array(?:\s*\[\s*\d*\s*\])?$/i.exec(s);
  if (sqlArray) return arrayOf(sqlArray[1], ctx, depth);

  // Quoted identifiers: `"varchar"`, `` `int` ``, `[nvarchar](max)`, `'String'`.
  s = s.replace(/^(["'`])([^"'`]+)\1/, '$2').replace(/^\[([^\]]+)\]/, '$1').trim();

  // Generic wrappers: `Option<i32>`, `List<String>`, `Mapped[int]`, `Map<String, Object>`, `DateTime<Utc>`.
  const generic = /^([A-Za-z_$][\w$.:\\]*)\s*([<[])([\s\S]*)([>\]])$/.exec(s);
  if (generic && (generic[2] === '<') === (generic[4] === '>')) {
    const key = keyOf(generic[1]);
    const first = splitTop(generic[3], ',')[0] ?? '';
    if (PASS_WRAPPERS.has(key)) return analyze(first, ctx, depth + 1);
    if (ARRAY_WRAPPERS.has(key)) return arrayOf(first, ctx, depth);
    if (JSON_WRAPPERS.has(key)) return plain('json');
    if (key === 'datetime') return plain('timestamptz');
    return analyze(generic[1], ctx, depth + 1);
  }

  // Call-style wrappers: ClickHouse `Nullable(String)`, `Array(Int32)`, SQLAlchemy `ARRAY(String)`, Django `ArrayField(…)`.
  const call = /^([A-Za-z_$][\w$.:\\]*)\s*\(([\s\S]*)\)$/.exec(s);
  if (call) {
    const key = keyOf(call[1]);
    const first = splitTop(call[2], ',')[0] ?? '';
    const typeLike = /^[A-Za-z_]/.test(first) && !/^\w+\s*=/.test(first);
    if (typeLike && (key === 'nullable' || key === 'lowcardinality' || key === 'frozen')) return analyze(first, ctx, depth + 1);
    if (typeLike && (key === 'array' || key === 'arrayfield' || key === 'list')) return arrayOf(first, ctx, depth);
  }

  return base(s, ctx);
}

function plain(kind: LogicalKind): Parsed {
  return { kind, array: false, autoIncrement: false };
}

function arrayOf(inner: string, ctx: Ctx, depth: number): Parsed {
  const t = inner.trim();
  // `[]byte`, `byte[]`, `Vec<u8>`, `List<Byte>`: a binary value, not a list of numbers.
  if (/^(?:byte|u8|uint8|sbyte)$/i.test(t)) return plain('binary');
  const p = analyze(t, ctx, depth + 1);
  return { ...p, array: true, autoIncrement: false };
}

/** Parses a scalar spelling: `varchar(255)`, `timestamp(6) with time zone`, `int identity(1,1)`, `models.CharField`. */
function base(input: string, ctx: Ctx): Parsed {
  let s = input;
  let auto = false;
  const strip = (re: RegExp): void => {
    s = s.replace(re, () => {
      auto = true;
      return ' ';
    });
  };
  strip(/\bgenerated\s+(?:always|by\s+default)\s+as\s+identity\b(?:\s*\([^)]*\))?/i);
  strip(/\bidentity\b(?:\s*\(\s*\d+\s*,\s*\d+\s*\))?/i);
  strip(/\b(?:auto_increment|autoincrement)\b/i);
  // Signedness is ignored (MySQL `INT UNSIGNED`, Sequelize `INTEGER.UNSIGNED`); `.BINARY` is a collation flag.
  s = s.replace(/\.(?:unsigned|zerofill|binary)\b/gi, '').replace(/\b(?:unsigned|signed|zerofill)\b/gi, ' ');

  let name = s;
  let params = '';
  const open = s.indexOf('(');
  if (open >= 0) {
    const close = matchingParen(s, open);
    params = s.slice(open + 1, close < 0 ? s.length : close);
    name = `${s.slice(0, open)} ${close < 0 ? '' : s.slice(close + 1)}`;
  }
  name = name.replace(/\s+/g, ' ').trim();
  if (!name) return auto ? { kind: 'bigint', array: false, autoIncrement: true } : UNKNOWN;

  const qualified = name.toLowerCase().replace(/\s+/g, '');
  const segment = name.split(/::|\.|\\|\//).filter(Boolean).pop() ?? name;
  const key = keyOf(segment);
  const args = parseParams(params);

  let kind: LogicalKind | undefined = QUALIFIED.get(qualified) ?? contextualKind(key, segment, args, ctx) ?? KINDS.get(key);
  if (!kind) return { kind: 'unknown', array: false, autoIncrement: auto };
  if (AUTO_INCREMENT.has(key)) auto = true;

  const out: Parsed = { kind, array: false, autoIncrement: auto && INTEGER_KINDS.has(kind) };
  if (args.timezone && kind === 'datetime') out.kind = 'timestamptz';
  if (kind === 'string' || kind === 'char' || kind === 'binary' || kind === 'text') {
    if (args.max) {
      if (kind === 'string' || kind === 'char') out.kind = 'text';
    } else {
      const len =
        args.named.get('length') ?? args.named.get('maxlength') ?? args.named.get('size') ?? args.named.get('limit') ?? args.nums[0];
      if (len !== undefined && len > 0) out.length = len;
      else if (key === 'ulid') out.length = 26;
    }
  } else if (kind === 'decimal') {
    const precision = args.named.get('precision') ?? args.named.get('maxdigits') ?? args.nums[0];
    const scale = args.named.get('scale') ?? args.named.get('decimalplaces') ?? (args.named.size ? undefined : args.nums[1]);
    if (precision !== undefined) out.precision = precision;
    if (scale !== undefined) out.scale = scale;
  } else if (kind === 'enum' && key === 'set' && args.quoted) {
    out.array = true;
  }
  return out;
}

/** Spellings whose meaning depends on the technology or the engine. `undefined` = use the plain table. */
function contextualKind(key: string, segment: string, args: Params, ctx: Ctx): LogicalKind | undefined {
  const from = (list: readonly SourceKind[]) => ctx.sources.some((s) => list.includes(s));
  const engine = ctx.engine;
  const mysql = engine === 'mysql' || engine === 'mariadb';
  switch (key) {
    case 'int':
    case 'uint':
      return from(GO_SOURCES) ? 'bigint' : 'integer';
    case 'int8':
      return from(GO_SOURCES) || engine === 'clickhouse' ? 'smallint' : 'bigint';
    case 'tinyint':
      // MySQL's boolean is `tinyint(1)`; elsewhere (SQL Server, Laravel `tinyInteger`) it is a small number.
      return args.nums[0] === 1 && (engine === undefined || mysql) ? 'boolean' : 'smallint';
    case 'bit':
      if (args.nums[0] === undefined) return 'boolean';
      return args.nums[0] === 1 && engine !== 'postgresql' && engine !== 'cockroachdb' ? 'boolean' : 'binary';
    case 'float':
    case 'floatfield': {
      const bits = args.nums[0];
      if (bits !== undefined) return bits <= 24 ? 'float' : 'double';
      if (from(FLOAT64_SOURCES)) return 'double';
      if (from(FLOAT32_SOURCES) || ctx.sources.includes('peewee') || mysql) return 'float';
      return 'double';
    }
    case 'serial':
      // MySQL's SERIAL is BIGINT UNSIGNED AUTO_INCREMENT.
      return mysql ? 'bigint' : 'integer';
    case 'number':
      // Oracle / Snowflake NUMBER(p[,s]); JavaScript number.
      if (args.nums.length || segment === 'NUMBER' || engine === 'oracle' || engine === 'snowflake') return oracleNumber(args);
      return from(MONGO_SOURCES) ? 'double' : 'integer';
    case 'long':
      return engine === 'oracle' ? 'text' : 'bigint';
    case 'id':
      return ctx.sources.includes('graphql') || segment === 'ID' ? 'string' : 'bigint';
    case 'date':
      if (engine === 'oracle') return 'datetime';
      if (ctx.sources.includes('mongovalidator')) return 'datetime';
      if (segment === 'DATE' && ctx.sources.includes('sequelize')) return 'datetime';
      return segment === 'Date' && from(DATE_IS_TIMESTAMP_SOURCES) ? 'datetime' : 'date';
    case 'dateonly':
      return 'date';
    case 'time':
      // Mongoid `field :at, type: Time` is a timestamp.
      return segment === 'Time' && ctx.sources.includes('rails') ? 'datetime' : 'time';
    case 'timestamp':
      return engine === 'sqlserver' ? 'binary' : 'datetime';
    case 'set':
      return args.quoted ? 'enum' : undefined;
    case 'ulid':
      return 'char';
    default:
      return undefined;
  }
}

function oracleNumber(args: Params): LogicalKind {
  const [p, s] = args.nums;
  if (p === undefined || (s !== undefined && s !== 0) || p > 18) return 'decimal';
  return p <= 4 ? 'smallint' : p <= 9 ? 'integer' : 'bigint';
}

interface Params {
  nums: number[];
  named: Map<string, number>;
  max: boolean;
  timezone: boolean;
  quoted: boolean;
}

function parseParams(params: string): Params {
  const quoted = /(['"]).*?\1/.test(params);
  const bare = params.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, ' ');
  const named = new Map<string, number>();
  for (const m of bare.matchAll(/([A-Za-z_]\w*)\s*[=:]\s*(\d+)/g)) named.set(keyOf(m[1]), Number(m[2]));
  const nums = named.size ? [] : [...bare.matchAll(/\d+/g)].map((m) => Number(m[0]));
  return {
    nums,
    named,
    max: /\bmax\b/i.test(bare),
    timezone: /\b(?:timezone|with_timezone)\s*=\s*true\b/i.test(bare),
    quoted,
  };
}

/** Normalised lookup key: lower-case, no spaces, `_` or `-` (`double precision` → `doubleprecision`). */
function keyOf(name: string): string {
  const seg = name.split(/::|\.|\\|\//).filter(Boolean).pop() ?? name;
  return seg.toLowerCase().replace(/[\s_-]+/g, '');
}

function matchingParen(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === '(') depth++;
    else if (s[i] === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Splits on `sep` outside brackets and quotes; trims and drops empty parts. */
function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '(' || c === '[' || c === '<' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '>' || c === '}') depth--;
    else if (c === sep && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += c;
  }
  out.push(cur.trim());
  return out.filter(Boolean);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL rendering
// ─────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Column type for CREATE TABLE in `dialect`. Never includes the auto-increment clause: use
 * `identityColumnSql` for `autoIncrement` columns. Arrays are native in PostgreSQL only; other
 * dialects store them as JSON (`json`, `text`, `nvarchar(max)`). `unknown` renders as `text` (`nvarchar(max)` in SQL Server)
 * (callers can fall back to `t.raw` when they know it is valid in the target dialect).
 */
export function sqlType(t: LogicalType, dialect: SqlDialect, options: SqlTypeOptions = {}): string {
  if (t.array && dialect !== 'postgresql') return scalarSql({ ...t, kind: 'json', array: false }, dialect, options);
  const scalar = scalarSql(t, dialect, options);
  return t.array ? `${scalar}[]` : scalar;
}

function scalarSql(t: LogicalType, dialect: SqlDialect, options: SqlTypeOptions): string {
  const pg = dialect === 'postgresql';
  const my = dialect === 'mysql';
  const lite = dialect === 'sqlite';
  const len = t.length;
  switch (t.kind) {
    case 'string':
      if (pg) return len ? `varchar(${len})` : 'varchar';
      if (my) return `varchar(${len ?? 255})`;
      if (lite) return len ? `varchar(${len})` : 'text';
      return len && len > 4000 ? 'nvarchar(max)' : `nvarchar(${len ?? 255})`;
    case 'text':
      if (my) return len && len > 65535 ? (len > 16777215 ? 'longtext' : 'mediumtext') : 'text';
      return dialect === 'sqlserver' ? 'nvarchar(max)' : 'text';
    case 'char':
      if (lite && !len) return 'text';
      return `${dialect === 'sqlserver' ? 'nchar' : 'char'}(${len ?? 1})`;
    case 'smallint':
      return lite ? 'integer' : 'smallint';
    case 'integer':
      return pg || lite ? 'integer' : 'int';
    case 'bigint':
      return lite ? 'integer' : 'bigint';
    case 'float':
      return my ? 'float' : 'real';
    case 'double':
      return pg ? 'double precision' : my ? 'double' : lite ? 'real' : 'float';
    case 'decimal': {
      const name = pg || lite ? 'numeric' : 'decimal';
      if (t.precision !== undefined) return t.scale !== undefined ? `${name}(${t.precision},${t.scale})` : `${name}(${t.precision})`;
      // Unsized decimals: PostgreSQL / SQLite keep any precision; MySQL and SQL Server would round to integers.
      return my ? 'decimal(65,30)' : dialect === 'sqlserver' ? 'decimal(32,16)' : name;
    }
    case 'boolean':
      return dialect === 'sqlserver' ? 'bit' : 'boolean';
    case 'date':
      return 'date';
    case 'time':
      return 'time';
    case 'datetime':
      return pg ? 'timestamp' : dialect === 'sqlserver' ? 'datetime2' : 'datetime';
    case 'timestamptz':
      // MySQL and SQLite have no zone-aware type: store UTC in a datetime.
      return pg ? 'timestamptz' : dialect === 'sqlserver' ? 'datetimeoffset' : 'datetime';
    case 'interval':
      return pg ? 'interval' : lite ? 'text' : 'time';
    case 'uuid':
      return pg ? 'uuid' : my ? 'char(36)' : lite ? 'text' : 'uniqueidentifier';
    case 'json':
      return pg ? 'jsonb' : my ? 'json' : lite ? 'text' : 'nvarchar(max)';
    case 'binary':
      if (pg) return 'bytea';
      if (lite) return 'blob';
      if (my) return len ? `varbinary(${len})` : 'longblob';
      return len && len <= 8000 ? `varbinary(${len})` : 'varbinary(max)';
    case 'enum':
      if (pg && options.enumName) return options.enumName;
      if (my && options.enumValues?.length) return `enum(${options.enumValues.map(sqlString).join(',')})`;
      return pg || lite ? 'text' : my ? 'varchar(255)' : 'nvarchar(255)';
    case 'objectid':
      return lite ? 'text' : 'char(24)';
    case 'unknown':
      // SQL Server's legacy `text` cannot be compared, sorted or indexed: nvarchar(max) can (callers
      // narrow it to nvarchar(450) for keys and indexes).
      return dialect === 'sqlserver' ? 'nvarchar(max)' : 'text';
  }
}

/** MySQL string literal: MySQL also reads backslashes as escapes (unless NO_BACKSLASH_ESCAPES is set). */
function sqlString(v: string): string {
  return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
}

/**
 * Type plus auto-increment clause of an auto-increment (integer) column:
 *  - postgresql: `integer GENERATED BY DEFAULT AS IDENTITY` (`smallint` / `bigint` keep their width)
 *  - mysql: `int AUTO_INCREMENT` (the column must also be a key)
 *  - sqlite: `integer`: the caller must write `PRIMARY KEY AUTOINCREMENT` (or just `PRIMARY KEY`) on
 *    that column, because SQLite only auto-increments an `INTEGER PRIMARY KEY` column
 *  - sqlserver: `int IDENTITY(1,1)`
 * Non-integer types (e.g. generated uuids) return `sqlType(t, dialect)` unchanged.
 */
export function identityColumnSql(t: LogicalType, dialect: SqlDialect): string {
  if (!INTEGER_KINDS.has(t.kind)) return sqlType(t, dialect);
  const type = sqlType({ ...t, array: false }, dialect);
  switch (dialect) {
    case 'postgresql':
      return `${type} GENERATED BY DEFAULT AS IDENTITY`;
    case 'mysql':
      return `${type} AUTO_INCREMENT`;
    case 'sqlite':
      return 'integer';
    case 'sqlserver':
      return `${type} IDENTITY(1,1)`;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Kinds that differ only in size: compared as equal by `sameLogicalType`. */
const FAMILY: Partial<Record<LogicalKind, string>> = { string: 'string', text: 'string', float: 'float', double: 'float' };

/**
 * Loose equality across technologies: `integer`, `Int`, `int4`, `IntegerField` are the same; sizes
 * (lengths, precision) are ignored; `string`/`text` and `float`/`double` are the same family;
 * enums are equal unless both enum ids are known and differ; arrays must match. Two `unknown`
 * types are equal when their raw spellings are (case and spaces ignored).
 */
export function sameLogicalType(a: LogicalType, b: LogicalType): boolean {
  if (a.array !== b.array) return false;
  if (a.kind === 'unknown' || b.kind === 'unknown') return a.kind === b.kind && rawKey(a.raw) === rawKey(b.raw);
  if (a.kind === 'enum' && b.kind === 'enum') return !a.enumId || !b.enumId || a.enumId === b.enumId;
  return (FAMILY[a.kind] ?? a.kind) === (FAMILY[b.kind] ?? b.kind);
}

/**
 * Short description of how `b` differs from `a` (`varchar(100) -> varchar(255)`, `integer -> bigint`,
 * `text -> text[]`), or `undefined` when they are the same. Stricter than `sameLogicalType`: kinds
 * are compared exactly, and sizes when both sides declare them. Auto-increment is not compared.
 */
export function typeDifference(a: LogicalType, b: LogicalType): string | undefined {
  const differs =
    a.kind !== b.kind ||
    a.array !== b.array ||
    sizeDiffers(a.length, b.length) ||
    sizeDiffers(a.precision, b.precision) ||
    sizeDiffers(a.scale, b.scale) ||
    (a.kind === 'enum' && !!a.enumId && !!b.enumId && a.enumId !== b.enumId) ||
    (a.kind === 'unknown' && rawKey(a.raw) !== rawKey(b.raw));
  return differs ? `${formatLogicalType(a)} -> ${formatLogicalType(b)}` : undefined;
}

function sizeDiffers(x: number | undefined, y: number | undefined): boolean {
  return x !== undefined && y !== undefined && x !== y;
}

function rawKey(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, '');
}

/**
 * Neutral display form: `varchar(255)`, `decimal(10,2)`, `integer`, `timestamptz`, `enum(role)`,
 * `text[]`. Unknown types show their raw spelling.
 */
export function formatLogicalType(t: LogicalType): string {
  let s: string;
  switch (t.kind) {
    case 'string':
      s = t.length ? `varchar(${t.length})` : 'varchar';
      break;
    case 'char':
    case 'binary':
    case 'text':
      s = t.length ? `${t.kind}(${t.length})` : t.kind;
      break;
    case 'decimal':
      s = t.precision === undefined ? 'decimal' : t.scale === undefined ? `decimal(${t.precision})` : `decimal(${t.precision},${t.scale})`;
      break;
    case 'enum':
      s = t.enumId ? `enum(${t.enumId})` : 'enum';
      break;
    case 'unknown':
      s = t.raw.trim() || 'unknown';
      break;
    default:
      s = t.kind;
  }
  return t.array && !s.endsWith('[]') ? `${s}[]` : s;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Dialects
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** SQL dialect to generate for an engine; `undefined` for non-relational or unsupported engines. */
export function dialectForEngine(engine?: EngineId): SqlDialect | undefined {
  switch (engine) {
    case 'postgresql':
    case 'cockroachdb':
    case 'duckdb':
      return 'postgresql';
    case 'mysql':
    case 'mariadb':
      return 'mysql';
    case 'sqlite':
      return 'sqlite';
    case 'sqlserver':
      return 'sqlserver';
    default:
      return undefined;
  }
}

/**
 * Dialect for a whole model: the one used by most entities (`Entity.engine`), else the first detected
 * engine that has a dialect, else `postgresql`.
 */
export function dialectForModel(model: SchemaModel): SqlDialect {
  const counts = new Map<SqlDialect, number>();
  for (const e of model.entities) {
    const d = dialectForEngine(e.engine);
    if (d) counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  let best: SqlDialect | undefined;
  for (const [d, n] of counts) if (!best || n > (counts.get(best) ?? 0)) best = d;
  if (best) return best;
  for (const e of model.engines) {
    const d = dialectForEngine(e.id);
    if (d) return d;
  }
  return 'postgresql';
}
