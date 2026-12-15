import { describe, expect, it } from 'vitest';
import {
  dialectForEngine,
  dialectForModel,
  formatLogicalType,
  identityColumnSql,
  logicalType,
  sameLogicalType,
  sqlType,
  typeDifference,
  type LogicalType,
  type LogicalTypeContext,
  type SqlDialect,
} from '../../src/core/logicalType';
import type { Column, EngineId, SchemaModel, SourceKind } from '../../src/core/model';
import { column } from '../../src/core/parser';
import { sqlParser } from '../../src/parsers/sql';
import { prismaParser } from '../../src/parsers/prisma';
import { djangoParser } from '../../src/parsers/django';
import { gormParser } from '../../src/parsers/gorm';

/** Shorthand: logical type of a bare column type. */
function lt(type: string, ctx?: LogicalTypeContext, props: Partial<Column> = {}): LogicalType {
  return logicalType(column('c', type, props), ctx);
}

/** `[type, expected display form]`; display = formatLogicalType (kind + sizes + array). */
type Row = [string, string];

function table(name: string, rows: Row[], ctx?: LogicalTypeContext): void {
  describe(name, () => {
    it.each(rows)('%s -> %s', (type, expected) => {
      expect(formatLogicalType(lt(type, ctx))).toBe(expected);
    });
  });
}

const src = (...sources: SourceKind[]): LogicalTypeContext => ({ sources });
const eng = (engine: EngineId): LogicalTypeContext => ({ engine });

table('SQL: PostgreSQL', [
  ['varchar(255)', 'varchar(255)'],
  ['character varying(100)', 'varchar(100)'],
  ['CHARACTER VARYING', 'varchar'],
  ['text', 'text'],
  ['citext', 'text'],
  ['char(2)', 'char(2)'],
  ['character(10)', 'char(10)'],
  ['bpchar', 'char'],
  ['int2', 'smallint'],
  ['int4', 'integer'],
  ['int8', 'bigint'],
  ['integer', 'integer'],
  ['INT', 'integer'],
  ['bigint', 'bigint'],
  ['smallint', 'smallint'],
  ['serial', 'integer'],
  ['bigserial', 'bigint'],
  ['smallserial', 'smallint'],
  ['real', 'float'],
  ['float4', 'float'],
  ['float8', 'double'],
  ['double precision', 'double'],
  ['DOUBLE PRECISION', 'double'],
  ['float', 'double'],
  ['float(24)', 'float'],
  ['float(53)', 'double'],
  ['numeric(10,2)', 'decimal(10,2)'],
  ['NUMERIC(12, 4)', 'decimal(12,4)'],
  ['numeric', 'decimal'],
  ['decimal(8)', 'decimal(8)'],
  ['money', 'decimal'],
  ['boolean', 'boolean'],
  ['bool', 'boolean'],
  ['date', 'date'],
  ['time', 'time'],
  ['timetz', 'time'],
  ['time with time zone', 'time'],
  ['timestamp', 'datetime'],
  ['timestamp(6)', 'datetime'],
  ['timestamp without time zone', 'datetime'],
  ['timestamptz', 'timestamptz'],
  ['timestamp with time zone', 'timestamptz'],
  ['TIMESTAMP(3) WITH TIME ZONE', 'timestamptz'],
  ['interval', 'interval'],
  ['uuid', 'uuid'],
  ['json', 'json'],
  ['jsonb', 'json'],
  ['bytea', 'binary'],
  ['text[]', 'text[]'],
  ['integer[][]', 'integer[]'],
  ['varchar(20)[]', 'varchar(20)[]'],
  ['INTEGER ARRAY', 'integer[]'],
  ['inet', 'varchar'],
  ['xml', 'text'],
  ['"varchar"', 'varchar'],
  ['tsvector', 'tsvector'],
  ['public.user_status', 'public.user_status'],
]);

table('SQL: MySQL / MariaDB', [
  ['INT UNSIGNED', 'integer'],
  ['bigint unsigned', 'bigint'],
  ['tinyint(1)', 'boolean'],
  ['tinyint(4)', 'smallint'],
  ['TINYINT', 'smallint'],
  ['mediumint', 'integer'],
  ['year(4)', 'smallint'],
  ['tinytext', 'text'],
  ['mediumtext', 'text'],
  ['longtext', 'text'],
  ['mediumblob', 'binary'],
  ['longblob', 'binary'],
  ['binary(16)', 'binary(16)'],
  ['varbinary(255)', 'binary(255)'],
  ['datetime(3)', 'datetime'],
  ["ENUM('new','paid','shipped')", 'enum'],
  ["set('a','b')", 'enum[]'],
  ['bit(1)', 'boolean'],
  ['`int`', 'integer'],
  ['double', 'double'],
], eng('mysql'));

table('SQL: SQL Server', [
  ['nvarchar(100)', 'varchar(100)'],
  ['nvarchar(max)', 'text'],
  ['varchar(max)', 'text'],
  ['[nvarchar](50)', 'varchar(50)'],
  ['[int]', 'integer'],
  ['ntext', 'text'],
  ['nchar(10)', 'char(10)'],
  ['bit', 'boolean'],
  ['datetime2', 'datetime'],
  ['datetime2(7)', 'datetime'],
  ['smalldatetime', 'datetime'],
  ['datetimeoffset', 'timestamptz'],
  ['uniqueidentifier', 'uuid'],
  ['varbinary(max)', 'binary'],
  ['image', 'binary'],
  ['money', 'decimal'],
  ['smallmoney', 'decimal'],
  ['rowversion', 'binary'],
  ['int identity(1,1)', 'integer'],
], eng('sqlserver'));

