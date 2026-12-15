/**
 * SQLAlchemy 2.0 generator: typed declarative models (`DeclarativeBase`, `Mapped[...]`,
 * `mapped_column`) with `__tablename__`, explicit column names where the Python attribute differs,
 * `ForeignKey(ondelete=…)` / `ForeignKeyConstraint` for composite keys, `relationship()` on both
 * sides with `back_populates` (plus `foreign_keys` / `remote_side` when the join is ambiguous or
 * self-referential), and many-to-many relations through a Core association `Table` (`secondary=`)
 * when the join table holds only the two foreign keys.
 *
 * Uses `import sqlalchemy as sa`, so table names such as `text` or `index` never clash with imports.
 */

import type { SchemaModel } from '../model';
import { pluralize, snakeCase } from '../naming';
import {
  analyzeSchema,
  dq,
  headerLines,
  identifier,
  modelNameRequests,
  oneLine,
  pyDocstring,
  relationStem,
  Scope,
  skippedTodos,
  takeNames,
  type CodegenOptions,
  type GenColumn,
  type GenForeignKey,
  type GenManyToMany,
  type GenTable,
} from './common';

/** Python keywords and builtins that cannot (or should not) be attribute / class names. */
export const PYTHON_RESERVED = new Set(
  `False None True and as assert async await break class continue def del elif else except finally for from global if import
   in is lambda nonlocal not or pass raise return try while with yield match case type`.split(/\s+/),
);

/**
 * Attribute names SQLAlchemy's declarative base reserves, plus module-level names the class body
 * uses (a `uuid` attribute would shadow the `uuid` module in later annotations).
 */
const DECLARATIVE_RESERVED = new Set(['metadata', 'registry', 'sa', 'Mapped', 'mapped_column', 'relationship', 'postgresql', 'datetime', 'decimal', 'uuid', 'Optional', 'Any', 'list']);
const MODULE_NAMES = ['sa', 'postgresql', 'DeclarativeBase', 'Mapped', 'mapped_column', 'relationship', 'Base', 'Optional', 'Any', 'datetime', 'decimal', 'uuid'];

interface ClassInfo {
  table: GenTable;
  name: string;
  attrs: Map<string, string>;
  scope: Scope;
  /** Pure join table rendered as a Core `Table` (no class). */
  assoc?: string;
}

