/**
 * TypeORM entity generator (decorator classes in one file).
 *
 * `@Entity({ name })` keeps each table and `@Column({ name, type, … })` each column with its
 * database type. Foreign key columns are declared both as a scalar column and as the relation
 * (`@ManyToOne` / `@OneToOne` + `@JoinColumn`, composite keys as a `@JoinColumn([...])` list), and
 * the reverse side (`@OneToMany`) is declared on the referenced entity. Pure join tables become
 * `@ManyToMany` + `@JoinTable` with the real join table and column names.
 */

import { sqlType, type SqlDialect } from '../logicalType';
import type { SchemaModel } from '../model';
import { camelCase, lcfirst, pluralize } from '../naming';
import {
  analyzeSchema,
  headerLines,
  identifier,
  modelNameRequests,
  oneLine,
  prismaEnumName,
  relationStem,
  Scope,
  skippedTodos,
  sq,
  takeNames,
  type CodegenOptions,
  type NameRequest,
  type GenColumn,
  type GenEnum,
  type GenForeignKey,
  type GenManyToMany,
  type GenTable,
  type ReferentialAction,
} from './common';
import { JS_RESERVED } from './drizzle';

/**
 * Property names a class body cannot declare as plain fields: `constructor` is the constructor
 * (`constructor!: string` does not compile). The column keeps its name through `@Column({ name })`.
 */
const CLASS_MEMBER_RESERVED = new Set(['constructor']);

const ON_DELETE: Readonly<Record<ReferentialAction, string>> = {
  CASCADE: 'CASCADE',
  'SET NULL': 'SET NULL',
  'SET DEFAULT': 'DEFAULT',
  RESTRICT: 'RESTRICT',
  'NO ACTION': 'NO ACTION',
};

interface EntityInfo {
  table: GenTable;
  name: string;
  props: Map<string, string>;
  scope: Scope;
  /** Pure join table rendered as `@ManyToMany` + `@JoinTable` (no entity class). */
  joinOnly?: GenManyToMany;
}

