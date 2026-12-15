/**
 * Drizzle ORM schema generator (`schema.ts`).
 *
 * Picks `drizzle-orm/pg-core`, `mysql-core` or `sqlite-core` from the detected engine. Every table
 * and column is declared with its real database name (`pgTable('order_items', { orderId:
 * bigint('order_id', …) })`); keys of the column objects are camelCase. Single-column foreign keys
 * use `.references()`, composite or named ones the `foreignKey()` constraint, and `relations()`
 * declares both sides of every foreign key (with a `relationName` when ambiguous) so the
 * relational query API works. Many-to-many relations go through their join table, as in Drizzle.
 */

import type { SchemaModel } from '../model';
import { camelCase, pluralize, singularize } from '../naming';
import {
  analyzeSchema,
  headerLines,
  identifier,
  oneLine,
  relationStem,
  Scope,
  skippedTodos,
  sq,
  takeNames,
  type CodegenOptions,
  type GenColumn,
  type GenEnum,
  type GenForeignKey,
  type GenSchema,
  type GenTable,
  type ReferentialAction,
} from './common';

/** JavaScript reserved words (and globals worth not shadowing) that cannot be `const` names. */
export const JS_RESERVED = new Set(
  `break case catch class const continue debugger default delete do else enum export extends false finally for function if
   import in instanceof new null return super switch this throw true try typeof var void while with yield let static
   implements interface package private protected public await arguments eval undefined NaN Infinity Object String Number
   Boolean Date Array Map Set Symbol Error JSON Math Promise`.split(/\s+/),
);

type Dialect = 'pg' | 'mysql' | 'sqlite';

interface TableInfo {
  table: GenTable;
  varName: string;
  keys: Map<string, string>;
}

const ACTION: Readonly<Record<ReferentialAction, string>> = {
  CASCADE: 'cascade',
  'SET NULL': 'set null',
  'SET DEFAULT': 'set default',
  RESTRICT: 'restrict',
  'NO ACTION': 'no action',
};