export function generateSqlAlchemy(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const todos = [...s.todos, ...skippedTodos(s, 'SQLAlchemy')];
  const scope = new Scope(PYTHON_RESERVED, (n) => `${n}_`);
  for (const n of MODULE_NAMES) scope.claim(n);
  const imports = { typing: new Set<string>(), modules: new Set<string>(), postgresql: false };

  const infos = new Map<GenTable, ClassInfo>();
  const assocOnly = (t: GenTable) => {
    const m = t.joinOf;
    return !!m && m.aKey.fromColumns.length === 1 && m.bKey.fromColumns.length === 1 && !t.columns.some((c) => c.todos.length);
  };
  // Class names the source declares are allocated before names derived from table names.
  const classNames = takeNames(scope, modelNameRequests(s.tables.filter((t) => !assocOnly(t))));
  for (const t of s.tables) {
    const info: ClassInfo = { table: t, name: '', attrs: new Map(), scope: new Scope(new Set([...PYTHON_RESERVED, ...DECLARATIVE_RESERVED]), (n) => `${n}_`) };
    if (assocOnly(t)) info.assoc = scope.take(identifier(`${snakeCase(t.name) || 'join'}_table`, 't'));
    else info.name = classNames.get(t)!;
    for (const c of t.columns) info.attrs.set(c.name, info.scope.take(identifier(snakeCase(c.name) || c.name, 'c')));
    infos.set(t, info);
  }
  const className = (t: GenTable) => infos.get(t)!.name;
  const qualifiedTable = (t: GenTable) => (t.schema ? `${t.schema}.${t.name}` : t.name);

  // Relationship attribute names (forward then backward), allocated per class.
  const forward = new Map<GenForeignKey, string>();
  const backward = new Map<GenForeignKey, string>();
  for (const t of s.tables) {
    const info = infos.get(t)!;
    if (info.assoc) continue;
    for (const fk of t.outgoing) {
      if (infos.get(fk.to)!.assoc) continue;
      const stem = relationStem(fk, className(fk.to));
      forward.set(fk, info.scope.take(identifier(snakeCase(stem), 'r'), [`${snakeCase(stem)}_rel`]));
    }
  }
  for (const t of s.tables) {
    const info = infos.get(t)!;
    if (info.assoc) continue;
    for (const fk of t.incoming) {
      if (infos.get(fk.from)!.assoc || !forward.has(fk)) continue;
      const from = className(fk.from);
      const base = fk.oneToOne ? from : pluralize(from);
      const stem = fk.ambiguous || fk.from === fk.to ? `${forward.get(fk)}_${base}` : base;
      backward.set(fk, info.scope.take(identifier(snakeCase(stem), 'r')));
    }
  }
  const m2mNames = new Map<GenManyToMany, [string, string]>();
  for (const t of s.tables) {
    const m = t.joinOf;
    if (!m || !infos.get(t)!.assoc) continue;
    const a = infos.get(m.a)!;
    const b = infos.get(m.b)!;
    const aName = a.scope.take(snakeCase(pluralize(b.name)));
    const bName = b.scope.take(snakeCase(pluralize(a.name)), m.a === m.b ? [`${snakeCase(pluralize(a.name))}_inverse`] : []);
    m2mNames.set(m, [aName, bName]);
  }

  const blocks: string[] = [];
  // Association tables first: classes refer to them by variable.
  for (const t of s.tables) {
    const info = infos.get(t)!;
    if (!info.assoc) continue;
    const lines: string[] = [];
    for (const todo of t.todos) lines.push(`# TODO: ${oneLine(todo)}`);
    lines.push(`${info.assoc} = sa.Table(`, `    ${dq(t.name)},`, '    Base.metadata,');
    for (const c of t.columns) {
      const fk = t.outgoing.find((f) => f.fromColumns[0] === c.name);
      const args = [dq(c.name), saType(c, s.dialect, imports)];
      if (fk) args.push(foreignKeyCall(fk, qualifiedTable));
      if (t.primaryKey.includes(c.name)) args.push('primary_key=True');
      else if (!c.column.nullable) args.push('nullable=False');
      lines.push(`    sa.Column(${args.join(', ')}),`);
    }
    if (t.schema) lines.push(`    schema=${dq(t.schema)},`);
    lines.push(')');
    blocks.push(lines.join('\n'));
  }

  for (const t of s.tables) {
    const info = infos.get(t)!;
    if (info.assoc) continue;
    const lines: string[] = [];
    for (const todo of t.todos) lines.push(`# TODO: ${oneLine(todo)}`);
    lines.push(`class ${info.name}(Base):`);
    if (t.entity.comment && !t.synthetic) lines.push(`    ${pyDocstring(t.entity.comment)}`, '');
    lines.push(`    __tablename__ = ${dq(t.name)}`);
    const args = tableArgs(t, qualifiedTable);
    if (args.length) {
      lines.push('    __table_args__ = (');
      for (const a of args) lines.push(`        ${a},`);
      lines.push('    )');
    }
    lines.push('');
    const singlePk = t.primaryKey.length === 1 ? t.primaryKey[0] : undefined;
    for (const c of t.columns) {
      const fk = t.outgoing.find((f) => f.fromColumns.length === 1 && f.fromColumns[0] === c.name);
      lines.push(...columnLines(c, info, fk, c.name === singlePk, s.dialect, imports, qualifiedTable));
    }
    const rels: string[] = [];
    for (const fk of t.outgoing) {
      const field = forward.get(fk);
      if (!field) continue;
      const target = className(fk.to);
      const opts = [`back_populates=${dq(backward.get(fk)!)}`];
      const self = fk.from === fk.to;
      if (fk.ambiguous || self) opts.push(`foreign_keys=${listArg(fk.fromColumns.map((c) => info.attrs.get(c)!), info.name)}`);
      if (self) opts.push(`remote_side=${listArg(fk.toColumns.map((c) => info.attrs.get(c)!), info.name)}`);
      const type = fk.optional ? `Optional[${dq(target)}]` : dq(target);
      imports.typing.add('Optional');
      rels.push(`    ${field}: Mapped[${type}] = relationship(${opts.join(', ')})${fk.inferred ? '  # TODO: inferred from the column name, no foreign key declared' : ''}`);
    }
    for (const fk of t.incoming) {
      const field = backward.get(fk);
      if (!field) continue;
      const from = infos.get(fk.from)!;
      const opts = [`back_populates=${dq(forward.get(fk)!)}`];
      if (fk.ambiguous || fk.from === fk.to) opts.push(`foreign_keys=${listArg(fk.fromColumns.map((c) => from.attrs.get(c)!), from.name)}`);
      const type = fk.oneToOne ? `Optional[${dq(from.name)}]` : `list[${dq(from.name)}]`;
      rels.push(`    ${field}: Mapped[${type}] = relationship(${opts.join(', ')})`);
    }
    for (const m of t.manyToMany) {
      const names = m2mNames.get(m);
      if (!names) continue;
      const assoc = infos.get(m.join)!.assoc!;
      const sides: [GenTable, string, string, GenForeignKey, GenForeignKey][] = [];
      if (m.a === t) sides.push([m.b, names[0], names[1], m.aKey, m.bKey]);
      if (m.b === t) sides.push([m.a, names[1], names[0], m.bKey, m.aKey]);
      for (const [other, field, back, mine, theirs] of sides) {
        const opts = [`secondary=${assoc}`, `back_populates=${dq(back)}`];
        if (m.a === m.b) {
          // Lambdas, not strings: SQLAlchemy evaluates string joins against the class registry, where
          // the module-level association Table variable is not visible.
          opts.push(`primaryjoin=lambda: ${info.name}.${info.attrs.get(mine.toColumns[0])} == ${tableColumn(assoc, mine.fromColumns[0])}`);
          opts.push(`secondaryjoin=lambda: ${info.name}.${info.attrs.get(theirs.toColumns[0])} == ${tableColumn(assoc, theirs.fromColumns[0])}`);
        }
        rels.push(`    ${field}: Mapped[list[${dq(className(other))}]] = relationship(${opts.join(', ')})`);
      }
    }
    if (rels.length) lines.push('', ...rels);
    blocks.push(lines.join('\n'));
  }

  const out: string[] = [];
  for (const line of headerLines(s, 'SQLAlchemy 2.0 models')) out.push(`# ${line}`);
  for (const todo of todos) out.push(`# TODO: ${oneLine(todo)}`);
  out.push('');
  const std = [...imports.modules].sort();
  for (const m of std) out.push(`import ${m}`);
  if (imports.typing.size) out.push(`from typing import ${[...imports.typing].sort().join(', ')}`);
  if (std.length || imports.typing.size) out.push('');
  out.push('import sqlalchemy as sa');
  if (imports.postgresql) out.push('from sqlalchemy.dialects import postgresql');
  out.push('from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship', '', '', 'class Base(DeclarativeBase):', '    pass');
  for (const b of blocks) out.push('', '', b);
  return `${out.join('\n')}\n`;
}

