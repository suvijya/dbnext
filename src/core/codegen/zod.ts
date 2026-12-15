/**
 * Zod schemas: one `z.object` per table (and per view / collection with known columns) validating a
 * database row, `z.enum` for enums, `.nullable()` for nullable columns, `.max(n)` for string lengths,
 * `z.coerce.date()` for dates, and the inferred TypeScript types exported next to each schema.
 * Keys are the database column names.
 */

import type { SchemaModel } from '../model';
import { pascalCase } from '../naming';
import { analyzeSchema, headerLines, identifier, oneLine, Scope, sq, type CodegenOptions, type GenEnum } from './common';
import { JS_RESERVED } from './drizzle';
import { propertyKey, shapes, type ShapeField } from './typescript';

export function generateZod(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const typeScope = new Scope(new Set([...JS_RESERVED, 'z']), (n) => `${n}Row`);
  const enumNames = new Map<GenEnum, string>();
  for (const en of s.enums) enumNames.set(en, typeScope.take(identifier(pascalCase(en.name) || 'Enum', 'E')));
  const { shapes: list, todos } = shapes(s, typeScope);

  const out: string[] = [];
  for (const line of headerLines(s, 'Zod schemas')) out.push(`// ${line}`);
  out.push('// Keys are the database column names (raw query results).');
  for (const todo of [...s.todos, ...todos]) out.push(`// TODO: ${oneLine(todo)}`);
  out.push('', "import { z } from 'zod';");
  for (const [en, name] of enumNames) {
    out.push('', `/** Enum \`${en.name}\`. */`, `export const ${name}Schema = z.enum([${en.values.map(sq).join(', ')}]);`, `export type ${name} = z.infer<typeof ${name}Schema>;`);
  }
  for (const sh of list) {
    out.push('');
    for (const todo of sh.todos) out.push(`// TODO: ${oneLine(todo)}`);
    out.push(`/** ${sh.kind === 'table' ? 'Table' : sh.kind === 'view' ? 'View' : 'Collection'} \`${sh.dbName}\`.${sh.comment ? ` ${oneLine(sh.comment)}` : ''} */`);
    out.push(`export const ${sh.name}Schema = z.object({`);
    for (const f of sh.fields) {
      const expr = zodType(f, enumNames) + (f.nullable ? '.nullable()' : '');
      out.push(`  ${propertyKey(f.name)}: ${expr},${f.todos.length ? ` // TODO: ${f.todos.map(oneLine).join('; ')}` : ''}`);
    }
    out.push('});', `export type ${sh.name} = z.infer<typeof ${sh.name}Schema>;`);
  }
  return `${out.join('\n')}\n`;
}

function zodType(f: ShapeField, enumNames: Map<GenEnum, string>): string {
  const t = f.type;
  let z: string;
  switch (t.kind) {
    case 'string':
    case 'char':
      z = t.length ? `z.string().max(${t.length})` : 'z.string()';
      break;
    case 'text':
    case 'time':
    case 'interval':
      z = 'z.string()';
      break;
    case 'smallint':
    case 'integer':
    case 'bigint':
      z = 'z.number().int()';
      break;
    case 'float':
    case 'double':
      z = 'z.number()';
      break;
    case 'decimal':
      // Exact decimals: drivers return strings to keep the precision (same as the TypeScript target).
      z = 'z.string()';
      break;
    case 'boolean':
      z = 'z.boolean()';
      break;
    case 'date':
    case 'datetime':
    case 'timestamptz':
      z = 'z.coerce.date()';
      break;
    case 'uuid':
      z = 'z.string().uuid()';
      break;
    case 'json':
    case 'unknown':
      z = 'z.unknown()';
      break;
    case 'binary':
      z = 'z.instanceof(Uint8Array)';
      break;
    case 'enum':
      z = f.enum ? `${enumNames.get(f.enum)}Schema` : 'z.string()';
      break;
    case 'objectid':
      z = 'z.string().length(24)';
      break;
  }
  return t.array ? `z.array(${z})` : z;
}
