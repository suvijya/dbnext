/**
 * Django `models.py` generator.
 *
 * Each model keeps its table (`Meta.db_table`) and every field its column (`db_column` when the
 * Django default would differ). Foreign keys become `ForeignKey` / `OneToOneField` with `on_delete`
 * and a `related_name` for the reverse accessor; many-to-many relations become
 * `ManyToManyField(through=…)` pointing at the join model (or a plain `ManyToManyField(db_table=…)`
 * when the source only names a join table). Enums become `TextChoices`. Composite primary keys use
 * Django 5.2's `CompositePrimaryKey`. Composite foreign keys are not supported by Django: their
 * columns stay plain fields with a TODO.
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
  prismaEnumName,
  pyDocstring,
  pyLiteral,
  relationStem,
  Scope,
  skippedTodos,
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
import { PYTHON_RESERVED } from './sqlalchemy';

/** Django rejects field names that clash with these model attributes. */
const DJANGO_RESERVED = new Set(['pk', 'objects', 'save', 'delete', 'clean', 'Meta', 'DoesNotExist', 'MultipleObjectsReturned', 'models', 'Now', 'RandomUUID', 'ArrayField', 'uuid4']);

const ON_DELETE: Readonly<Record<ReferentialAction, string>> = {
  CASCADE: 'models.CASCADE',
  'SET NULL': 'models.SET_NULL',
  'SET DEFAULT': 'models.SET_DEFAULT',
  RESTRICT: 'models.RESTRICT',
  'NO ACTION': 'models.DO_NOTHING',
};

interface ModelInfo {
  table: GenTable;
  name: string;
  scope: Scope;
  /** Column → field name. */
  fields: Map<string, string>;
  /** Foreign key held by a single field (replaces its column fields). */
  fkFields: Map<GenForeignKey, string>;
  /** Rendered as `ManyToManyField(db_table=…)` only (no model). */
  autoJoin?: GenManyToMany;
}