/** `table.c.name`, or `table.c["name"]` when the column name is not a usable attribute. */
function tableColumn(table: string, column: string): string {
  return /^[A-Za-z_]\w*$/.test(column) && !PYTHON_RESERVED.has(column) ? `${table}.c.${column}` : `${table}.c[${dq(column)}]`;
}

function listArg(attrs: string[], cls: string): string {
  return attrs.length === 1 ? dq(`${cls}.${attrs[0]}`) : dq(`[${attrs.map((a) => `${cls}.${a}`).join(', ')}]`);
}

function foreignKeyCall(fk: GenForeignKey, qualifiedTable: (t: GenTable) => string): string {
  const opts: string[] = [];
  if (fk.onDelete) opts.push(`ondelete=${dq(fk.onDelete)}`);
  if (fk.onUpdate) opts.push(`onupdate=${dq(fk.onUpdate)}`);
  return `sa.ForeignKey(${[dq(`${qualifiedTable(fk.to)}.${fk.toColumns[0]}`), ...opts].join(', ')})`;
}

function tableArgs(t: GenTable, qualifiedTable: (t: GenTable) => string): string[] {
  const out: string[] = [];
  for (const fk of t.outgoing) {
    if (fk.fromColumns.length === 1) continue;
    const opts = [`[${fk.fromColumns.map(dq).join(', ')}]`, `[${fk.toColumns.map((c) => dq(`${qualifiedTable(fk.to)}.${c}`)).join(', ')}]`];
    if (fk.relation?.kind === 'foreign-key' && fk.relation.name && !fk.relation.sources.includes('prisma')) opts.push(`name=${dq(fk.relation.name)}`);
    if (fk.onDelete) opts.push(`ondelete=${dq(fk.onDelete)}`);
    if (fk.onUpdate) opts.push(`onupdate=${dq(fk.onUpdate)}`);
    out.push(`sa.ForeignKeyConstraint(${opts.join(', ')})`);
  }
  for (const u of t.uniques) out.push(`sa.UniqueConstraint(${[...u.columns.map(dq), ...(u.name ? [`name=${dq(u.name)}`] : [])].join(', ')})`);
  for (const ix of t.indexes) out.push(`sa.Index(${[dq(ix.name ?? `ix_${t.name}_${ix.columns.join('_')}`), ...ix.columns.map(dq)].join(', ')})`);
  const kw: string[] = [];
  if (t.schema) kw.push(`${dq('schema')}: ${dq(t.schema)}`);
  if (kw.length) out.push(`{${kw.join(', ')}}`);
  return out;
}