table('SQL: SQLite, Oracle, ClickHouse, BigQuery, Cassandra, Snowflake', [
  ['INTEGER', 'integer'],
  ['TEXT', 'text'],
  ['REAL', 'float'],
  ['BLOB', 'binary'],
  ['NUMERIC', 'decimal'],
  ['VARCHAR2(100 CHAR)', 'varchar(100)'],
  ['NVARCHAR2(50)', 'varchar(50)'],
  ['NUMBER(10)', 'bigint'],
  ['NUMBER(5)', 'integer'],
  ['NUMBER(3)', 'smallint'],
  ['NUMBER(10,2)', 'decimal(10,2)'],
  ['NUMBER(38,0)', 'decimal(38,0)'],
  ['CLOB', 'text'],
  ['RAW(16)', 'binary(16)'],
  ['BINARY_DOUBLE', 'double'],
  ['TIMESTAMP WITH LOCAL TIME ZONE', 'timestamptz'],
  ['UInt64', 'bigint'],
  ['Int32', 'integer'],
  ['Float64', 'double'],
  ['Nullable(String)', 'varchar'],
  ['LowCardinality(String)', 'varchar'],
  ['Array(Int32)', 'integer[]'],
  ['FixedString(16)', 'char(16)'],
  ['DateTime64(3)', 'datetime'],
  ['Date32', 'date'],
  ["Enum8('a' = 1, 'b' = 2)", 'enum'],
  ['INT64', 'bigint'],
  ['FLOAT64', 'double'],
  ['BIGNUMERIC', 'decimal'],
  ['BYTES', 'binary'],
  ['ARRAY<STRING>', 'varchar[]'],
  ['STRUCT<id INT64, name STRING>', 'json'],
  ['timeuuid', 'uuid'],
  ['map<text, text>', 'json'],
  ['set<text>', 'text[]'],
  ['list<int>', 'integer[]'],
  ['frozen<list<text>>', 'text[]'],
  ['counter', 'bigint'],
  ['VARIANT', 'json'],
  ['TIMESTAMP_TZ', 'timestamptz'],
  ['TIMESTAMP_NTZ', 'datetime'],
]);

table('Prisma (scalars and @db native types)', [
  ['String', 'varchar'],
  ['Int', 'integer'],
  ['BigInt', 'bigint'],
  ['Float', 'double'],
  ['Decimal', 'decimal'],
  ['Boolean', 'boolean'],
  ['DateTime', 'datetime'],
  ['Json', 'json'],
  ['Bytes', 'binary'],
  ['ObjectId', 'objectid'],
  ['VarChar(255)', 'varchar(255)'],
  ['Char(36)', 'char(36)'],
  ['Uuid', 'uuid'],
  ['Timestamptz(6)', 'timestamptz'],
  ['Timestamp(3)', 'datetime'],
  ['Date', 'date'],
  ['DoublePrecision', 'double'],
  ['Decimal(10, 2)', 'decimal(10,2)'],
  ['JsonB', 'json'],
  ['NVarChar(Max)', 'text'],
  ['DateTime2', 'datetime'],
  ['UniqueIdentifier', 'uuid'],
  ['UnsignedInt', 'integer'],
  ['SmallInt', 'smallint'],
  ['Citext', 'text'],
], src('prisma'));

table('Drizzle / TypeORM / MikroORM / Kysely / Knex', [
  ['serial', 'integer'],
  ['doublePrecision', 'double'],
  ['varchar(100)', 'varchar(100)'],
  ['numeric(10,2)', 'decimal(10,2)'],
  ['jsonb', 'json'],
  ['simple-array', 'text'],
  ['simple-json', 'json'],
  ['string', 'varchar'],
  ['number', 'integer'],
  ['Date', 'datetime'],
  ['boolean', 'boolean'],
  ['Generated<number>', 'integer'],
  ['ColumnType<Date, string | undefined, never>', 'datetime'],
  ['string | null', 'varchar'],
  ["'draft' | 'published'", 'enum'],
  ['Array<string>', 'varchar[]'],
  ['number[]', 'integer[]'],
  ['mediumtext', 'text'],
  ['enum', 'enum'],
], src('typeorm'));

table('Sequelize DataTypes', [
  ['STRING', 'varchar'],
  ['STRING(100)', 'varchar(100)'],
  ['STRING.BINARY', 'varchar'],
  ['TEXT', 'text'],
  ["TEXT('long')", 'text'],
  ['CITEXT', 'text'],
  ['INTEGER', 'integer'],
  ['INTEGER.UNSIGNED', 'integer'],
  ['BIGINT', 'bigint'],
  ['DOUBLE', 'double'],
  ['DECIMAL(10, 2)', 'decimal(10,2)'],
  ['BOOLEAN', 'boolean'],
  ['DATE', 'datetime'],
  ['DATEONLY', 'date'],
  ['UUID', 'uuid'],
  ['UUIDV4', 'uuid'],
  ['JSONB', 'json'],
  ['BLOB', 'binary'],
  ["ENUM('a', 'b')", 'enum'],
  ['ARRAY(DataTypes.STRING)', 'varchar[]'],
  ['HSTORE', 'json'],
  ['VIRTUAL', 'VIRTUAL'],
], src('sequelize'));