export function generateTypeOrm(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const todos = [...s.todos, ...skippedTodos(s, 'TypeORM')];
  const scope = new Scope(JS_RESERVED, (n) => `${n}Entity`);
  const decorators = new Set<string>(['Entity']);

  // Entity classes and enum types share the module: names the source declares come first.
  const joinOnly = (t: GenTable) => !!t.joinOf && !t.columns.some((c) => c.todos.length);
  const requests: NameRequest<GenEnum | GenTable>[] = [];
  for (const en of s.enums) {
    const declared = prismaEnumName(en, model);
    requests.push({ key: en, base: identifier(declared ?? (camelCase(en.name).replace(/^./, (c) => c.toUpperCase()) || 'Enum'), 'E'), declared: !!declared });
  }
  requests.push(...modelNameRequests(s.tables.filter((t) => !joinOnly(t))));
  const names = takeNames(scope, requests);
  const enumTypes = new Map<GenEnum, string>(s.enums.map((en) => [en, names.get(en)!]));

  const infos = new Map<GenTable, EntityInfo>();
  for (const t of s.tables) {
    const info: EntityInfo = { table: t, name: '', props: new Map(), scope: new Scope(CLASS_MEMBER_RESERVED, (n) => `${n}_`) };
    if (joinOnly(t)) info.joinOnly = t.joinOf;
    else info.name = names.get(t)!;
    for (const c of t.columns) info.props.set(c.name, info.scope.take(identifier(camelCase(c.name) || c.name, 'c')));
    infos.set(t, info);
  }
  const entity = (t: GenTable) => infos.get(t)!;

  // Relation property names.
  const forward = new Map<GenForeignKey, string>();
  const backward = new Map<GenForeignKey, string>();
  for (const t of s.tables) {
    if (entity(t).joinOnly) continue;
    for (const fk of t.outgoing) {
      const stem = relationStem(fk, entity(fk.to).name);
      forward.set(fk, entity(t).scope.take(identifier(camelCase(stem) || 'related', 'r'), [camelCase(`${stem}_rel`)]));
    }
  }
  for (const t of s.tables) {
    for (const fk of t.incoming) {
      if (!forward.has(fk)) continue;
      const from = entity(fk.from).name;
      const base = fk.oneToOne ? from : pluralize(from);
      const stem = fk.ambiguous || fk.from === fk.to ? `${forward.get(fk)}_${base}` : base;
      backward.set(fk, entity(t).scope.take(identifier(camelCase(stem) || 'related', 'r')));
    }
  }
  const m2mNames = new Map<GenManyToMany, [string, string]>();
  for (const t of s.tables) {
    const m = entity(t).joinOnly;
    if (!m) continue;
    const a = entity(m.a);
    const b = entity(m.b);
    m2mNames.set(m, [a.scope.take(camelCase(pluralize(b.name))), b.scope.take(camelCase(pluralize(a.name)), m.a === m.b ? [`${camelCase(pluralize(a.name))}Inverse`] : [])]);
  }

  const blocks: string[] = [];
  for (const t of s.tables) {
    const info = entity(t);
    if (info.joinOnly) continue;
    const lines: string[] = [];
    for (const todo of t.todos) lines.push(`// TODO: ${oneLine(todo)}`);
    if (t.entity.comment && !t.synthetic) lines.push(`/** ${oneLine(t.entity.comment)} */`);
    const entityOpts = [`name: ${sq(t.name)}`, ...(t.schema ? [`schema: ${sq(t.schema)}`] : [])];
    for (const u of t.uniques) {
      decorators.add('Index');
      lines.push(`@Index(${sq(u.name ?? `${t.name}_${u.columns.join('_')}_key`)}, [${u.columns.map((c) => sq(info.props.get(c)!)).join(', ')}], { unique: true })`);
    }
    for (const ix of t.indexes) {
      decorators.add('Index');
      lines.push(`@Index(${sq(ix.name ?? `${t.name}_${ix.columns.join('_')}_idx`)}, [${ix.columns.map((c) => sq(info.props.get(c)!)).join(', ')}])`);
    }
    lines.push(`@Entity({ ${entityOpts.join(', ')} })`, `export class ${info.name} {`);
    const members: string[][] = [];
    for (const c of t.columns) members.push(columnMember(c, t, info, s.dialect, enumTypes, decorators));
    for (const fk of t.outgoing) {
      const field = forward.get(fk);
      if (!field) continue;
      const target = entity(fk.to);
      const back = backward.get(fk);
      const kind = fk.oneToOne ? 'OneToOne' : 'ManyToOne';
      decorators.add(kind);
      decorators.add('JoinColumn');
      const opts: string[] = [`nullable: ${fk.optional}`];
      if (fk.onDelete) opts.push(`onDelete: ${sq(ON_DELETE[fk.onDelete])}`);
      if (fk.onUpdate) opts.push(`onUpdate: ${sq(ON_DELETE[fk.onUpdate])}`);
      const param = paramName(target.name);
      const inverse = back ? `, (${param}) => ${param}.${back}` : '';
      const joins = fk.fromColumns.map((c, i) => `{ name: ${sq(c)}, referencedColumnName: ${sq(target.props.get(fk.toColumns[i])!)} }`);
      const m: string[] = [];
      if (fk.inferred) m.push('// TODO: inferred from the column name, no foreign key is declared in the source');
      m.push(`@${kind}(() => ${target.name}${inverse}, { ${opts.join(', ')} })`);
      m.push(joins.length === 1 ? `@JoinColumn(${joins[0]})` : `@JoinColumn([${joins.join(', ')}])`);
      m.push(`${field}!: ${target.name}${fk.optional ? ' | null' : ''};`);
      members.push(m);
    }
    for (const fk of t.incoming) {
      const field = backward.get(fk);
      if (!field) continue;
      const from = entity(fk.from);
      const param = paramName(from.name);
      const kind = fk.oneToOne ? 'OneToOne' : 'OneToMany';
      decorators.add(kind);
      members.push([`@${kind}(() => ${from.name}, (${param}) => ${param}.${forward.get(fk)})`, `${field}!: ${from.name}${fk.oneToOne ? ' | null' : '[]'};`]);
    }
    for (const m of t.manyToMany) {
      const names = m2mNames.get(m);
      if (!names) continue;
      decorators.add('ManyToMany');
      if (m.a === t) {
        decorators.add('JoinTable');
        const target = entity(m.b);
        const param = paramName(target.name);
        const jc = (fk: GenForeignKey, side: EntityInfo) => fk.fromColumns.map((c, i) => `{ name: ${sq(c)}, referencedColumnName: ${sq(side.props.get(fk.toColumns[i])!)} }`);
        const join = jc(m.aKey, info);
        const inverse = jc(m.bKey, target);
        const opts = [
          `name: ${sq(m.join.name)}`,
          ...(m.join.schema ? [`schema: ${sq(m.join.schema)}`] : []),
          join.length === 1 ? `joinColumn: ${join[0]}` : `joinColumns: [${join.join(', ')}]`,
          inverse.length === 1 ? `inverseJoinColumn: ${inverse[0]}` : `inverseJoinColumns: [${inverse.join(', ')}]`,
        ];
        const member = [`@ManyToMany(() => ${target.name}, (${param}) => ${param}.${names[1]})`, `@JoinTable({ ${opts.join(', ')} })`, `${names[0]}!: ${target.name}[];`];
        if (m.join.todos.length) member.unshift(`// TODO: ${oneLine(m.join.todos.join('; '))}`);
        members.push(member);
      }
      if (m.b === t) {
        const owner = entity(m.a);
        const param = paramName(owner.name);
        members.push([`@ManyToMany(() => ${owner.name}, (${param}) => ${param}.${names[0]})`, `${names[1]}!: ${owner.name}[];`]);
      }
    }
    lines.push(members.map((m) => m.map((l) => `  ${l}`).join('\n')).join('\n\n'));
    lines.push('}');
    blocks.push(lines.join('\n'));
  }

  const out: string[] = [];
  for (const line of headerLines(s, 'TypeORM entities')) out.push(`// ${line}`);
  for (const todo of todos) out.push(`// TODO: ${oneLine(todo)}`);
  out.push('', `import { ${[...decorators].sort().join(', ')} } from 'typeorm';`);
  for (const [en, name] of enumTypes) out.push('', `export type ${name} = ${en.values.map(sq).join(' | ')};`);
  for (const b of blocks) out.push('', b);
  return `${out.join('\n')}\n`;
}