interface Imports {
  typing: Set<string>;
  modules: Set<string>;
  postgresql: boolean;
}

function columnLines(
  c: GenColumn,
  info: ClassInfo,
  fk: GenForeignKey | undefined,
  singlePk: boolean,
  dialect: string,
  imports: Imports,
  qualifiedTable: (t: GenTable) => string,
): string[] {
  const attr = info.attrs.get(c.name)!;
  const py = pythonType(c, imports);
  const nullable = c.column.nullable && !c.column.primaryKey;
  if (nullable) imports.typing.add('Optional');
  const args: string[] = [];
  if (attr !== c.name) args.push(dq(c.name));
  args.push(saType(c, dialect, imports));
  if (fk) args.push(foreignKeyCall(fk, qualifiedTable));
  if (c.column.primaryKey) args.push('primary_key=True');
  const integer = c.type.kind === 'smallint' || c.type.kind === 'integer' || c.type.kind === 'bigint';
  if (singlePk && integer && !c.autoIncrement) args.push('autoincrement=False');
  if (!singlePk && c.autoIncrement && integer) args.push('autoincrement=True');
  if (c.column.unique && !singlePk) args.push('unique=True');
  const def = serverDefault(c, dialect, imports);
  if (def) args.push(def);
  if (c.column.comment) args.push(`comment=${dq(c.column.comment)}`);
  const notes = c.todos.map(oneLine);
  const line = `    ${attr}: Mapped[${nullable ? `Optional[${py}]` : py}] = mapped_column(${args.join(', ')})`;
  return [notes.length ? `${line}  # TODO: ${notes.join('; ')}` : line];
}

function serverDefault(c: GenColumn, dialect: string, imports: Imports): string | undefined {
  const d = c.default;
  if (!d) return undefined;
  const t = c.type;
  // A string server_default is written as a quoted literal. MySQL only accepts literal defaults of
  // text / JSON / BLOB columns as an expression in parentheses (`DEFAULT ('{}')`, MySQL 8.0.13+).
  const literal = (value: string): string =>
    dialect === 'mysql' && (t.array || t.kind === 'json' || t.kind === 'text' || t.kind === 'binary' || t.kind === 'unknown')
      ? `server_default=sa.text(${dq(`('${value.replace(/\\/g, '\\\\').replace(/'/g, "''")}')`)})`
      : `server_default=${dq(value)}`;
  switch (d.kind) {
    case 'now':
      return 'server_default=sa.func.now()';
    case 'uuid':
      if (d.expression) return `server_default=sa.text(${dq(d.expression)})`;
      imports.modules.add('uuid');
      // Generated in Python, as the source does; text columns store the uuid's string form.
      return t.kind === 'uuid' ? 'default=uuid.uuid4' : 'default=lambda: str(uuid.uuid4())';
    case 'string':
      return literal(d.value);
    case 'number':
      return `server_default=sa.text(${dq(d.text)})`;
    case 'boolean':
      return `server_default=${d.value ? 'sa.true()' : 'sa.false()'}`;
    case 'json':
      return literal(d.text);
    case 'emptyArray':
      return dialect === 'postgresql' ? `server_default=sa.text(${dq("'{}'")})` : literal('[]');
    case 'null':
    case 'unsupported':
      return undefined;
    case 'expression':
      return `server_default=sa.text(${dq(d.sql)})`;
  }
}

