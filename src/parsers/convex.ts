/**
 * Convex parser (`convex/schema.ts`, `.js` and friends).
 *
 * Reads `defineSchema({ users: defineTable({ … }).index(…), … })`. Every table becomes a document
 * collection (kind `collection`, so ids live in the `doc:` namespace): Convex stores JSON-like
 * documents with nested objects and arrays, and a repository that is migrating from SQL to Convex
 * must not merge a Convex `users` table into a SQL `users` table. The system fields `_id` (primary
 * key) and `_creationTime` are added to every table.
 *
 * Validators: `v.optional(x)` → nullable (the field may be missing), `v.union(…, v.null())` /
 * `v.nullable(x)` → nullable, unions of literals → an enum named `<table>_<field>`, `v.array(x)` →
 * array column, `v.object({…})` / `v.record(…)` → a single `object` / `record` column.
 * `v.id("teams")` → many-to-one to `teams` (`v.array(v.id("t"))` → many-to-many without a join
 * table; ids nested in objects link the top-level field).
 *
 * Tables, field objects and validators may be declared in variables of the same file
 * (`const users = defineTable(…)`, `defineTable(userFields)`, `...userFields`,
 * `...userValidator.fields`). Tables imported from other files keep only their system fields;
 * spreads of tables defined elsewhere (e.g. `...authTables` of Convex Auth) are skipped.
 */