function paramName(className: string): string {
  const p = lcfirst(className);
  return JS_RESERVED.has(p) ? `${p}Item` : p;
}

function columnMember(c: GenColumn, t: GenTable, info: EntityInfo, dialect: SqlDialect, enumTypes: Map<GenEnum, string>, decorators: Set<string>): string[] {
  const prop = info.props.get(c.name)!;
  const pk = t.primaryKey.includes(c.name);
  const integer = c.type.kind === 'smallint' || c.type.kind === 'integer' || c.type.kind === 'bigint';
  const opts: string[] = [`name: ${sq(c.name)}`];
  const notes = [...c.todos];
  const ty = columnType(c, dialect, notes);
  let decorator: string;
  if (pk && c.autoIncrement && integer && t.primaryKey.length === 1) {
    decorator = 'PrimaryGeneratedColumn';
    opts.push(`type: ${sq(ty.type)}`);
  } else if (pk && c.type.kind === 'uuid' && c.default?.kind === 'uuid' && !c.default.expression && t.primaryKey.length === 1) {
    decorators.add('PrimaryGeneratedColumn');
    return [`@PrimaryGeneratedColumn('uuid', { name: ${sq(c.name)} })`, `${prop}!: string;`];
  } else {
    decorator = pk ? 'PrimaryColumn' : 'Column';
    opts.push(`type: ${sq(ty.type)}`, ...ty.extra);
    if (!pk && c.column.nullable) opts.push('nullable: true');
    if (!pk && c.column.unique) opts.push('unique: true');
    if (c.type.kind === 'enum' && c.enum) {
      opts.push(`enum: [${c.enum.values.map(sq).join(', ')}]`);
      if (dialect === 'postgresql') opts.push(`enumName: ${sq(c.enum.name)}`);
    }
    const def = defaultOption(c, dialect);
    if (def) opts.push(def);
    if (!pk && c.autoIncrement && integer) notes.push('the database generates this value (identity / serial)');
  }
  if (c.column.comment) opts.push(`comment: ${sq(c.column.comment)}`);
  decorators.add(decorator);
  const ts = tsType(c, enumTypes);
  const lines = [];
  if (notes.length) lines.push(`// TODO: ${notes.map(oneLine).join('; ')}`);
  lines.push(`@${decorator}({ ${opts.join(', ')} })`);
  // A uuid the source generates in the application (Prisma `@default(uuid())` on a String id…).
  if (c.default?.kind === 'uuid' && !c.default.expression && !c.type.array) {
    decorators.add('Generated');
    lines.push(`@Generated('uuid')`);
  }
  lines.push(`${prop}!: ${ts}${c.column.nullable && !pk ? ' | null' : ''};`);
  return lines;
}