function pythonType(c: GenColumn, imports: Imports): string {
  const t = c.type;
  let py: string;
  switch (t.kind) {
    case 'smallint':
    case 'integer':
    case 'bigint':
      py = 'int';
      break;
    case 'float':
    case 'double':
      py = 'float';
      break;
    case 'decimal':
      imports.modules.add('decimal');
      py = 'decimal.Decimal';
      break;
    case 'boolean':
      py = 'bool';
      break;
    case 'date':
      imports.modules.add('datetime');
      py = 'datetime.date';
      break;
    case 'time':
      imports.modules.add('datetime');
      py = 'datetime.time';
      break;
    case 'datetime':
    case 'timestamptz':
      imports.modules.add('datetime');
      py = 'datetime.datetime';
      break;
    case 'interval':
      imports.modules.add('datetime');
      py = 'datetime.timedelta';
      break;
    case 'uuid':
      imports.modules.add('uuid');
      py = 'uuid.UUID';
      break;
    case 'json':
    case 'unknown':
      imports.typing.add('Any');
      py = 'Any';
      break;
    case 'binary':
      py = 'bytes';
      break;
    default:
      py = 'str';
  }
  return t.array ? `list[${py}]` : py;
}

function saType(c: GenColumn, dialect: string, imports: Imports): string {
  const t = c.type;
  const pg = dialect === 'postgresql';
  const scalar = (): string => {
    switch (t.kind) {
      case 'string':
        if (t.length) return `sa.String(${t.length})`;
        if (pg && /^String$/.test(t.raw.trim())) return 'sa.Text';
        return dialect === 'mysql' ? 'sa.String(255)' : 'sa.String';
      case 'text':
        return 'sa.Text';
      case 'char':
        return `sa.CHAR(${t.length ?? 1})`;
      case 'smallint':
        return 'sa.SmallInteger';
      case 'integer':
        return 'sa.Integer';
      case 'bigint':
        return 'sa.BigInteger';
      case 'float':
        return 'sa.REAL';
      case 'double':
        return 'sa.Double';
      case 'decimal':
        return t.precision !== undefined ? `sa.Numeric(${t.precision}, ${t.scale ?? 0})` : 'sa.Numeric';
      case 'boolean':
        return 'sa.Boolean';
      case 'date':
        return 'sa.Date';
      case 'time':
        return 'sa.Time';
      case 'datetime':
        return 'sa.DateTime';
      case 'timestamptz':
        return 'sa.DateTime(timezone=True)';
      case 'interval':
        return 'sa.Interval';
      case 'uuid':
        return 'sa.Uuid';
      case 'json':
        if (pg && !c.plainJson) {
          imports.postgresql = true;
          return 'postgresql.JSONB';
        }
        return 'sa.JSON';
      case 'binary':
        return 'sa.LargeBinary';
      case 'enum':
        if (c.enum) return `sa.Enum(${[...c.enum.values.map(dq), `name=${dq(c.enum.name)}`].join(', ')})`;
        return 'sa.String';
      case 'objectid':
        return 'sa.String(24)';
      case 'unknown':
        return 'sa.Text';
    }
  };
  if (!t.array) return scalar();
  if (pg) {
    imports.postgresql = true;
    return `postgresql.ARRAY(${scalar()})`;
  }
  c.todos.push(`array column: ${dialect} has no array type, stored as JSON`);
  return 'sa.JSON';
}