export function generateDjango(model: SchemaModel, options: CodegenOptions = {}): string {
  const s = analyzeSchema(model, options);
  const todos = [...s.todos, ...skippedTodos(s, 'Django')];
  const scope = new Scope(PYTHON_RESERVED, (n) => `${n}Model`);
  scope.claim('models');
  const pg = s.dialect === 'postgresql';
  let usesArrayField = false;

  // Model and TextChoices class names share the module: names the source declares come first.
  // A join table that is not in the source and follows Django's own layout is created by Django itself.
  const autoJoin = (t: GenTable) => t.synthetic && !!t.joinOf?.guessed;
  const requests: NameRequest<GenEnum | GenTable>[] = [];
  for (const en of s.enums) {
    const declared = prismaEnumName(en, model);
    requests.push({ key: en, base: identifier(declared ?? modelName(en.name), 'E'), declared: !!declared });
  }
  requests.push(...modelNameRequests(s.tables.filter((t) => !autoJoin(t))));
  const names = takeNames(scope, requests);

  const choiceNames = new Map<GenEnum, string>();
  const members = new Map<GenEnum, Map<string, string>>();
  for (const en of s.enums) {
    choiceNames.set(en, names.get(en)!);
    const used = new Scope(PYTHON_RESERVED, (n) => `${n}_`);
    members.set(en, new Map(en.values.map((v) => [v, used.take(identifier(snakeCase(v).toUpperCase() || 'VALUE', 'V'))])));
  }
  const ctx: FieldContext = { choices: choiceNames, members, imports: new Set() };

  const infos = new Map<GenTable, ModelInfo>();
  for (const t of s.tables) {
    const info: ModelInfo = {
      table: t,
      name: '',
      scope: new Scope(new Set([...PYTHON_RESERVED, ...DJANGO_RESERVED]), (n) => `${n}_field`),
      fields: new Map(),
      fkFields: new Map(),
    };
    if (autoJoin(t)) info.autoJoin = t.joinOf;
    else info.name = names.get(t)!;
    infos.set(t, info);
  }

  // Field names: single-column foreign keys are one relation field (`customer` for `customer_id`).
  for (const t of s.tables) {
    const info = infos.get(t)!;
    for (const fk of t.outgoing) {
      if (fk.fromColumns.length !== 1 || infos.get(fk.to)!.autoJoin) continue;
      const column = fk.fromColumns[0];
      if (info.fkFields.size && [...info.fkFields.keys()].some((o) => o.fromColumns[0] === column)) continue;
      const stem = relationStem(fk, infos.get(fk.to)!.name);
      info.fkFields.set(fk, info.scope.take(fieldName(stem), [`${fieldName(stem)}_ref`]));
    }
    for (const c of t.columns) {
      const fk = [...info.fkFields.keys()].find((f) => f.fromColumns[0] === c.name);
      info.fields.set(c.name, fk ? info.fkFields.get(fk)! : info.scope.take(fieldName(c.name), [`${fieldName(c.name)}_field`]));
    }
  }

  // related_name of every relation, unique on the target model.
  const relatedNames = new Map<GenForeignKey, string>();
  for (const t of s.tables) {
    const target = infos.get(t)!;
    for (const fk of t.incoming) {
      const from = infos.get(fk.from)!;
      const field = from.fkFields.get(fk);
      if (!field) continue;
      const base = snakeCase(fk.oneToOne ? from.name : pluralize(from.name));
      const stem = fk.ambiguous || fk.from === fk.to ? `${field}_${base}` : base;
      relatedNames.set(fk, target.scope.take(identifier(stem, 'r')));
    }
  }
  const m2mFields = new Map<GenManyToMany, [string, string]>();
  for (const t of s.tables) {
    const m = t.joinOf;
    if (!m) continue;
    const a = infos.get(m.a)!;
    const b = infos.get(m.b)!;
    m2mFields.set(m, [a.scope.take(snakeCase(pluralize(b.name))), b.scope.take(snakeCase(pluralize(a.name)), [`${snakeCase(pluralize(a.name))}_of`])]);
  }

  const blocks: string[] = [];
  for (const en of s.enums) {
    const lines = [`class ${choiceNames.get(en)}(models.TextChoices):`];
    for (const [v, member] of members.get(en)!) lines.push(`    ${member} = ${dq(v)}`);
    blocks.push(lines.join('\n'));
  }

  let naiveDatetime = false;
  let nativeEnums = false;
  for (const t of s.tables) {
    const info = infos.get(t)!;
    if (info.autoJoin) continue;
    const lines: string[] = [];
    const classTodos = [...t.todos];
    for (const fk of t.outgoing) {
      if (fk.fromColumns.length > 1) classTodos.push(`composite foreign key (${fk.fromColumns.join(', ')}) -> ${fk.to.name}(${fk.toColumns.join(', ')}) is not supported by Django: kept as plain fields`);
    }
    let pkFields: string[] = t.primaryKey.map((c) => info.fields.get(c)!);
    if (!t.primaryKey.length) {
      const unique = t.uniques.find((u) => u.columns.every((c) => t.columns.some((x) => x.name === c && !x.column.nullable)));
      if (unique) {
        pkFields = unique.columns.map((c) => info.fields.get(c)!);
        classTodos.push(`Django requires a primary key: the unique (${unique.columns.join(', ')}) is used as a composite primary key`);
      } else {
        classTodos.push('Django requires a primary key and will add an "id" column: declare one by hand');
      }
    }
    for (const todo of classTodos) lines.push(`# TODO: ${oneLine(todo)}`);
    lines.push(`class ${info.name}(models.Model):`);
    if (t.entity.comment && !t.synthetic) lines.push(`    ${pyDocstring(t.entity.comment)}`, '');
    if (pkFields.length > 1) lines.push(`    pk = models.CompositePrimaryKey(${pkFields.map(dq).join(', ')})`);
    const done = new Set<GenForeignKey>();
    for (const c of t.columns) {
      const fk = [...info.fkFields.keys()].find((f) => f.fromColumns[0] === c.name);
      if (fk) {
        if (done.has(fk)) continue;
        done.add(fk);
        lines.push(foreignKeyLine(c, fk, info, infos, relatedNames.get(fk), pkFields.length === 1 && pkFields[0] === info.fields.get(c.name)));
        continue;
      }
      if (c.type.kind === 'datetime' && pg) naiveDatetime = true;
      if (c.enum && pg) nativeEnums = true;
      const r = fieldLine(c, info, ctx, pkFields.length === 1 && pkFields[0] === info.fields.get(c.name), s.dialect);
      if (r.arrayField) usesArrayField = true;
      lines.push(r.line);
    }
    for (const m of t.manyToMany) {
      const names = m2mFields.get(m);
      if (!names || m.a !== t) continue;
      const join = infos.get(m.join)!;
      const target = m.b === t ? '"self"' : dq(infos.get(m.b)!.name);
      const args = [target];
      if (join.autoJoin) args.push(`db_table=${dq(m.join.name)}`);
      else {
        args.push(`through=${dq(join.name)}`);
        if (m.a === m.b) args.push(`through_fields=(${dq(join.fields.get(m.aKey.fromColumns[0])!)}, ${dq(join.fields.get(m.bKey.fromColumns[0])!)})`);
      }
      args.push(`related_name=${dq(names[1])}`);
      if (m.a === m.b) args.push('symmetrical=False');
      const note = join.autoJoin ? `  # TODO: ${oneLine(m.join.todos.join('; '))}` : '';
      lines.push(`    ${names[0]} = models.ManyToManyField(${args.join(', ')})${note}`);
    }
    lines.push('', '    class Meta:', `        db_table = ${dq(t.name)}`, '        managed = True');
    const constraints = t.uniques.filter((u) => !(t.primaryKey.length === 0 && u.columns.map((c) => info.fields.get(c)!).join() === pkFields.join()));
    if (constraints.length) {
      lines.push('        constraints = [');
      for (const u of constraints) {
        lines.push(`            models.UniqueConstraint(fields=[${u.columns.map((c) => dq(info.fields.get(c)!)).join(', ')}], name=${dq(u.name ?? `${t.name}_${u.columns.join('_')}_key`)}),`);
      }
      lines.push('        ]');
    }
    if (t.indexes.length) {
      lines.push('        indexes = [');
      for (const ix of t.indexes) {
        const name = ix.name ?? `${t.name}_${ix.columns.join('_')}_idx`;
        // Django index names: at most 30 characters, not starting with `_` or a digit (models.E033 / E034).
        const djangoName = (/^[_\d]/.test(name) ? `ix${name}` : name).slice(0, 30);
        const short = djangoName !== name ? `  # TODO: Django index names are limited (30 characters, no leading "_" or digit), the database name is "${name}"` : '';
        lines.push(`            models.Index(fields=[${ix.columns.map((c) => dq(info.fields.get(c)!)).join(', ')}], name=${dq(djangoName)}),${short}`);
      }
      lines.push('        ]');
    }
    if (t.entity.comment && !t.synthetic) lines.push(`        db_table_comment = ${dq(t.entity.comment)}`);
    blocks.push(lines.join('\n'));
  }

  if (s.tables.some((t) => !!t.schema)) todos.push('tables in non-default schemas keep their bare db_table name: set the search path or quote the schema by hand');
  if (naiveDatetime) todos.push('Django\'s DateTimeField is "timestamp with time zone" on PostgreSQL: columns declared "timestamp" (without time zone) differ');
  if (nativeEnums) todos.push('PostgreSQL enum types are mapped to CharField with choices: Django does not create enum types');

  const out: string[] = [];
  for (const line of headerLines(s, 'Django models (Django 5.2+)')) out.push(`# ${line}`);
  for (const todo of todos) out.push(`# TODO: ${oneLine(todo)}`);
  out.push('');
  if (ctx.imports.has('uuid4')) out.push('from uuid import uuid4', '');
  if (usesArrayField) out.push('from django.contrib.postgres.fields import ArrayField');
  if (ctx.imports.has('RandomUUID')) out.push('from django.contrib.postgres.functions import RandomUUID');
  out.push('from django.db import models');
  if (ctx.imports.has('Now')) out.push('from django.db.models.functions import Now');
  for (const b of blocks) out.push('', '', b);
  return `${out.join('\n')}\n`;
}