table('Mongoose / MongoDB validator', [
  ['String', 'varchar'],
  ['Number', 'double'],
  ['Boolean', 'boolean'],
  ['Date', 'datetime'],
  ['Buffer', 'binary'],
  ['ObjectId', 'objectid'],
  ['Schema.Types.ObjectId', 'objectid'],
  ['Mixed', 'json'],
  ['Object', 'json'],
  ['Map', 'json'],
  ['Decimal128', 'decimal'],
  ['[String]', 'varchar[]'],
  ['objectId', 'objectid'],
  ['double', 'double'],
  ['long', 'bigint'],
  ['binData', 'binary'],
], src('mongoose', 'mongovalidator'));

table('Django / SQLAlchemy / SQLModel / Peewee / Tortoise', [
  ['BigAutoField', 'bigint'],
  ['AutoField', 'integer'],
  ['SmallAutoField', 'smallint'],
  ['CharField', 'varchar'],
  ['CharField(max_length=100)', 'varchar(100)'],
  ['EmailField', 'varchar'],
  ['SlugField', 'varchar'],
  ['URLField', 'varchar'],
  ['TextField', 'text'],
  ['IntegerField', 'integer'],
  ['PositiveSmallIntegerField', 'smallint'],
  ['BigIntegerField', 'bigint'],
  ['BooleanField', 'boolean'],
  ['DateField', 'date'],
  ['DateTimeField', 'datetime'],
  ['DatetimeField', 'datetime'],
  ['TimeField', 'time'],
  ['DurationField', 'interval'],
  ['TimeDeltaField', 'interval'],
  ['DecimalField(max_digits=10, decimal_places=2)', 'decimal(10,2)'],
  ['FloatField', 'double'],
  ['UUIDField', 'uuid'],
  ['JSONField', 'json'],
  ['BinaryField', 'binary'],
  ['GenericIPAddressField', 'varchar'],
  ['ArrayField(models.CharField(max_length=10))', 'varchar(10)[]'],
  ['models.IntegerField', 'integer'],
  ['String(200)', 'varchar(200)'],
  ['String(length=200)', 'varchar(200)'],
  ['Integer()', 'integer'],
  ['Boolean()', 'boolean'],
  ['Numeric(10, 2)', 'decimal(10,2)'],
  ['Numeric(precision=12, scale=3)', 'decimal(12,3)'],
  ['DateTime(timezone=True)', 'timestamptz'],
  ['sa.DateTime', 'datetime'],
  ['LargeBinary', 'binary'],
  ['Unicode(50)', 'varchar(50)'],
  ['UnicodeText', 'text'],
  ['ARRAY(String)', 'varchar[]'],
  ['postgresql.JSONB', 'json'],
  ['Uuid', 'uuid'],
  ['int', 'integer'],
  ['str', 'varchar'],
  ['float', 'double'],
  ['bool', 'boolean'],
  ['bytes', 'binary'],
  ['datetime', 'datetime'],
  ['datetime.datetime', 'datetime'],
  ['datetime.date', 'date'],
  ['timedelta', 'interval'],
  ['uuid.UUID', 'uuid'],
  ['Decimal', 'decimal'],
  ['dict', 'json'],
  ['dict[str, Any]', 'json'],
  ['list[str]', 'varchar[]'],
  ['List[int]', 'integer[]'],
  ['Optional[int]', 'integer'],
  ['Mapped[Optional[str]]', 'varchar'],
  ['str | None', 'varchar'],
  ['FixedCharField', 'char'],
  ['BlobField', 'binary'],
  ['IdentityField', 'integer'],
  ['IntField', 'integer'],
  ['BigIntField', 'bigint'],
  ['CharEnumField', 'enum'],
], src('django', 'sqlalchemy'));

table('Rails / Mongoid / Laravel / Doctrine', [
  ['string', 'varchar'],
  ['text', 'text'],
  ['integer', 'integer'],
  ['bigint', 'bigint'],
  ['float', 'double'],
  ['decimal', 'decimal'],
  ['datetime', 'datetime'],
  ['timestamp', 'datetime'],
  ['time', 'time'],
  ['Time', 'datetime'],
  ['date', 'date'],
  ['binary', 'binary'],
  ['boolean', 'boolean'],
  ['json', 'json'],
  ['jsonb', 'json'],
  ['hstore', 'json'],
  ['uuid', 'uuid'],
  ['primary_key', 'bigint'],
  ['BSON::ObjectId', 'objectid'],
  ['Hash', 'json'],
  ['Array', 'json'],
  ['Symbol', 'varchar'],
  ['BigDecimal', 'decimal'],
  ['tinyint', 'smallint'],
  ['mediumint', 'integer'],
  ['year', 'smallint'],
  ['ulid', 'char(26)'],
  ['ipAddress', 'varchar'],
  ['guid', 'uuid'],
  ['datetime_immutable', 'datetime'],
  ['datetimetz', 'timestamptz'],
  ['datetimetz_immutable', 'timestamptz'],
  ['dateinterval', 'interval'],
  ['simple_array', 'text'],
  ['string(120)', 'varchar(120)'],
  ['\\DateTimeImmutable', 'datetime'],
  ['?string', 'varchar'],
  ['ascii_string', 'varchar'],
], src('rails', 'laravel', 'doctrine'));

