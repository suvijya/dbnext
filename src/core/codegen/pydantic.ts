/**
 * Pydantic v2 models: one `BaseModel` per table (and per view / collection with known columns)
 * describing a database row, `Optional[...] = None` for nullable columns, `Literal[...]` for enums,
 * `Field(max_length=n)` for string lengths. Field names are snake_case Python identifiers; when that
 * differs from the column name the column name is the field's alias (`populate_by_name` is on).
 */

import type { SchemaModel } from '../model';
import { snakeCase } from '../naming';
import { analyzeSchema, dq, headerLines, identifier, oneLine, pyDocstring, Scope, type CodegenOptions, type GenEnum } from './common';
import { PYTHON_RESERVED } from './sqlalchemy';
import { shapes, type ShapeField } from './typescript';

/** BaseModel attributes a field must not shadow, and the module-level names annotations use. */
const PYDANTIC_RESERVED = new Set([
  'model_config', 'model_fields', 'model_computed_fields', 'model_extra', 'model_fields_set', 'dict', 'json', 'copy', 'parse_obj',
  'parse_raw', 'parse_file', 'schema', 'schema_json', 'construct', 'validate', 'fields', 'update_forward_refs',
  'datetime', 'decimal', 'uuid', 'Any', 'Literal', 'Optional', 'Field', 'BaseModel', 'ConfigDict',
]);

export function generatePydantic(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const scope = new Scope(new Set([...PYTHON_RESERVED, 'BaseModel', 'ConfigDict', 'Field', 'Any', 'Literal', 'Optional']), (n) => `${n}Row`);
  const { shapes: list, todos, enumNames } = shapes(s, scope);
  const modules = new Set<string>();
  const typing = new Set<string>();
  const pydantic = new Set<string>(['BaseModel']);
  if (enumNames.size) typing.add('Literal');

  const blocks: string[] = [];
  for (const sh of list) {
    const lines: string[] = [];
    for (const todo of sh.todos) lines.push(`# TODO: ${oneLine(todo)}`);
    lines.push(`class ${sh.name}(BaseModel):`);
    const kind = sh.kind === 'table' ? 'Table' : sh.kind === 'view' ? 'View' : 'Collection';
    lines.push(`    ${pyDocstring(`${kind} \`${sh.dbName}\`.${sh.comment ? ` ${oneLine(sh.comment)}` : ''}`)}`, '');
    const fieldScope = new Scope(new Set([...PYTHON_RESERVED, ...PYDANTIC_RESERVED]), (n) => `${n}_`);
    const body: string[] = [];
    let aliases = false;
    for (const f of sh.fields) {
      const name = fieldScope.take(identifier(snakeCase(f.name) || f.name.toLowerCase(), 'f').replace(/^_+/, 'f_'));
      const py = pythonType(f, enumNames, modules, typing);
      const args: string[] = [];
      if (f.nullable) args.push('default=None');
      // A uuid the source generates in the application: new rows get one too.
      else if (f.default?.kind === 'uuid' && !f.default.expression && !f.type.array) {
        modules.add('uuid');
        args.push(f.type.kind === 'uuid' ? 'default_factory=uuid.uuid4' : 'default_factory=lambda: str(uuid.uuid4())');
      }
      if (name !== f.name) {
        args.push(`alias=${dq(f.name)}`);
        aliases = true;
      }
      if ((f.type.kind === 'string' || f.type.kind === 'char') && f.type.length && !f.type.array) args.push(`max_length=${f.type.length}`);
      if (f.comment) args.push(`description=${dq(f.comment)}`);
      if (f.nullable) typing.add('Optional');
      const annotation = f.nullable ? `Optional[${py}]` : py;
      let line: string;
      if (args.length === 1 && args[0] === 'default=None') line = `    ${name}: ${annotation} = None`;
      else if (args.length) {
        pydantic.add('Field');
        line = `    ${name}: ${annotation} = Field(${args.join(', ')})`;
      } else line = `    ${name}: ${annotation}`;
      body.push(f.todos.length ? `${line}  # TODO: ${f.todos.map(oneLine).join('; ')}` : line);
    }
    if (aliases) {
      pydantic.add('ConfigDict');
      lines.push('    model_config = ConfigDict(populate_by_name=True)', '');
    }
    lines.push(...(body.length ? body : ['    pass']));
    blocks.push(lines.join('\n'));
  }

  const out: string[] = [];
  for (const line of headerLines(s, 'Pydantic v2 models')) out.push(`# ${line}`);
  for (const todo of [...s.todos, ...todos]) out.push(`# TODO: ${oneLine(todo)}`);
  out.push('');
  for (const m of [...modules].sort()) out.push(`import ${m}`);
  if (typing.size) out.push(`from typing import ${[...typing].sort().join(', ')}`);
  if (modules.size || typing.size) out.push('');
  out.push(`from pydantic import ${[...pydantic].sort((a, b) => a.localeCompare(b)).join(', ')}`);
  for (const [en, name] of enumNames) out.push('', `${name} = Literal[${en.values.map(dq).join(', ')}]`);
  for (const b of blocks) out.push('', '', b);
  return `${out.join('\n')}\n`;
}

function pythonType(f: ShapeField, enumNames: Map<GenEnum, string>, modules: Set<string>, typing: Set<string>): string {
  const t = f.type;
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
      modules.add('decimal');
      py = 'decimal.Decimal';
      break;
    case 'boolean':
      py = 'bool';
      break;
    case 'date':
      modules.add('datetime');
      py = 'datetime.date';
      break;
    case 'time':
      modules.add('datetime');
      py = 'datetime.time';
      break;
    case 'datetime':
    case 'timestamptz':
      modules.add('datetime');
      py = 'datetime.datetime';
      break;
    case 'interval':
      modules.add('datetime');
      py = 'datetime.timedelta';
      break;
    case 'uuid':
      modules.add('uuid');
      py = 'uuid.UUID';
      break;
    case 'json':
    case 'unknown':
      typing.add('Any');
      py = 'Any';
      break;
    case 'binary':
      py = 'bytes';
      break;
    case 'enum':
      py = f.enum ? enumNames.get(f.enum)! : 'str';
      break;
    default:
      py = 'str';
  }
  return t.array ? `list[${py}]` : py;
}