function columnType(c: GenColumn, dialect: SqlDialect, notes: string[]): { type: string; extra: string[] } {
  const t = c.type;
  if (t.kind === 'enum' && c.enum) return { type: dialect === 'postgresql' || dialect === 'mysql' ? 'enum' : 'simple-enum', extra: [] };
  if (t.array && dialect !== 'postgresql') {
    notes.push(`array column: ${dialect} has no array type, stored as JSON`);
    return { type: 'simple-json', extra: [] };
  }
  let raw = sqlType({ ...t, array: false }, dialect);
  if (t.kind === 'unknown' && c.column.type.trim() && /^[A-Za-z][\w ]*$/.test(c.column.type.trim())) raw = c.column.type.trim();
  if (t.kind === 'string' && dialect === 'postgresql' && /^String$/.test(t.raw.trim())) raw = 'text';
  if (t.kind === 'json' && dialect === 'postgresql') raw = c.plainJson ? 'json' : 'jsonb';
  const extra: string[] = [];
  const m = /^([^(]+)\(([^)]*)\)(.*)$/.exec(raw);
  let type = raw;
  if (m) {
    type = `${m[1].trim()}${m[3]}`.trim();
    const args = m[2].split(',').map((x) => x.trim());
    if (args[0] === 'max') extra.push(`length: 'max'`);
    else if (t.kind === 'decimal') extra.push(`precision: ${args[0]}`, ...(args[1] !== undefined ? [`scale: ${args[1]}`] : []));
    else if (/^\d+$/.test(args[0])) extra.push(`length: ${args[0]}`);
  }
  if (t.array) extra.push('array: true');
  return { type, extra };
}

function defaultOption(c: GenColumn, dialect: SqlDialect): string | undefined {
  const d = c.default;
  if (!d) return undefined;
  switch (d.kind) {
    case 'now':
      return `default: () => 'CURRENT_TIMESTAMP'`;
    case 'uuid':
      return d.expression ? `default: () => ${sq(d.expression)}` : undefined;
    case 'string':
      return `default: ${sq(d.value)}`;
    case 'number':
      return c.type.kind === 'decimal' || c.type.kind === 'bigint' ? `default: ${sq(d.text)}` : `default: ${d.text}`;
    case 'boolean':
      return `default: ${d.value}`;
    case 'json':
      return `default: ${sq(d.text)}`;
    case 'emptyArray':
      // PostgreSQL arrays: the empty array literal; elsewhere the array is a simple-json text column.
      return dialect === 'postgresql' ? `default: () => "'{}'"` : `default: '[]'`;
    case 'null':
    case 'unsupported':
      return undefined;
    case 'expression':
      return `default: () => ${sq(d.sql)}`;
  }
}

function tsType(c: GenColumn, enumTypes: Map<GenEnum, string>): string {
  const t = c.type;
  let ts: string;
  switch (t.kind) {
    case 'smallint':
    case 'integer':
    case 'float':
    case 'double':
      ts = 'number';
      break;
    case 'bigint':
    case 'decimal':
      // The pg / mysql drivers return 64-bit integers and decimals as strings.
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
      ts = 'unknown';
      break;
    case 'binary':
      ts = 'Buffer';
      break;
    case 'enum':
      ts = c.enum ? enumTypes.get(c.enum)! : 'string';
      break;
    case 'unknown':
      ts = 'unknown';
      break;
    default:
      ts = 'string';
  }
  return t.array ? (/^\w+$/.test(ts) ? `${ts}[]` : `(${ts})[]`) : ts;
}