table('Ecto', [
  ['string', 'varchar'],
  ['integer', 'integer'],
  ['id', 'bigint'],
  ['binary_id', 'uuid'],
  ['Ecto.UUID', 'uuid'],
  ['Ecto.Enum', 'enum'],
  ['naive_datetime', 'datetime'],
  ['naive_datetime_usec', 'datetime'],
  ['utc_datetime', 'datetime'],
  ['map', 'json'],
  ['float', 'double'],
  ['identity', 'bigint'],
  ['citext', 'text'],
], src('ecto'));

table('JPA / Hibernate / Kotlin / Exposed', [
  ['String', 'varchar'],
  ['Long', 'bigint'],
  ['long', 'bigint'],
  ['Integer', 'integer'],
  ['int', 'integer'],
  ['Int', 'integer'],
  ['Short', 'smallint'],
  ['Byte', 'smallint'],
  ['Boolean', 'boolean'],
  ['Double', 'double'],
  ['Float', 'float'],
  ['BigDecimal', 'decimal'],
  ['BigInteger', 'bigint'],
  ['LocalDate', 'date'],
  ['LocalTime', 'time'],
  ['LocalDateTime', 'datetime'],
  ['Instant', 'timestamptz'],
  ['OffsetDateTime', 'timestamptz'],
  ['ZonedDateTime', 'timestamptz'],
  ['Date', 'datetime'],
  ['java.util.Date', 'datetime'],
  ['java.sql.Date', 'date'],
  ['Timestamp', 'datetime'],
  ['UUID', 'uuid'],
  ['java.util.UUID', 'uuid'],
  ['byte[]', 'binary'],
  ['ByteArray', 'binary'],
  ['Character', 'char'],
  ['Duration', 'interval'],
  ['List<String>', 'varchar[]'],
  ['Map<String, Object>', 'json'],
  ['String?', 'varchar'],
  ['big_decimal', 'decimal'],
  ['yes_no', 'boolean'],
  ['varchar(200)', 'varchar(200)'],
  ['decimal(10, 2)', 'decimal(10,2)'],
  ['uinteger', 'integer'],
  ['ulong', 'bigint'],
  ['text', 'text'],
  ['bool', 'boolean'],
  ['timestampWithTimeZone', 'timestamptz'],
  ['enumerationByName', 'enum'],
  ['mediumText', 'text'],
], src('jpa', 'exposed'));

table('EF Core / C#', [
  ['string', 'varchar'],
  ['int', 'integer'],
  ['int?', 'integer'],
  ['Nullable<int>', 'integer'],
  ['long', 'bigint'],
  ['short', 'smallint'],
  ['byte', 'smallint'],
  ['decimal', 'decimal'],
  ['double', 'double'],
  ['float', 'float'],
  ['bool', 'boolean'],
  ['DateTime', 'datetime'],
  ['DateTimeOffset', 'timestamptz'],
  ['DateOnly', 'date'],
  ['TimeOnly', 'time'],
  ['TimeSpan', 'interval'],
  ['Guid', 'uuid'],
  ['System.Guid', 'uuid'],
  ['byte[]', 'binary'],
  ['char', 'char'],
  ['List<string>', 'varchar[]'],
  ['ICollection<int>', 'integer[]'],
  ['uint', 'integer'],
  ['ulong', 'bigint'],
  ['nvarchar(max)', 'text'],
  ['decimal(18,2)', 'decimal(18,2)'],
], src('efcore'));

table('Go: GORM / Ent / Bun', [
  ['int', 'bigint'],
  ['uint', 'bigint'],
  ['int8', 'smallint'],
  ['int16', 'smallint'],
  ['int32', 'integer'],
  ['int64', 'bigint'],
  ['uint8', 'smallint'],
  ['uint32', 'integer'],
  ['float32', 'float'],
  ['float64', 'double'],
  ['string', 'varchar'],
  ['*string', 'varchar'],
  ['bool', 'boolean'],
  ['time.Time', 'timestamptz'],
  ['*time.Time', 'timestamptz'],
  ['time.Duration', 'interval'],
  ['gorm.DeletedAt', 'timestamptz'],
  ['sql.NullString', 'varchar'],
  ['sql.NullInt64', 'bigint'],
  ['sql.NullInt32', 'integer'],
  ['sql.NullBool', 'boolean'],
  ['sql.NullTime', 'timestamptz'],
  ['sql.NullFloat64', 'double'],
  ['sql.Null[string]', 'varchar'],
  ['uuid.UUID', 'uuid'],
  ['[]byte', 'binary'],
  ['[]string', 'varchar[]'],
  ['[]*time.Time', 'timestamptz[]'],
  ['map[string]interface{}', 'json'],
  ['datatypes.JSON', 'json'],
  ['json.RawMessage', 'json'],
  ['decimal.Decimal', 'decimal'],
  ['primitive.ObjectID', 'objectid'],
  ['varchar(120)', 'varchar(120)'],
  ['json', 'json'],
  ['strings', 'json'],
], src('gorm', 'ent'));