import type { Column, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { emptyResult } from '../core/model';
import { baseName, column, sourceRef, type SchemaParser } from '../core/parser';
import { Code, numberValue, stringValue, type Span } from '../core/text';
import { JS_EXTENSIONS } from './shared/jsmodels';
import { docComment, findConsts } from './shared/jsorm';

/** Nesting limit for variable indirections and nested validators (guards against cycles). */
const MAX_DEPTH = 8;

const SCALARS: Readonly<Record<string, string>> = {
  string: 'string',
  number: 'number',
  float64: 'float64',
  int64: 'int64',
  bigint: 'int64',
  boolean: 'boolean',
  null: 'null',
  bytes: 'bytes',
  any: 'any',
};

export const convexParser: SchemaParser = {
  kind: 'convex',
  extensions: [...JS_EXTENSIONS],
  filePatterns: ['**/schema.{ts,mts,cts,js,mjs,cjs}'],
  detect(file: SourceFile): boolean {
    if (!/^schema\.[cm]?[jt]s$/i.test(baseName(file.path))) return false;
    const t = file.text;
    return t.includes('defineSchema') && /["']convex\/server["']/.test(t);
  },
  parse,
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Expressions
// ─────────────────────────────────────────────────────────────────────────────────────────────

type Expr =
  | { t: 'object'; open: number }
  /** `callee(…)`; `base` is the last segment of the dotted callee `path` (`v.string` → `string`). */
  | { t: 'call'; path: string[]; base: string; open: number }
  /** Identifier or member access (`users`, `userValidator.fields`). */
  | { t: 'ref'; path: string[] }
  | { t: 'other' };

const HEAD_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*/;

class Ctx {
  readonly code: Code;
  private readonly consts = new Map<string, number>();

  constructor(
    readonly file: SourceFile,
    readonly result: ParseResult,
  ) {
    this.code = new Code(file.text, 'js');
    for (const c of findConsts(this.code)) if (!this.consts.has(c.name)) this.consts.set(c.name, c.valueStart);
  }

  /** Classifies the expression starting at (or after whitespace following) `pos`. */
  exprAt(pos: number): Expr {
    const m = this.code.masked;
    let i = pos;
    while (i < m.length && /\s/.test(m[i])) i++;
    if (m[i] === '{') return { t: 'object', open: i };
    if (m[i] === '(') return this.exprAt(i + 1); // parenthesised expression
    const head = HEAD_RE.exec(m.slice(i, i + 200));
    if (!head) return { t: 'other' };
    const path = head[0].split('.').map((s) => s.trim());
    let j = i + head[0].length;
    while (j < m.length && /\s/.test(m[j])) j++;
    if (m[j] === '(') return { t: 'call', path, base: path[path.length - 1], open: j };
    if (path[0] === 'new' || path[0] === 'await') return { t: 'other' };
    return { t: 'ref', path };
  }

  hasConst(name: string): boolean {
    return this.consts.has(name);
  }

  /** Follows `const x = …` indirections in this file. */
  deref(e: Expr, depth: number): Expr {
    let cur = e;
    for (let d = depth; cur.t === 'ref' && d < MAX_DEPTH; d++) {
      const start = this.consts.get(cur.path[0]);
      if (start === undefined) return cur;
      const next = this.exprAt(start);
      if (cur.path.length === 1) {
        cur = next;
        continue;
      }
      // `userValidator.fields` → the object of `v.object({…})`
      if (cur.path.length === 2 && cur.path[1] === 'fields') {
        const target = this.deref(next, d + 1);
        if (target.t === 'call' && target.base === 'object') {
          const arg = this.code.args(target.open).positional[0];
          return arg ? this.exprAt(arg.start) : { t: 'other' };
        }
      }
      return cur;
    }
    return cur;
  }

  /** `.name(…)` calls chained after the bracket that closes at `close`. */
  chainAfter(close: number): { name: string; open: number }[] {
    const m = this.code.masked;
    const out: { name: string; open: number }[] = [];
    let i = close + 1;
    for (;;) {
      while (i < m.length && /\s/.test(m[i])) i++;
      if (m[i] !== '.') return out;
      const id = /^\.\s*([A-Za-z_$][\w$]*)\s*\(/.exec(m.slice(i, i + 120));
      if (!id) return out;
      const open = i + id[0].length - 1;
      out.push({ name: id[1], open });
      const c = this.code.closing(open);
      if (c < 0) return out;
      i = c + 1;
    }
  }

  /** Object literal items as `[key, value offset, item span]`, spreads as `['...', offset, span]`. */
  entries(open: number): [string, number, Span][] {
    const out: [string, number, Span][] = [];
    for (const part of this.code.items(open)) {
      const t = part.text;
      if (t.startsWith('...')) {
        out.push(['...', part.start + 3, part]);
        continue;
      }
      const m = /^(?:([A-Za-z_$][\w$]*)|"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)')\s*:(?!:)\s*/.exec(t);
      if (m) out.push([m[1] ?? m[2] ?? m[3], part.start + m[0].length, part]);
      else if (/^[A-Za-z_$][\w$]*$/.test(t)) out.push([t, part.start, part]); // shorthand `{ users }`
    }
    return out;
  }

  line(offset: number): number {
    return this.code.lineAt(offset);
  }

  /** Doc comment above an object item, only when the item starts its own line. */
  doc(offset: number): string | undefined {
    const before = this.code.masked.slice(this.code.lineStart(this.code.lineAt(offset)), offset);
    return before.trim() === '' ? docComment(this.code, offset) : undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Parsing
// ─────────────────────────────────────────────────────────────────────────────────────────────

function parse(file: SourceFile): ParseResult {
  const result = emptyResult('definition');
  if (!file.text) return result;
  const ctx = new Ctx(file, result);
  const m = ctx.code.masked;
  const re = /\bdefineSchema\s*\(/g;
  let mt: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((mt = re.exec(m))) {
    const open = mt.index + mt[0].length - 1;
    const first = ctx.code.args(open).positional[0];
    if (!first) continue;
    const tables = ctx.deref(ctx.exprAt(first.start), 0);
    if (tables.t !== 'object') continue;
    if (!result.engines?.length) result.engines = [{ engine: 'convex', line: ctx.line(mt.index), detail: 'Convex defineSchema' }];
    readTables(ctx, tables.open, seen, 0);
  }
  return result;
}

function readTables(ctx: Ctx, open: number, seen: Set<string>, depth: number): void {
  if (depth > MAX_DEPTH) return;
  for (const [key, valueStart, part] of ctx.entries(open)) {
    if (key === '...') {
      const spread = ctx.deref(ctx.exprAt(valueStart), depth + 1);
      if (spread.t === 'object') readTables(ctx, spread.open, seen, depth + 1);
      continue; // tables spread from another module (`...authTables`) are not known here
    }
    if (seen.has(key)) continue;
    seen.add(key);
    readTable(ctx, key, valueStart, part, depth);
  }
}

function readTable(ctx: Ctx, name: string, valueStart: number, part: Span, depth: number): void {
  const { file, result } = ctx;
  const line = ctx.line(part.start);
  const columns: Column[] = [];
  const indexes: IndexDef[] = [];
  const entity: RawEntity = { name, kind: 'collection', nameCertainty: 2, columns, engine: 'convex', source: sourceRef(file, line) };
  const comment = ctx.doc(part.start);
  if (comment) entity.comment = comment;

  // Unwrap variable indirections and chained index calls on variables (`usersTable.index(…)`).
  let expr = ctx.exprAt(valueStart);
  let defineOpen = -1;
  const chained: { name: string; open: number }[] = [];
  for (let d = depth; d < MAX_DEPTH; d++) {
    if (expr.t === 'call' && expr.base === 'defineTable') {
      defineOpen = expr.open;
      const close = ctx.code.closing(expr.open);
      if (close >= 0) chained.push(...ctx.chainAfter(close));
      break;
    }
    if (expr.t === 'call' && expr.path.length === 2 && ctx.hasConst(expr.path[0])) {
      // `usersTable.index(…)`: indexes chained onto a table variable.
      const close = ctx.code.closing(expr.open);
      chained.push({ name: expr.base, open: expr.open }, ...(close >= 0 ? ctx.chainAfter(close) : []));
      expr = { t: 'ref', path: [expr.path[0]] };
      continue;
    }
    if (expr.t !== 'ref') break;
    const next = ctx.deref(expr, d);
    if (next === expr) break;
    expr = next;
  }

  const fields = new Map<string, FieldInfo[]>();
  const fieldLines = new Map<string, Span>();
  if (defineOpen >= 0) {
    const arg = ctx.code.args(defineOpen).positional[0];
    if (arg) collectDocument(ctx, ctx.exprAt(arg.start), fields, fieldLines, depth);
  } else {
    (result.warnings ??= []).push({ line, message: `Convex table "${name}" is defined outside this file; only its system fields are shown.` });
  }

  columns.push(
    column('_id', `Id<"${name}">`, { nullable: false, primaryKey: true, generated: true, source: sourceRef(file, line) }),
    column('_creationTime', 'number', { nullable: false, generated: true, source: sourceRef(file, line) }),
  );
  for (const [fieldName, infos] of fields) {
    if (columns.some((c) => c.name === fieldName)) continue;
    const info = mergeInfos(infos);
    const span = fieldLines.get(fieldName)!;
    const col = column(fieldName, info.type, { nullable: info.optional || info.nullable, source: sourceRef(file, ctx.line(span.start)) });
    if (info.isArray) col.isArray = true;
    const doc = ctx.doc(span.start);
    if (doc) col.comment = doc;
    if (info.literals?.length) {
      const enumName = `${name}_${fieldName}`;
      col.enumRef = enumName;
      result.enums.push({ name: enumName, values: info.literals, source: sourceRef(file, ctx.line(span.start)) });
    }
    columns.push(col);
    for (const ref of info.ids) {
      const rel: RawRelation = {
        from: { name },
        fromColumns: [fieldName],
        to: { name: ref.table },
        toColumns: [],
        cardinality: ref.many ? 'many-to-many' : 'many-to-one',
        kind: 'orm',
        navigation: fieldName,
        source: sourceRef(file, ctx.line(span.start)),
      };
      if (!ref.many) rel.optional = col.nullable;
      result.relations.push(rel);
    }
  }

  for (const call of chained) {
    const args = ctx.code.args(call.open);
    const idxName = stringValue(args.positional[0]?.text);
    const second = args.positional[1];
    let cols: string[] = [];
    if (call.name === 'index' && second?.text.startsWith('[')) {
      cols = ctx.code.items(second.start).map((s) => stringValue(s.text)).filter((s): s is string => !!s);
    } else if ((call.name === 'searchIndex' || call.name === 'vectorIndex') && second?.text.startsWith('{')) {
      const opts = ctx.code.object(second.start);
      const field = stringValue(opts.get(call.name === 'searchIndex' ? 'searchField' : 'vectorField')?.text);
      if (field) cols = [field];
    } else continue;
    if (!cols.length) continue;
    const ix: IndexDef = { columns: cols, unique: false, source: sourceRef(file, ctx.line(call.open)) };
    if (idxName) ix.name = idxName;
    indexes.push(ix);
  }
  if (indexes.length) entity.indexes = indexes;
  result.entities.push(entity);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Documents and validators
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface IdRef {
  table: string;
  many: boolean;
}

interface FieldInfo {
  type: string;
  optional: boolean;
  nullable: boolean;
  isArray: boolean;
  ids: IdRef[];
  /** Values of a literal union (`v.union(v.literal("a"), v.literal("b"))`). */
  literals?: string[];
  /** A single `v.literal(x)`. */
  literal?: string;
}

const info = (type: string, extra: Partial<FieldInfo> = {}): FieldInfo => ({ type, optional: false, nullable: false, isArray: false, ids: [], ...extra });

/**
 * Fields of a document validator: an object literal, `v.object({…})`, or `v.union` of objects (a
 * table storing several document shapes; fields missing from some shapes are nullable).
 */
function collectDocument(ctx: Ctx, e: Expr, fields: Map<string, FieldInfo[]>, lines: Map<string, Span>, depth: number): void {
  if (depth > MAX_DEPTH) return;
  const x = ctx.deref(e, depth);
  if (x.t === 'object') {
    collectFields(ctx, x.open, fields, lines, depth);
    return;
  }
  if (x.t !== 'call') return;
  const args = ctx.code.args(x.open).positional;
  if (x.base === 'object' && args[0]) {
    collectDocument(ctx, ctx.exprAt(args[0].start), fields, lines, depth + 1);
  } else if (x.base === 'union') {
    const shapes = args.map(() => new Map<string, FieldInfo[]>());
    args.forEach((a, i) => collectDocument(ctx, ctx.exprAt(a.start), shapes[i], lines, depth + 1));
    for (const shape of shapes) {
      for (const [k, v] of shape) {
        const list = fields.get(k) ?? [];
        list.push(...v);
        fields.set(k, list);
      }
    }
    for (const [k, list] of fields) {
      const present = shapes.filter((s) => s.has(k)).length;
      if (present < shapes.length) list.push(info('', { optional: true }));
    }
  }
}

function collectFields(ctx: Ctx, open: number, fields: Map<string, FieldInfo[]>, lines: Map<string, Span>, depth: number): void {
  for (const [key, valueStart, part] of ctx.entries(open)) {
    if (key === '...') {
      collectDocument(ctx, ctx.exprAt(valueStart), fields, lines, depth + 1);
      continue;
    }
    // Within one object a later key overrides an earlier one (`{ ...base, name: v.string() }`).
    fields.set(key, [analyze(ctx, ctx.exprAt(valueStart), depth + 1)]);
    if (!lines.has(key)) lines.set(key, part);
  }
}

/** Combines the descriptions of one field coming from several document shapes. */
function mergeInfos(list: FieldInfo[]): FieldInfo {
  const real = list.filter((x) => x.type !== '' || x.ids.length || x.literals);
  if (list.length === 1) return finishLiteral(list[0]);
  const out = info('', { optional: list.some((x) => x.optional), nullable: list.some((x) => x.nullable) });
  const types = [...new Set(real.map((x) => x.type).filter(Boolean))];
  out.type = types.join(' | ');
  out.isArray = real.length > 0 && real.every((x) => x.isArray);
  for (const x of real) for (const r of x.ids) addId(out.ids, r);
  const literals = real.flatMap((x) => x.literals ?? (x.literal !== undefined ? [x.literal] : []));
  if (literals.length && real.every((x) => x.literals || x.literal !== undefined)) out.literals = [...new Set(literals)];
  return out;
}

/** A lone `v.literal("x")` keeps a descriptive type instead of becoming a one-value enum. */
function finishLiteral(x: FieldInfo): FieldInfo {
  if (x.literal !== undefined && !x.literals) return { ...x, type: `literal(${JSON.stringify(x.literal)})` };
  return x;
}

function addId(list: IdRef[], r: IdRef): void {
  if (!list.some((x) => x.table === r.table && x.many === r.many)) list.push(r);
}

function analyze(ctx: Ctx, e: Expr, depth: number): FieldInfo {
  if (depth > MAX_DEPTH) return info('');
  const x = ctx.deref(e, depth);
  if (x.t === 'ref') return info(x.path.join('.')); // validator imported from another module
  if (x.t === 'object') return objectInfo(ctx, x.open, depth);
  if (x.t !== 'call') return info('');
  const args = ctx.code.args(x.open).positional;
  const arg = (i: number): Expr => (args[i] ? ctx.exprAt(args[i].start) : { t: 'other' });
  switch (x.base) {
    case 'id': {
      const table = stringValue(args[0]?.text);
      return table ? info(`Id<"${table}">`, { ids: [{ table, many: false }] }) : info('id');
    }
    case 'optional':
      return { ...analyze(ctx, arg(0), depth + 1), optional: true };
    case 'nullable':
      return { ...analyze(ctx, arg(0), depth + 1), nullable: true };
    case 'array': {
      const inner = analyze(ctx, arg(0), depth + 1);
      return { ...inner, isArray: true, optional: false, nullable: false, ids: inner.ids.map((r) => ({ ...r, many: true })) };
    }
    case 'object': {
      const o = arg(0);
      const d = ctx.deref(o, depth + 1);
      return d.t === 'object' ? objectInfo(ctx, d.open, depth) : info('object');
    }
    case 'record': {
      const inner = analyze(ctx, arg(1), depth + 1);
      return info('record', { ids: inner.ids.map((r) => ({ ...r, many: true })) });
    }
    case 'literal': {
      const raw = args[0]?.text ?? '';
      const s = stringValue(raw);
      const n = numberValue(raw);
      const lit = s ?? (n !== undefined ? String(n) : /^(true|false)$/.test(raw.trim()) ? raw.trim() : undefined);
      const type = s !== undefined ? 'string' : n !== undefined ? 'number' : lit !== undefined ? 'boolean' : 'literal';
      return lit !== undefined ? info(type, { literal: lit }) : info(type);
    }
    case 'union':
      return unionInfo(args.map((a) => analyze(ctx, ctx.exprAt(a.start), depth + 1)));
    default: {
      const scalar = SCALARS[x.base];
      return info(scalar ?? '');
    }
  }
}

/** A nested object is one column; ids inside it link the top-level field. */
function objectInfo(ctx: Ctx, open: number, depth: number): FieldInfo {
  const out = info('object');
  if (depth > MAX_DEPTH) return out;
  for (const [key, valueStart] of ctx.entries(open)) {
    const inner = key === '...' ? undefined : analyze(ctx, ctx.exprAt(valueStart), depth + 1);
    if (inner) for (const r of inner.ids) addId(out.ids, r);
  }
  return out;
}

function unionInfo(members: FieldInfo[]): FieldInfo {
  const nonNull = members.filter((m) => m.type !== 'null');
  const nullable = nonNull.length < members.length || members.some((m) => m.nullable);
  if (nonNull.length === 1) return { ...nonNull[0], nullable };
  if (nonNull.length && nonNull.every((m) => m.literal !== undefined)) {
    const types = [...new Set(nonNull.map((m) => m.type))];
    return info(types.join(' | '), { nullable, literals: [...new Set(nonNull.map((m) => m.literal!))] });
  }
  const out = info([...new Set(nonNull.map((m) => (m.isArray ? `${m.type}[]` : m.type)).filter(Boolean))].join(' | ') || 'union', { nullable });
  for (const m of nonNull) for (const r of m.ids) addId(out.ids, r);
  return out;
}
