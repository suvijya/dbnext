/**
 * Plain TypeScript types: one interface per table (and per view / collection with known columns)
 * describing a database row, enums as string-literal unions, nullable columns as `| null`.
 * Property names are the database column names, so the types match raw query results.
 */

import type { Entity, SchemaModel } from '../model';
import { logicalType, type LogicalType } from '../logicalType';
import { pascalCase } from '../naming';
import {
  analyzeSchema,
  headerLines,
  identifier,
  modelBaseName,
  oneLine,
  Scope,
  sq,
  type CodegenOptions,
  type GenEnum,
  type GenSchema,
  type GenTable,
} from './common';
import { JS_RESERVED } from './drizzle';

/** A table, view or collection reduced to what type generators need. */
export interface ShapeField {
  name: string;
  type: LogicalType;
  nullable: boolean;
  enum?: GenEnum;
  comment?: string;
  todos: string[];
}

export interface Shape {
  /** Type / class name. */
  name: string;
  /** Database name (with schema). */
  dbName: string;
  kind: Entity['kind'];
  comment?: string;
  fields: ShapeField[];
  todos: string[];
}

/**
 * Row shapes of the generated tables (synthetic join tables excluded) plus views and collections
 * whose columns are known. `nameOf` turns a base name into the target's unique type name.
 */
export function shapes(s: GenSchema, scope: Scope): { shapes: Shape[]; todos: string[] } {
  const out: Shape[] = [];
  const todos: string[] = [];
  const enumById = new Map(s.enums.map((e) => [e.def.id, e]));
  const tableShape = (t: GenTable): Shape => ({
    name: scope.take(modelBaseName(t)),
    dbName: t.schema ? `${t.schema}.${t.name}` : t.name,
    kind: 'table',
    ...(t.entity.comment ? { comment: t.entity.comment } : {}),
    fields: t.columns.map((c) => ({
      name: c.name,
      type: c.type,
      nullable: c.column.nullable && !c.column.primaryKey,
      ...(c.enum ? { enum: c.enum } : {}),
      ...(c.column.comment ? { comment: c.column.comment } : {}),
      todos: c.todos.filter((x) => !/kept as a plain column|inferred from the column name/.test(x)),
    })),
    todos: t.todos.filter((x) => !/primary key|one-to-one|relation to|references|index/.test(x)),
  });
  for (const t of s.tables) if (!t.synthetic) out.push(tableShape(t));
  for (const e of [...s.views, ...s.collections]) {
    const dbName = e.schema ? `${e.schema}.${e.name}` : e.name;
    if (!e.columns.length) {
      todos.push(`${e.kind} ${dbName} is not generated: its columns are not known`);
      continue;
    }
    const base = identifier(pascalCase(e.name) || 'Row', 'T');
    out.push({
      name: scope.take(e.modelNames.find((m) => /^[A-Z]\w*$/.test(m)) ?? base),
      dbName,
      kind: e.kind,
      ...(e.comment ? { comment: e.comment } : {}),
      fields: e.columns.map((c) => {
        const type = logicalType(c, { model: s.model, sources: e.sources, engine: e.engine });
        const en = type.kind === 'enum' && type.enumId ? enumById.get(type.enumId) : undefined;
        return {
          name: c.name,
          type,
          nullable: c.nullable && !c.primaryKey,
          ...(en ? { enum: en } : {}),
          ...(c.comment ? { comment: c.comment } : {}),
          todos: type.kind === 'unknown' ? [c.type.trim() ? `unknown type "${c.type.trim()}"` : 'type not declared in the source'] : [],
        };
      }),
      todos: [],
    });
  }
  return { shapes: out, todos };
}

/** Property key: the column name, quoted when it is not a valid identifier. */
export function propertyKey(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? name : sq(name);
}

export function generateTypeScript(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const scope = new Scope(JS_RESERVED, (n) => `${n}Row`);
  const enumNames = new Map<GenEnum, string>();
  for (const en of s.enums) enumNames.set(en, scope.take(identifier(pascalCase(en.name) || 'Enum', 'E')));
  const { shapes: list, todos } = shapes(s, scope);

  const out: string[] = [];
  for (const line of headerLines(s, 'TypeScript row types')) out.push(`// ${line}`);
  out.push('// Property names are the database column names (raw query results).');
  for (const todo of [...s.todos, ...todos]) out.push(`// TODO: ${oneLine(todo)}`);
  for (const [en, name] of enumNames) out.push('', `/** Enum \`${en.name}\`. */`, `export type ${name} = ${en.values.map(sq).join(' | ')};`);
  for (const sh of list) {
    out.push('');
    for (const todo of sh.todos) out.push(`// TODO: ${oneLine(todo)}`);
    out.push(`/** ${sh.kind === 'table' ? 'Table' : sh.kind === 'view' ? 'View' : 'Collection'} \`${sh.dbName}\`.${sh.comment ? ` ${oneLine(sh.comment)}` : ''} */`);
    out.push(`export interface ${sh.name} {`);
    for (const f of sh.fields) {
      if (f.comment) out.push(`  /** ${oneLine(f.comment)} */`);
      const ts = tsType(f, enumNames);
      out.push(`  ${propertyKey(f.name)}: ${ts}${f.nullable ? ' | null' : ''};${f.todos.length ? ` // TODO: ${f.todos.map(oneLine).join('; ')}` : ''}`);
    }
    out.push('}');
  }
  return `${out.join('\n')}\n`;
}

function tsType(f: ShapeField, enumNames: Map<GenEnum, string>): string {
  const t = f.type;
  let ts: string;
  switch (t.kind) {
    case 'smallint':
    case 'integer':
    case 'bigint':
    case 'float':
    case 'double':
      ts = 'number';
      break;
    case 'decimal':
      // Exact decimals: drivers return strings to keep the precision.
      ts = 'string';
      break;
    case 'boolean':
      ts = 'boolean';
      break;
    case 'date':
    case 'datetime':
    case 'timestamptz':
      ts = 'Date';
      break;
    case 'json':
    case 'unknown':
      ts = 'unknown';
      break;
    case 'binary':
      ts = 'Uint8Array';
      break;
    case 'enum':
      ts = f.enum ? enumNames.get(f.enum)! : 'string';
      break;
    default:
      ts = 'string';
  }
  return t.array ? (/^\w+$/.test(ts) ? `${ts}[]` : `(${ts})[]`) : ts;
}