table('Rust: SeaORM / Diesel', [
  ['i16', 'smallint'],
  ['i32', 'integer'],
  ['i64', 'bigint'],
  ['u16', 'smallint'],
  ['u64', 'bigint'],
  ['f32', 'float'],
  ['f64', 'double'],
  ['String', 'varchar'],
  ['&str', 'varchar'],
  ['bool', 'boolean'],
  ['Option<i32>', 'integer'],
  ['Option<String>', 'varchar'],
  ['Vec<i32>', 'integer[]'],
  ['Vec<u8>', 'binary'],
  ['Option<Vec<String>>', 'varchar[]'],
  ['NaiveDate', 'date'],
  ['NaiveDateTime', 'datetime'],
  ['chrono::NaiveDateTime', 'datetime'],
  ['DateTime<Utc>', 'timestamptz'],
  ['chrono::DateTime<chrono::FixedOffset>', 'timestamptz'],
  ['DateTimeUtc', 'timestamptz'],
  ['DateTimeWithTimeZone', 'timestamptz'],
  ['Uuid', 'uuid'],
  ['Decimal', 'decimal'],
  ['rust_decimal::Decimal', 'decimal'],
  ['Json', 'json'],
  ['serde_json::Value', 'json'],
  ['Text', 'text'],
  ['String(StringLen::N(255))', 'varchar(255)'],
  ['Decimal(Some((10, 2)))', 'decimal(10,2)'],
  ['Char(Some(1))', 'char(1)'],
  ['JsonBinary', 'json'],
  ['TimestampWithTimeZone', 'timestamptz'],
  ['Float', 'float'],
  ['Int2', 'smallint'],
  ['Int4', 'integer'],
  ['Int8', 'bigint'],
  ['Float8', 'double'],
  ['Timestamptz', 'timestamptz'],
  ['Timestamp', 'datetime'],
  ['Bytea', 'binary'],
  ['Varchar(255)', 'varchar(255)'],
  ['Nullable<Text>', 'text'],
  ['Array<Text>', 'text[]'],
  ['diesel::sql_types::Integer', 'integer'],
], src('seaorm', 'diesel'));

table('GraphQL / DBML / Liquibase', [
  ['ID', 'varchar'],
  ['String!', 'varchar'],
  ['Int', 'integer'],
  ['Float', 'double'],
  ['Boolean', 'boolean'],
  ['DateTime', 'datetime'],
  ['JSON', 'json'],
  ['[Int!]', 'integer[]'],
  ['BigInt', 'bigint'],
  ['varchar', 'varchar'],
  ['"varchar"', 'varchar'],
  ['BIGINT', 'bigint'],
  ['java.sql.Types.VARCHAR(255)', 'varchar(255)'],
  ['TIMESTAMP WITH TIME ZONE', 'timestamptz'],
  ['currency', 'decimal'],
  ['CLOB', 'text'],
], src('graphql', 'dbml', 'liquibase'));

describe('context dependent spellings', () => {
  it('int / int8 are 64-bit / 8-bit in Go but 32 / 64-bit in SQL', () => {
    expect(lt('int').kind).toBe('integer');
    expect(lt('int', src('gorm')).kind).toBe('bigint');
    expect(lt('int8').kind).toBe('bigint');
    expect(lt('int8', src('ent')).kind).toBe('smallint');
    expect(lt('Int8', eng('clickhouse')).kind).toBe('smallint');
  });

  it('tinyint(1) is a boolean only on MySQL (or when the engine is unknown)', () => {
    expect(lt('tinyint(1)').kind).toBe('boolean');
    expect(lt('tinyint(1)', eng('mariadb')).kind).toBe('boolean');
    expect(lt('tinyint(1)', eng('sqlserver')).kind).toBe('smallint');
    expect(lt('bit(1)', eng('postgresql')).kind).toBe('binary');
    expect(lt('bit(8)').kind).toBe('binary');
  });

  it('float is 4 bytes in MySQL and JVM / .NET, 8 bytes elsewhere', () => {
    expect(lt('float').kind).toBe('double');
    expect(lt('float', eng('mysql')).kind).toBe('float');
    expect(lt('Float', { sources: ['prisma'], engine: 'mysql' }).kind).toBe('double');
    expect(lt('float', src('efcore')).kind).toBe('float');
    expect(lt('FloatField', src('peewee')).kind).toBe('float');
  });

  it('Date is a timestamp in JavaScript / java.util, a calendar date elsewhere', () => {
    expect(lt('Date').kind).toBe('date');
    expect(lt('Date', src('prisma')).kind).toBe('date');
    expect(lt('Date', src('mongoose')).kind).toBe('datetime');
    expect(lt('DATE', src('sequelize')).kind).toBe('datetime');
    expect(lt('DATE', eng('oracle')).kind).toBe('datetime');
    expect(lt('date', src('mongovalidator')).kind).toBe('datetime');
  });

  it('number, ID, long, timestamp, serial', () => {
    expect(lt('number').kind).toBe('integer');
    expect(lt('number', src('mongoose')).kind).toBe('double');
    expect(lt('NUMBER').kind).toBe('decimal');
    expect(lt('ID').kind).toBe('string');
    expect(lt('id', src('ecto')).kind).toBe('bigint');
    expect(lt('LONG', eng('oracle')).kind).toBe('text');
    expect(lt('timestamp', eng('sqlserver')).kind).toBe('binary');
    expect(lt('serial', eng('mysql'))).toMatchObject({ kind: 'bigint', autoIncrement: true });
  });
});