/** `UserProfile` / `user_profile` → `UserProfile` (choices class names). */
function modelName(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
}

/** Django field names: snake_case, no double underscores, not ending with `_`. */
function fieldName(column: string): string {
  let f = identifier(snakeCase(column) || column.toLowerCase(), 'f').replace(/__+/g, '_').replace(/_+$/, '');
  if (!f || /^_/.test(f)) f = `f${f}`;
  return f;
}

function foreignKeyLine(c: GenColumn, fk: GenForeignKey, info: ModelInfo, infos: Map<GenTable, ModelInfo>, relatedName: string | undefined, primaryKey: boolean): string {
  const field = info.fkFields.get(fk)!;
  const target = fk.to === fk.from ? '"self"' : dq(infos.get(fk.to)!.name);
  const args = [target, `on_delete=${ON_DELETE[fk.onDelete ?? 'NO ACTION']}`];
  if (primaryKey) args.push('primary_key=True');
  if (relatedName) args.push(`related_name=${dq(relatedName)}`);
  if (c.name !== `${field}_id`) args.push(`db_column=${dq(c.name)}`);
  if (!fk.toPrimaryKey) args.push(`to_field=${dq(infos.get(fk.to)!.fields.get(fk.toColumns[0])!)}`);
  if (c.column.nullable && !primaryKey) args.push('null=True', 'blank=True');
  if (c.column.unique && !fk.oneToOne && !primaryKey) args.push('unique=True');
  const notes = [...c.todos];
  if (fk.inferred) notes.push('inferred from the column name: no foreign key is declared in the source');
  if (fk.onUpdate && fk.onUpdate !== 'NO ACTION' && fk.onUpdate !== 'RESTRICT') notes.push(`ON UPDATE ${fk.onUpdate} has no Django equivalent`);
  const kind = fk.oneToOne ? 'OneToOneField' : 'ForeignKey';
  return `    ${field} = models.${kind}(${args.join(', ')})${notes.length ? `  # TODO: ${notes.map(oneLine).join('; ')}` : ''}`;
}

