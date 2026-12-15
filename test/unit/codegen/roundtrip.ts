/**
 * Round-trip helpers: generated code is parsed again by DBNext's own parser for that technology and
 * compared with the original model through a fingerprint of what defines the DATABASE (table and
 * column names, nullability, primary keys, foreign keys with their referential actions, many-to-many
 * join tables, unique sets, enum values). Code identifiers and relation names are not compared.
 */

import { analyzeSchema, relationActions, type GenDefault } from '../../../src/core/codegen/common';
import { logicalType, type LogicalKind } from '../../../src/core/logicalType';
import type { Entity, SchemaModel } from '../../../src/core/model';
import { modelFrom } from './fixtures';

export interface Fingerprint {
  tables: string[];
  columns: string[];
  foreignKeys: string[];
  manyToMany: string[];
  uniques: string[];
  enums: string[];
}

/** Coarse type families: parsers of different technologies spell the same database type differently. */
const FAMILY: Readonly<Record<LogicalKind, string>> = {
  string: 'text',
  text: 'text',
  char: 'text',
  uuid: 'uuid',
  smallint: 'int',
  integer: 'int',
  bigint: 'int',
  float: 'number',
  double: 'number',
  decimal: 'number',
  boolean: 'bool',
  date: 'date',
  time: 'time',
  datetime: 'datetime',
  timestamptz: 'datetime',
  interval: 'interval',
  json: 'json',
  binary: 'binary',
  enum: 'enum',
  objectid: 'objectid',
  unknown: 'unknown',
};

const ACTION = (a: string | undefined): string => {
  const v = (a ?? 'NO ACTION').replace(/[_\s]+/g, ' ').trim().toUpperCase();
  if (v === 'NOACTION') return 'NO ACTION';
  if (v === 'SETNULL') return 'SET NULL';
  if (v === 'SETDEFAULT') return 'SET DEFAULT';
  // Without a declared action the database uses NO ACTION, which behaves like RESTRICT for these checks.
  return v === 'RESTRICT' ? 'NO ACTION' : v;
};

export function fingerprint(model: SchemaModel): Fingerprint {
  const byId = new Map(model.entities.map((e) => [e.id, e]));
  const tables = model.entities.filter((e) => e.kind === 'table' && !e.joinTable);
  const name = (e: Entity | undefined) => (e ? e.name : '?');
  const fp: Fingerprint = { tables: [], columns: [], foreignKeys: [], manyToMany: [], uniques: [], enums: [] };
  for (const e of tables) {
    fp.tables.push(e.name);
    const pk = e.columns.filter((c) => c.primaryKey).map((c) => c.name);
    for (const c of e.columns) {
      const t = logicalType(c, { model, sources: e.sources, engine: e.engine });
      fp.columns.push(`${e.name}.${c.name}: ${FAMILY[t.kind]}${t.array ? '[]' : ''}${c.nullable && !c.primaryKey ? '?' : ''}${c.primaryKey ? ' pk' : ''}`);
      if (t.kind === 'enum' && t.enumId) {
        const en = model.enums.find((x) => x.id === t.enumId);
        if (en) fp.enums.push(`${e.name}.${c.name}: ${en.values.join('|')}`);
      }
    }
    const uniques = new Set<string>();
    for (const c of e.columns) if (c.unique && !(c.primaryKey && pk.length === 1)) uniques.add(c.name);
    for (const ix of e.indexes) if (ix.unique && ix.columns.join(',') !== pk.join(',')) uniques.add(ix.columns.join(','));
    for (const u of uniques) fp.uniques.push(`${e.name}(${u})`);
  }
  const tableIds = new Set(tables.map((e) => e.id));
  for (const r of model.relations) {
    if (r.cardinality === 'many-to-many') {
      const pair = [name(byId.get(r.from)), name(byId.get(r.to))].sort();
      const join = r.through ? name(byId.get(r.through)) : r.throughName ?? '?';
      fp.manyToMany.push(`${pair[0]} <> ${pair[1]} via ${join}`);
    } else if (tableIds.has(r.from) && r.kind !== 'inferred') {
      const from = byId.get(r.from)!;
      const optional = r.fromColumns.some((c) => from.columns.find((x) => x.name === c)?.nullable);
      const actions = relationActions(r, optional);
      fp.foreignKeys.push(`${from.name}(${r.fromColumns.join(',')}) -> ${name(byId.get(r.to))}(${r.toColumns.join(',')}) ${ACTION(actions.onDelete)} / ${ACTION(actions.onUpdate)}`);
    }
  }
  for (const k of Object.keys(fp) as (keyof Fingerprint)[]) fp[k] = [...new Set(fp[k])].sort();
  return fp;
}

/** Parses generated `text` as if it were the file at `path` in a workspace. */
export function reparse(path: string, text: string): SchemaModel {
  return modelFrom([{ path, text }], 'roundtrip');
}

/** Lines in `a` missing from `b` and the reverse, per fingerprint section (empty object = identical). */
export function fingerprintDiff(a: Fingerprint, b: Fingerprint): Record<string, { missing: string[]; extra: string[] }> {
  const out: Record<string, { missing: string[]; extra: string[] }> = {};
  for (const k of Object.keys(a) as (keyof Fingerprint)[]) {
    const missing = a[k].filter((x) => !b[k].includes(x));
    const extra = b[k].filter((x) => !a[k].includes(x));
    if (missing.length || extra.length) out[k] = { missing, extra };
  }
  return out;
}

/** Canonical text of a normalised default: what the database (or the ORM, for application-generated values) puts in a new row. */
function defaultText(d: GenDefault): string | undefined {
  switch (d.kind) {
    case 'now':
      return 'now';
    case 'uuid':
      return d.expression ? 'uuid (database)' : 'uuid (application)';
    case 'string':
      return JSON.stringify(d.value);
    case 'number':
      return String(d.value);
    case 'boolean':
      return String(d.value);
    case 'json':
      return `json ${d.text}`;
    case 'emptyArray':
      return '[]';
    case 'expression':
      return `sql ${d.sql.replace(/\s+/g, '').toLowerCase()}`;
    default:
      // `null` is the default of every nullable column; `unsupported` values become TODOs.
      return undefined;
  }
}

/** `table.column = default` for every column default the generators understand, sorted. */
export function defaultsFingerprint(model: SchemaModel): string[] {
  const out: string[] = [];
  for (const t of analyzeSchema(model).tables) {
    if (t.entity.joinTable) continue;
    for (const c of t.columns) {
      const text = c.default && defaultText(c.default);
      if (text !== undefined) out.push(`${t.name}.${c.name} = ${text}`);
    }
  }
  return out.sort();
}