describe('logicalType details', () => {
  it('returns sizes and the raw spelling', () => {
    expect(lt('varchar(255)')).toEqual({ kind: 'string', length: 255, array: false, autoIncrement: false, raw: 'varchar(255)' });
    expect(lt('numeric(10,2)')).toEqual({ kind: 'decimal', precision: 10, scale: 2, array: false, autoIncrement: false, raw: 'numeric(10,2)' });
    expect(lt('')).toEqual({ kind: 'unknown', array: false, autoIncrement: false, raw: '' });
  });

  it('detects auto-increment from the type, identity clauses, generated integer keys and nextval defaults', () => {
    for (const t of ['serial', 'bigserial', 'smallserial', 'AutoField', 'BigAutoField', 'int identity(1,1)', 'INTEGER GENERATED BY DEFAULT AS IDENTITY', 'int AUTO_INCREMENT', 'bigincrements', 'IdentityField']) {
      expect(lt(t).autoIncrement, t).toBe(true);
    }
    expect(lt('Int', undefined, { generated: true, primaryKey: true }).autoIncrement).toBe(true);
    expect(lt('integer', undefined, { default: "nextval('users_id_seq'::regclass)" }).autoIncrement).toBe(true);
    expect(lt('Int', undefined, { default: 'autoincrement()' }).autoIncrement).toBe(true);
    expect(lt('uuid', undefined, { generated: true, primaryKey: true }).autoIncrement).toBe(false);
    expect(lt('Int', undefined, { generated: true }).autoIncrement).toBe(false);
    expect(lt('integer').autoIncrement).toBe(false);
  });

  it('enumRef wins and keeps the array flag', () => {
    expect(lt('Role', undefined, { enumRef: 'role' })).toEqual({ kind: 'enum', enumId: 'role', array: false, autoIncrement: false, raw: 'Role' });
    expect(lt('role[]', undefined, { enumRef: 'role' })).toMatchObject({ kind: 'enum', array: true });
    expect(lt('Role', undefined, { enumRef: 'role', isArray: true }).array).toBe(true);
  });

  it('Column.isArray marks arrays whatever the spelling', () => {
    expect(lt('String', undefined, { isArray: true })).toMatchObject({ kind: 'string', array: true });
    expect(lt('text[]', undefined, { isArray: true })).toMatchObject({ kind: 'text', array: true });
  });

  it('is case-insensitive and never throws on garbage', () => {
    expect(lt('VarChar(10)').kind).toBe(lt('VARCHAR(10)').kind);
    for (const t of ['(', ')', '<<>>', '[]', '| |', 'a(b(c', 'Map<', '{:array, :string}', '???', '*', '[[[[[[[[[[x]]]]]]]]]]']) {
      expect(() => lt(t)).not.toThrow();
    }
    for (const t of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(lt(t).kind).toBe('unknown');
  });

  it('untyped foreign keys take the referenced column type when the model is given', () => {
    const model = fakeModel([
      { id: 'users', engine: 'postgresql', columns: [column('id', 'serial', { primaryKey: true })] },
      { id: 'posts', columns: [column('author_id', '', { references: { entity: 'users', column: 'id' } })] },
    ]);
    const fk = model.entities[1].columns[0];
    expect(logicalType(fk).kind).toBe('unknown');
    expect(logicalType(fk, { model })).toMatchObject({ kind: 'integer', autoIncrement: false, raw: '' });
  });
});

describe('real parser output', () => {
  it('SQL DDL', () => {
    const r = sqlParser.parse({
      path: 'schema.sql',
      text: `CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL,
  balance NUMERIC(10,2),
  tags TEXT[],
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
);
CREATE TABLE [dbo].[orders] ([id] [int] IDENTITY(1,1) NOT NULL, [note] [nvarchar](max) NULL, CONSTRAINT [PK_orders] PRIMARY KEY CLUSTERED ([id]));`,
    });
    const cols = r.entities.flatMap((e) => e.columns.map((c) => [c.name, formatLogicalType(logicalType(c)), logicalType(c).autoIncrement]));
    expect(cols).toEqual([
      ['id', 'integer', true],
      ['email', 'varchar(255)', false],
      ['balance', 'decimal(10,2)', false],
      ['tags', 'text[]', false],
      ['created_at', 'timestamptz', false],
      ['id', 'integer', true],
      ['note', 'text', false],
    ]);
  });

  it('Prisma', () => {
    const r = prismaParser.parse({
      path: 'schema.prisma',
      text: `model User {
  id    Int      @id @default(autoincrement())
  email String   @db.VarChar(120)
  tags  String[]
  at    DateTime @db.Timestamptz(6)
}`,
    });
    const ctx = src('prisma');
    expect(r.entities[0].columns.map((c) => formatLogicalType(logicalType(c, ctx)))).toEqual(['integer', 'varchar(120)', 'varchar[]', 'timestamptz']);
    expect(logicalType(r.entities[0].columns[0], ctx).autoIncrement).toBe(true);
  });

  it('Django', () => {
    const r = djangoParser.parse({
      path: 'app/models.py',
      text: `from django.db import models

class Post(models.Model):
    title = models.CharField(max_length=200)
    body = models.TextField()
    published = models.DateTimeField(null=True)
`,
    });
    const ctx = src('django');
    expect(r.entities[0].columns.map((c) => [c.name, formatLogicalType(logicalType(c, ctx)), logicalType(c, ctx).autoIncrement])).toEqual([
      ['id', 'bigint', true],
      ['title', 'varchar', false],
      ['body', 'text', false],
      ['published', 'datetime', false],
    ]);
  });

  it('GORM', () => {
    const r = gormParser.parse({
      path: 'models/user.go',
      text: `package models

import "gorm.io/gorm"

type User struct {
	gorm.Model
	Name  string \`gorm:"size:100"\`
	Age   *int
	Tags  []string \`gorm:"type:text[]"\`
}
`,
    });
    const ctx = src('gorm');
    const byName = new Map(r.entities[0].columns.map((c) => [c.name, logicalType(c, ctx)]));
    expect(byName.get('id')).toMatchObject({ kind: 'bigint', autoIncrement: true });
    expect(formatLogicalType(byName.get('name')!)).toBe('varchar(100)');
    expect(byName.get('age')?.kind).toBe('bigint');
    expect(formatLogicalType(byName.get('tags')!)).toBe('text[]');
    expect(byName.get('created_at')?.kind).toBe('timestamptz');
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// SQL rendering
// ─────────────────────────────────────────────────────────────────────────────────────────────

const DIALECTS: SqlDialect[] = ['postgresql', 'mysql', 'sqlite', 'sqlserver'];

/** `[type, postgresql, mysql, sqlite, sqlserver]` */
const RENDER: [string, string, string, string, string][] = [
  ['varchar(255)', 'varchar(255)', 'varchar(255)', 'varchar(255)', 'nvarchar(255)'],
  ['String', 'varchar', 'varchar(255)', 'text', 'nvarchar(255)'],
  ['varchar(10000)', 'varchar(10000)', 'varchar(10000)', 'varchar(10000)', 'nvarchar(max)'],
  ['text', 'text', 'text', 'text', 'nvarchar(max)'],
  ['char(2)', 'char(2)', 'char(2)', 'char(2)', 'nchar(2)'],
  ['smallint', 'smallint', 'smallint', 'integer', 'smallint'],
  ['Int', 'integer', 'int', 'integer', 'int'],
  ['bigint', 'bigint', 'bigint', 'integer', 'bigint'],
  ['real', 'real', 'float', 'real', 'real'],
  ['double precision', 'double precision', 'double', 'real', 'float'],
  ['numeric(10,2)', 'numeric(10,2)', 'decimal(10,2)', 'numeric(10,2)', 'decimal(10,2)'],
  ['decimal(8)', 'numeric(8)', 'decimal(8)', 'numeric(8)', 'decimal(8)'],
  ['Decimal', 'numeric', 'decimal(65,30)', 'numeric', 'decimal(32,16)'],
  ['boolean', 'boolean', 'boolean', 'boolean', 'bit'],
  ['date', 'date', 'date', 'date', 'date'],
  ['time', 'time', 'time', 'time', 'time'],
  ['timestamp', 'timestamp', 'datetime', 'datetime', 'datetime2'],
  ['timestamptz', 'timestamptz', 'datetime', 'datetime', 'datetimeoffset'],
  ['interval', 'interval', 'time', 'text', 'time'],
  ['uuid', 'uuid', 'char(36)', 'text', 'uniqueidentifier'],
  ['json', 'jsonb', 'json', 'text', 'nvarchar(max)'],
  ['bytea', 'bytea', 'longblob', 'blob', 'varbinary(max)'],
  ['binary(16)', 'bytea', 'varbinary(16)', 'blob', 'varbinary(16)'],
  ['ObjectId', 'char(24)', 'char(24)', 'text', 'char(24)'],
  ['text[]', 'text[]', 'json', 'text', 'nvarchar(max)'],
  ['List<Integer>', 'integer[]', 'json', 'text', 'nvarchar(max)'],
  ['geometry', 'text', 'text', 'text', 'nvarchar(max)'],
];

describe('sqlType', () => {
  it.each(RENDER)('%s', (type, ...expected) => {
    const t = lt(type);
    expect(DIALECTS.map((d) => sqlType(t, d))).toEqual(expected);
  });

  it('renders enums with the options', () => {
    const t = lt('Role', undefined, { enumRef: 'role' });
    expect(sqlType(t, 'postgresql', { enumName: '"Role"' })).toBe('"Role"');
    expect(sqlType(t, 'postgresql')).toBe('text');
    expect(sqlType(t, 'mysql', { enumValues: ['admin', "o'brien"] })).toBe("enum('admin','o''brien')");
    expect(sqlType(t, 'mysql')).toBe('varchar(255)');
    expect(sqlType(t, 'sqlite', { enumValues: ['a'] })).toBe('text');
    expect(sqlType(t, 'sqlserver')).toBe('nvarchar(255)');
    expect(sqlType({ ...t, array: true }, 'postgresql', { enumName: 'role' })).toBe('role[]');
  });

  it('never renders the auto-increment clause', () => {
    expect(DIALECTS.map((d) => sqlType(lt('serial'), d))).toEqual(['integer', 'int', 'integer', 'int']);
  });
});

describe('identityColumnSql', () => {
  it.each([
    ['serial', 'integer GENERATED BY DEFAULT AS IDENTITY', 'int AUTO_INCREMENT', 'integer', 'int IDENTITY(1,1)'],
    ['bigserial', 'bigint GENERATED BY DEFAULT AS IDENTITY', 'bigint AUTO_INCREMENT', 'integer', 'bigint IDENTITY(1,1)'],
    ['smallserial', 'smallint GENERATED BY DEFAULT AS IDENTITY', 'smallint AUTO_INCREMENT', 'integer', 'smallint IDENTITY(1,1)'],
    ['uuid', 'uuid', 'char(36)', 'text', 'uniqueidentifier'],
  ])('%s', (type, ...expected) => {
    expect(DIALECTS.map((d) => identityColumnSql(lt(type), d))).toEqual(expected);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('sameLogicalType / typeDifference', () => {
  const same = (a: string, b: string, ca?: LogicalTypeContext, cb?: LogicalTypeContext) => sameLogicalType(lt(a, ca), lt(b, cb));
  const diff = (a: string, b: string) => typeDifference(lt(a), lt(b));

  it('treats spellings of the same type as equal across technologies', () => {
    expect(same('integer', 'Int')).toBe(true);
    expect(same('int4', 'IntegerField')).toBe(true);
    expect(same('serial', 'Integer')).toBe(true);
    expect(same('varchar(100)', 'String')).toBe(true);
    expect(same('varchar(100)', 'varchar(255)')).toBe(true);
    expect(same('text', 'String')).toBe(true);
    expect(same('real', 'double precision')).toBe(true);
    expect(same('Guid', 'uuid')).toBe(true);
    expect(same('time.Time', 'timestamptz')).toBe(true);
    expect(same('Date', 'timestamp', src('mongoose'))).toBe(true);
    expect(same('numeric(10,2)', 'BigDecimal')).toBe(true);
    expect(same('text[]', 'List<String>')).toBe(true);
    expect(same('tsvector', 'TSVECTOR')).toBe(true);
  });

  it('tells different types apart', () => {
    expect(same('integer', 'bigint')).toBe(false);
    expect(same('timestamp', 'timestamptz')).toBe(false);
    expect(same('text', 'text[]')).toBe(false);
    expect(same('uuid', 'varchar(36)')).toBe(false);
    expect(same('tsvector', 'text')).toBe(false);
    expect(sameLogicalType(lt('A', undefined, { enumRef: 'a' }), lt('B', undefined, { enumRef: 'b' }))).toBe(false);
    expect(sameLogicalType(lt('A', undefined, { enumRef: 'a' }), lt('enum'))).toBe(true);
  });

  it('describes differences', () => {
    expect(diff('varchar(100)', 'varchar(255)')).toBe('varchar(100) -> varchar(255)');
    expect(diff('integer', 'bigint')).toBe('integer -> bigint');
    expect(diff('numeric(10,2)', 'numeric(12,2)')).toBe('decimal(10,2) -> decimal(12,2)');
    expect(diff('text', 'text[]')).toBe('text -> text[]');
    expect(diff('varchar(100)', 'text')).toBe('varchar(100) -> text');
    expect(diff('point', 'polygon')).toBe('point -> polygon');
    expect(diff('Int', 'int4')).toBeUndefined();
    expect(diff('varchar(100)', 'String')).toBeUndefined();
    expect(diff('serial', 'integer')).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Dialects
// ─────────────────────────────────────────────────────────────────────────────────────────────

describe('dialects', () => {
  it('dialectForEngine', () => {
    expect(dialectForEngine('postgresql')).toBe('postgresql');
    expect(dialectForEngine('cockroachdb')).toBe('postgresql');
    expect(dialectForEngine('mariadb')).toBe('mysql');
    expect(dialectForEngine('mysql')).toBe('mysql');
    expect(dialectForEngine('sqlite')).toBe('sqlite');
    expect(dialectForEngine('sqlserver')).toBe('sqlserver');
    expect(dialectForEngine('mongodb')).toBeUndefined();
    expect(dialectForEngine(undefined)).toBeUndefined();
  });

  it('dialectForModel picks the most used engine, then the detected one, then postgresql', () => {
    expect(dialectForModel(fakeModel([]))).toBe('postgresql');
    expect(dialectForModel(fakeModel([], ['mongodb', 'mariadb']))).toBe('mysql');
    expect(
      dialectForModel(
        fakeModel(
          [
            { id: 'a', engine: 'sqlite', columns: [] },
            { id: 'b', engine: 'sqlserver', columns: [] },
            { id: 'c', engine: 'sqlserver', columns: [] },
          ],
          ['postgresql'],
        ),
      ),
    ).toBe('sqlserver');
  });
});

function fakeModel(entities: { id: string; engine?: EngineId; columns: Column[] }[], engines: EngineId[] = []): SchemaModel {
  return {
    version: 1,
    generatedAt: '',
    workspaceName: 'test',
    entities: entities.map((e) => ({
      id: e.id,
      name: e.id,
      kind: 'table',
      modelNames: [],
      columns: e.columns,
      indexes: [],
      sources: ['sql'],
      files: [],
      ...(e.engine ? { engine: e.engine } : {}),
    })),
    relations: [],
    enums: [],
    engines: engines.map((id) => ({ id, label: id, category: 'relational', evidence: [] })),
    sources: [],
    warnings: [],
    stats: { filesFound: 0, filesRead: 0, filesParsed: 0, durationMs: 0, truncated: false },
  };
}