interface FieldContext {
  choices: Map<GenEnum, string>;
  /** Enum value → TextChoices member name. */
  members: Map<GenEnum, Map<string, string>>;
  imports: Set<string>;
}

function fieldLine(c: GenColumn, info: ModelInfo, ctx: FieldContext, primaryKey: boolean, dialect: string): { line: string; arrayField: boolean } {
  const field = info.fields.get(c.name)!;
  const notes = [...c.todos];
  const integer = c.type.kind === 'smallint' || c.type.kind === 'integer' || c.type.kind === 'bigint';
  let kind: string;
  const args: string[] = [];
  if (c.autoIncrement && integer && primaryKey && !c.type.array) {
    kind = c.type.kind === 'smallint' ? 'SmallAutoField' : c.type.kind === 'bigint' ? 'BigAutoField' : 'AutoField';
  } else {
    const r = scalarField(c, ctx.choices, notes);
    kind = r.kind;
    args.push(...r.args);
    if (c.autoIncrement && integer) notes.push('the database generates this value (identity / serial) but it is not the primary key');
  }
  let arrayField = false;
  let expr = `models.${kind}(${args.join(', ')})`;
  if (c.type.array) {
    if (dialect === 'postgresql') {
      arrayField = true;
      expr = `ArrayField(${expr})`;
    } else {
      notes.push(`array column: ${dialect} has no array type, stored as JSON`);
      expr = 'models.JSONField()';
    }
  }
  const opts: string[] = [];
  if (primaryKey) opts.push('primary_key=True');
  if (field !== c.name) opts.push(`db_column=${dq(c.name)}`);
  if (c.column.nullable && !primaryKey) opts.push('null=True', 'blank=True');
  if (c.column.unique && !primaryKey) opts.push('unique=True');
  const def = dbDefault(c, ctx, dialect, notes);
  if (def) opts.push(def);
  if (c.column.comment) opts.push(`db_comment=${dq(c.column.comment)}`);
  if (opts.length) expr = expr.replace(/\)$/, `${expr.endsWith('()') ? '' : ', '}${opts.join(', ')})`);
  return { line: `    ${field} = ${expr}${notes.length ? `  # TODO: ${notes.map(oneLine).join('; ')}` : ''}`, arrayField };
}