export function generateDrizzle(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const dialect: Dialect = s.dialect === 'mysql' ? 'mysql' : s.dialect === 'sqlite' ? 'sqlite' : 'pg';
  const core = dialect === 'pg' ? 'pg-core' : dialect === 'mysql' ? 'mysql-core' : 'sqlite-core';
  const tableFn = dialect === 'pg' ? 'pgTable' : dialect === 'mysql' ? 'mysqlTable' : 'sqliteTable';
  const todos = [...s.todos, ...skippedTodos(s, 'Drizzle')];
  if (s.dialect === 'sqlserver') todos.push('Drizzle has no SQL Server dialect: generated with pg-core types, adapt them before use');

  const imports = new Set<string>([tableFn]);
  const ormImports = new Set<string>();
  const scope = new Scope(JS_RESERVED, (n) => `${n}Table`);
  for (const n of ['relations', 'sql', 'customType']) scope.claim(n);

  const enumVars = new Map<GenEnum, string>();
  if (dialect === 'pg') for (const en of s.enums) enumVars.set(en, scope.take(identifier(`${camelCase(en.name)}Enum`, 'e')));

  // Table variables a Drizzle source declares are allocated before names derived from table names.
  const varNames = takeNames(
    scope,
    s.tables.map((t) => {
      const fromDrizzle = t.entity.sources.includes('drizzle') ? t.entity.modelNames.find((m) => /^[a-z_$][\w$]*$/i.test(m)) : undefined;
      return { key: t, base: identifier(fromDrizzle ?? (camelCase(t.name) || t.name), 't'), declared: !!fromDrizzle };
    }),
  );
  const infos = new Map<GenTable, TableInfo>();
  for (const t of s.tables) {
    const varName = varNames.get(t)!;
    const keys = new Map<string, string>();
    const keyScope = new Scope();
    for (const c of t.columns) keys.set(c.name, keyScope.take(identifier(camelCase(c.name) || c.name, 'c')));
    infos.set(t, { table: t, varName, keys });
  }
  const schemaVars = new Map<string, string>();
  if (dialect === 'pg') {
    for (const t of s.tables) if (t.schema && !schemaVars.has(t.schema)) schemaVars.set(t.schema, scope.take(identifier(`${camelCase(t.schema)}Schema`, 's')));
  } else if (s.tables.some((t) => t.schema)) {
    todos.push(`table schemas (${[...new Set(s.tables.map((t) => t.schema).filter(Boolean))].join(', ')}) are not generated for ${dialect}`);
  }

  const customTypes = new Map<string, string>();
  const customDecls: string[] = [];
  const customType = (dataType: string, data: string): string => {
    let v = customTypes.get(dataType);
    if (!v) {
      v = scope.take(identifier(camelCase(dataType) || 'custom', 'c'));
      customTypes.set(dataType, v);
      customDecls.push(`const ${v} = customType<{ data: ${data} }>({\n  dataType() {\n    return ${sq(dataType)};\n  },\n});`);
    }
    return v;
  };

  // Tables.
  const blocks: string[] = [];
  for (const t of s.tables) {
    const info = infos.get(t)!;
    const lines: string[] = [];
    for (const todo of t.todos) lines.push(`// TODO: ${oneLine(todo)}`);
    const selfRef = t.outgoing.some((fk) => fk.to === t && useReferences(fk));
    const holder = t.schema && schemaVars.get(t.schema) ? `${schemaVars.get(t.schema)}.table` : tableFn;
    const head = `export const ${info.varName} = ${holder}(${sq(t.name)}, {`;
    lines.push(head);
    for (const c of t.columns) {
      const fk = t.outgoing.find((f) => f.fromColumns.length === 1 && f.fromColumns[0] === c.name && useReferences(f));
      const notes = [...c.todos];
      const expr = columnExpr(c, t, dialect, imports, enumVars, customType, notes, fk ? referenceCall(fk, infos, dialect) : undefined);
      if (c.column.comment) lines.push(`  /** ${oneLine(c.column.comment)} */`);
      lines.push(`  ${info.keys.get(c.name)}: ${expr},${notes.length ? ` // TODO: ${notes.map(oneLine).join('; ')}` : ''}`);
    }
    const extras: string[] = [];
    if (t.primaryKey.length > 1) {
      imports.add('primaryKey');
      extras.push(`primaryKey({ columns: [${t.primaryKey.map((c) => `t.${info.keys.get(c)}`).join(', ')}] })`);
    }
    for (const fk of t.outgoing) {
      if (useReferences(fk)) continue;
      imports.add('foreignKey');
      const target = infos.get(fk.to)!;
      const name = fk.relation?.kind === 'foreign-key' && fk.relation.name ? `, name: ${sq(fk.relation.name)}` : '';
      const foreign = fk.to === t ? 't' : target.varName;
      let call = `foreignKey({ columns: [${fk.fromColumns.map((c) => `t.${info.keys.get(c)}`).join(', ')}], foreignColumns: [${fk.toColumns
        .map((c) => `${foreign}.${target.keys.get(c)}`)
        .join(', ')}]${name} })`;
      if (fk.onDelete) call += `.onDelete(${sq(ACTION[fk.onDelete])})`;
      if (fk.onUpdate) call += `.onUpdate(${sq(ACTION[fk.onUpdate])})`;
      if (fk.inferred) call += ' /* TODO: inferred from the column names, no foreign key declared */';
      extras.push(call);
    }
    for (const u of t.uniques) {
      imports.add('uniqueIndex');
      extras.push(`uniqueIndex(${sq(u.name ?? `${t.name}_${u.columns.join('_')}_key`)}).on(${u.columns.map((c) => `t.${info.keys.get(c)}`).join(', ')})`);
    }
    for (const ix of t.indexes) {
      imports.add('index');
      extras.push(`index(${sq(ix.name ?? `${t.name}_${ix.columns.join('_')}_idx`)}).on(${ix.columns.map((c) => `t.${info.keys.get(c)}`).join(', ')})`);
    }
    if (extras.length) {
      lines.push('}, (t) => [');
      for (const x of extras) lines.push(`  ${x},`);
      lines.push(']);');
    } else {
      lines.push('});');
    }
    if (selfRef && dialect !== 'sqlite') imports.add(dialect === 'pg' ? 'type AnyPgColumn' : 'type AnyMySqlColumn');
    if (selfRef && dialect === 'sqlite') imports.add('type AnySQLiteColumn');
    if (t.entity.comment && !t.synthetic) lines.unshift(`/** ${oneLine(t.entity.comment)} */`);
    blocks.push(lines.join('\n'));
  }

  // relations(): both sides of every foreign key.
  const relationBlocks = relationsBlocks(s, infos, scope);
  if (relationBlocks.length) ormImports.add('relations');

  const out: string[] = [];
  for (const line of headerLines(s, `a Drizzle schema (drizzle-orm/${core})`)) out.push(`// ${line}`);
  for (const todo of todos) out.push(`// TODO: ${oneLine(todo)}`);
  out.push('');
  const usesSql = blocks.some((b) => b.includes('sql`'));
  if (usesSql) ormImports.add('sql');
  if (ormImports.size) out.push(`import { ${[...ormImports].sort().join(', ')} } from 'drizzle-orm';`);
  if (customDecls.length) imports.add('customType');
  if (enumVars.size) imports.add('pgEnum');
  if (schemaVars.size) imports.add('pgSchema');
  out.push(`import { ${[...imports].sort(byName).join(', ')} } from 'drizzle-orm/${core}';`);
  for (const [schema, v] of schemaVars) out.push('', `export const ${v} = pgSchema(${sq(schema)});`);
  for (const d of customDecls) out.push('', d);
  for (const [en, v] of enumVars) out.push('', `export const ${v} = pgEnum(${sq(en.name)}, [${en.values.map(sq).join(', ')}]);`);
  for (const b of blocks) out.push('', b);
  for (const b of relationBlocks) out.push('', b);
  return `${out.join('\n')}\n`;
}

function byName(a: string, b: string): number {
  return a.replace(/^type /, '').localeCompare(b.replace(/^type /, ''));
}

/** Single-column foreign keys without a constraint name to keep are written inline with `.references()`. */
function useReferences(fk: GenForeignKey): boolean {
  return fk.fromColumns.length === 1 && !(fk.relation?.kind === 'foreign-key' && fk.relation.name && !fk.relation.sources.includes('prisma')) && !fk.inferred;
}

function referenceCall(fk: GenForeignKey, infos: Map<GenTable, TableInfo>, dialect: Dialect): string {
  const target = infos.get(fk.to)!;
  const self = fk.to === fk.from;
  const annotation = self ? (dialect === 'pg' ? ': AnyPgColumn' : dialect === 'mysql' ? ': AnyMySqlColumn' : ': AnySQLiteColumn') : '';
  const opts: string[] = [];
  if (fk.onDelete) opts.push(`onDelete: ${sq(ACTION[fk.onDelete])}`);
  if (fk.onUpdate) opts.push(`onUpdate: ${sq(ACTION[fk.onUpdate])}`);
  return `.references(()${annotation} => ${target.varName}.${target.keys.get(fk.toColumns[0])}${opts.length ? `, { ${opts.join(', ')} }` : ''})`;
}

type CustomType = (dataType: string, data: string) => string;

function columnExpr(
  c: GenColumn,
  t: GenTable,
  dialect: Dialect,
  imports: Set<string>,
  enumVars: Map<GenEnum, string>,
  customType: CustomType,
  notes: string[],
  references: string | undefined,
): string {
  const ty = c.type;
  const name = sq(c.name);
  const use = (fn: string, opts?: string) => {
    imports.add(fn);
    return `${fn}(${name}${opts ? `, ${opts}` : ''})`;
  };
  const singlePk = t.primaryKey.length === 1 && t.primaryKey[0] === c.name;
  const integer = ty.kind === 'smallint' || ty.kind === 'integer' || ty.kind === 'bigint';
  const auto = c.autoIncrement && integer && !ty.array;
  let expr: string;
  let arrayAsJson = false;
  if (ty.array && dialect !== 'pg') {
    notes.push(`array column: ${dialect} has no array type, stored as JSON`);
    arrayAsJson = true;
  }
  if (arrayAsJson) {
    expr = dialect === 'mysql' ? use('json') : use('text', `{ mode: 'json' }`);
  } else if (dialect === 'pg') {
    expr = pgBuilder(c, use, auto, enumVars, customType, notes);
  } else if (dialect === 'mysql') {
    expr = mysqlBuilder(c, use, customType, notes);
  } else {
    expr = sqliteBuilder(c, use);
  }
  if (ty.array && dialect === 'pg') expr += '.array()';
  if (singlePk) expr += dialect === 'sqlite' && auto ? '.primaryKey({ autoIncrement: true })' : '.primaryKey()';
  else if (!c.column.nullable) expr += '.notNull()';
  if (auto && dialect === 'mysql') expr += '.autoincrement()';
  if (c.column.unique && !singlePk) expr += '.unique()';
  expr += defaultCall(c, dialect, auto);
  if (references) expr += references;
  return expr;
}

function pgBuilder(c: GenColumn, use: (fn: string, opts?: string) => string, auto: boolean, enumVars: Map<GenEnum, string>, customType: CustomType, notes: string[]): string {
  const t = c.type;
  switch (t.kind) {
    case 'string':
      if (t.length) return use('varchar', `{ length: ${t.length} }`);
      return /^String$/.test(t.raw.trim()) ? use('text') : use('varchar');
    case 'text':
      return use('text');
    case 'char':
      return use('char', `{ length: ${t.length ?? 1} }`);
    case 'smallint':
      return auto ? use('smallserial') : use('smallint');
    case 'integer':
      return auto ? use('serial') : use('integer');
    case 'bigint':
      return auto ? use('bigserial', `{ mode: 'number' }`) : use('bigint', `{ mode: 'number' }`);
    case 'float':
      return use('real');
    case 'double':
      return use('doublePrecision');
    case 'decimal':
      return t.precision !== undefined ? use('numeric', `{ precision: ${t.precision}${t.scale !== undefined ? `, scale: ${t.scale}` : ''} }`) : use('numeric');
    case 'boolean':
      return use('boolean');
    case 'date':
      return use('date');
    case 'time':
      return use('time');
    case 'datetime':
      return use('timestamp');
    case 'timestamptz':
      return use('timestamp', '{ withTimezone: true }');
    case 'interval':
      return use('interval');
    case 'uuid':
      return use('uuid');
    case 'json':
      return c.plainJson ? use('json') : use('jsonb');
    case 'binary':
      return `${customType('bytea', 'Buffer')}(${sq(c.name)})`;
    case 'enum':
      if (c.enum && enumVars.has(c.enum)) return `${enumVars.get(c.enum)}(${sq(c.name)})`;
      return use('text');
    case 'objectid':
      return use('varchar', '{ length: 24 }');
    case 'unknown':
      return unknownBuilder(c, use, customType, notes);
  }
}

function mysqlBuilder(c: GenColumn, use: (fn: string, opts?: string) => string, customType: CustomType, notes: string[]): string {
  const t = c.type;
  switch (t.kind) {
    case 'string':
      return use('varchar', `{ length: ${t.length ?? 255} }`);
    case 'text':
      return /^longtext/i.test(t.raw) ? use('longtext') : /^mediumtext/i.test(t.raw) ? use('mediumtext') : use('text');
    case 'char':
      return use('char', `{ length: ${t.length ?? 1} }`);
    case 'smallint':
      return use('smallint');
    case 'integer':
      return use('int');
    case 'bigint':
      return use('bigint', `{ mode: 'number' }`);
    case 'float':
      return use('float');
    case 'double':
      return use('double');
    case 'decimal':
      return t.precision !== undefined ? use('decimal', `{ precision: ${t.precision}${t.scale !== undefined ? `, scale: ${t.scale}` : ''} }`) : use('decimal');
    case 'boolean':
      return use('boolean');
    case 'date':
      return use('date');
    case 'time':
      return use('time');
    case 'datetime':
      return /^timestamp/i.test(t.raw.trim()) ? use('timestamp') : use('datetime');
    case 'timestamptz':
      return use('timestamp');
    case 'interval':
      notes.push('interval has no MySQL type: stored as text');
      return use('varchar', '{ length: 64 }');
    case 'uuid':
      return use('char', '{ length: 36 }');
    case 'json':
      return use('json');
    case 'binary':
      return t.length ? use('varbinary', `{ length: ${t.length} }`) : `${customType('longblob', 'Buffer')}(${sq(c.name)})`;
    case 'enum':
      if (c.enum) return use('mysqlEnum', `[${c.enum.values.map(sq).join(', ')}]`);
      return use('varchar', '{ length: 255 }');
    case 'objectid':
      return use('char', '{ length: 24 }');
    case 'unknown':
      return unknownBuilder(c, use, customType, notes);
  }
}

function sqliteBuilder(c: GenColumn, use: (fn: string, opts?: string) => string): string {
  const t = c.type;
  switch (t.kind) {
    case 'smallint':
    case 'integer':
    case 'bigint':
      return use('integer');
    case 'boolean':
      return use('integer', `{ mode: 'boolean' }`);
    case 'float':
    case 'double':
      return use('real');
    case 'decimal':
      return use('numeric');
    case 'json':
      return use('text', `{ mode: 'json' }`);
    case 'binary':
      return use('blob');
    case 'enum':
      return c.enum ? use('text', `{ enum: [${c.enum.values.map(sq).join(', ')}] }`) : use('text');
    case 'string':
    case 'char':
      return t.length ? use('text', `{ length: ${t.length} }`) : use('text');
    default:
      return use('text');
  }
}

function unknownBuilder(c: GenColumn, use: (fn: string, opts?: string) => string, customType: CustomType, notes: string[]): string {
  const raw = c.column.type.trim();
  if (raw && /^[A-Za-z][\w ]*(?:\(\s*\d+(?:\s*,\s*\d+)?\s*\))?$/.test(raw)) {
    notes.splice(0, notes.length, ...notes.filter((n) => !n.startsWith('unknown type')), `"${raw}" is declared as a Drizzle custom type: set its TypeScript data type`);
    return `${customType(raw, 'unknown')}(${sq(c.name)})`;
  }
  return use('text');
}

function defaultCall(c: GenColumn, dialect: Dialect, auto: boolean): string {
  const d = c.default;
  if (!d || auto) return '';
  const sqlExpr = (s: string) => `.default(sql\`${s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')}\`)`;
  switch (d.kind) {
    case 'now':
      if (dialect === 'sqlite') return sqlExpr('(CURRENT_TIMESTAMP)');
      return c.type.kind === 'date' || c.type.kind === 'datetime' || c.type.kind === 'timestamptz' || c.type.kind === 'time' ? '.defaultNow()' : sqlExpr('now()');
    case 'uuid':
      if (d.expression) return dialect === 'pg' && c.type.kind === 'uuid' && /^gen_random_uuid/i.test(d.expression) ? '.defaultRandom()' : sqlExpr(d.expression);
      return '.$defaultFn(() => crypto.randomUUID())';
    case 'string':
      return `.default(${sq(d.value)})`;
    case 'number':
      return c.type.kind === 'decimal' || c.type.kind === 'string' || c.type.kind === 'text' ? `.default(${sq(d.text)})` : `.default(${d.text})`;
    case 'boolean':
      return c.type.kind === 'boolean' ? `.default(${d.value})` : sqlExpr(String(d.value));
    case 'json':
      // Drizzle serialises the default of a json column itself: give it the value, not a string.
      return `.default(${d.text})`;
    case 'emptyArray':
      return '.default([])';
    case 'null':
    case 'unsupported':
      return '';
    case 'expression':
      return sqlExpr(d.sql);
  }
}

function relationsBlocks(s: GenSchema, infos: Map<GenTable, TableInfo>, moduleScope: Scope): string[] {
  const out: string[] = [];
  const names = new Map<GenForeignKey, string | undefined>();
  const fieldScopes = new Map<GenTable, Scope>();
  const scopeOf = (t: GenTable) => {
    let sc = fieldScopes.get(t);
    if (!sc) {
      sc = new Scope();
      for (const k of infos.get(t)!.keys.values()) sc.claim(k);
      fieldScopes.set(t, sc);
    }
    return sc;
  };
  const entries = new Map<GenTable, string[]>();
  const push = (t: GenTable, line: string) => {
    const list = entries.get(t) ?? [];
    list.push(line);
    entries.set(t, list);
  };
  const forward = new Map<GenForeignKey, string>();
  for (const t of s.tables) {
    const info = infos.get(t)!;
    for (const fk of t.outgoing) {
      const target = infos.get(fk.to)!;
      const stem = relationStem(fk, singularize(target.varName));
      const field = scopeOf(t).take(camelCase(stem) || 'related', [camelCase(`${stem}_rel`)]);
      forward.set(fk, field);
      const name = fk.ambiguous || fk.from === fk.to ? `${t.name}_${field}` : undefined;
      names.set(fk, name);
      const cfg = [
        `fields: [${fk.fromColumns.map((c) => `${info.varName}.${info.keys.get(c)}`).join(', ')}]`,
        `references: [${fk.toColumns.map((c) => `${target.varName}.${target.keys.get(c)}`).join(', ')}]`,
        ...(name ? [`relationName: ${sq(name)}`] : []),
      ];
      push(t, `  ${field}: one(${target.varName}, { ${cfg.join(', ')} }),`);
    }
  }
  for (const t of s.tables) {
    for (const fk of t.incoming) {
      const from = infos.get(fk.from)!;
      const base = fk.oneToOne ? from.varName : pluralize(from.varName);
      const name = names.get(fk);
      const field = scopeOf(t).take(camelCase(name ? `${forward.get(fk)}_${base}` : base) || 'related');
      const cfg = name ? `, { relationName: ${sq(name)} }` : '';
      push(t, `  ${field}: ${fk.oneToOne ? 'one' : 'many'}(${from.varName}${cfg}),`);
    }
  }
  for (const t of s.tables) {
    const lines = entries.get(t);
    if (!lines?.length) continue;
    const info = infos.get(t)!;
    const helpers = [lines.some((l) => /: one\(/.test(l)) ? 'one' : '', lines.some((l) => /: many\(/.test(l)) ? 'many' : ''].filter(Boolean).join(', ');
    out.push(`export const ${moduleScope.take(`${info.varName}Relations`)} = relations(${info.varName}, ({ ${helpers} }) => ({\n${lines.join('\n')}\n}));`);
  }
  return out;
}