function scalarField(c: GenColumn, choices: Map<GenEnum, string>, notes: string[]): { kind: string; args: string[] } {
  const t = c.type;
  switch (t.kind) {
    case 'string':
      return t.length ? { kind: 'CharField', args: [`max_length=${t.length}`] } : { kind: 'TextField', args: [] };
    case 'text':
      return { kind: 'TextField', args: [] };
    case 'char':
      notes.push(`fixed-length char(${t.length ?? 1}): Django creates varchar`);
      return { kind: 'CharField', args: [`max_length=${t.length ?? 1}`] };
    case 'smallint':
      return { kind: 'SmallIntegerField', args: [] };
    case 'integer':
      return { kind: 'IntegerField', args: [] };
    case 'bigint':
      return { kind: 'BigIntegerField', args: [] };
    case 'float':
    case 'double':
      return { kind: 'FloatField', args: [] };
    case 'decimal':
      if (t.precision !== undefined) return { kind: 'DecimalField', args: [`max_digits=${t.precision}`, `decimal_places=${t.scale ?? 0}`] };
      notes.push('precision not declared in the source');
      return { kind: 'DecimalField', args: ['max_digits=19', 'decimal_places=4'] };
    case 'boolean':
      return { kind: 'BooleanField', args: [] };
    case 'date':
      return { kind: 'DateField', args: [] };
    case 'time':
      return { kind: 'TimeField', args: [] };
    case 'datetime':
    case 'timestamptz':
      return { kind: 'DateTimeField', args: [] };
    case 'interval':
      return { kind: 'DurationField', args: [] };
    case 'uuid':
      return { kind: 'UUIDField', args: [] };
    case 'json':
      return { kind: 'JSONField', args: [] };
    case 'binary':
      return { kind: 'BinaryField', args: [] };
    case 'enum':
      if (c.enum) {
        const max = Math.max(1, ...c.enum.values.map((v) => v.length));
        return { kind: 'CharField', args: [`max_length=${max}`, `choices=${choices.get(c.enum)}.choices`] };
      }
      return { kind: 'CharField', args: ['max_length=255'] };
    case 'objectid':
      return { kind: 'CharField', args: ['max_length=24'] };
    case 'unknown':
      return { kind: 'TextField', args: [] };
  }
}

/** Database-level default (`db_default`, Django 5.0+), so the database keeps its own default. */
function dbDefault(c: GenColumn, ctx: FieldContext, dialect: string, notes: string[]): string | undefined {
  const d = c.default;
  if (!d) return undefined;
  switch (d.kind) {
    case 'now':
      ctx.imports.add('Now');
      return 'db_default=Now()';
    case 'uuid':
      if (d.expression && dialect === 'postgresql' && /^gen_random_uuid/i.test(d.expression)) {
        ctx.imports.add('RandomUUID');
        return 'db_default=RandomUUID()';
      }
      if (d.expression) {
        notes.push(`database default ${d.expression} not generated`);
        return undefined;
      }
      // Generated in Python, as the source does (CharField / TextField store its string form).
      ctx.imports.add('uuid4');
      return 'default=uuid4';
    case 'string': {
      const member = c.enum ? ctx.members.get(c.enum)?.get(d.value) : undefined;
      return member ? `db_default=${ctx.choices.get(c.enum!)}.${member}` : `db_default=${dq(d.value)}`;
    }
    case 'number':
      return `db_default=${d.text}`;
    case 'boolean':
      return `db_default=${d.value ? 'True' : 'False'}`;
    case 'json':
      return `db_default=${pyLiteral(JSON.parse(d.text))}`;
    case 'emptyArray':
      return 'db_default=[]';
    case 'null':
    case 'unsupported':
      return undefined;
    case 'expression':
      notes.push(`database default ${d.sql} not generated: use db_default with a Django expression`);
      return undefined;
  }
}
