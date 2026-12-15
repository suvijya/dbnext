/**
 * Atlas HCL schema parser (`*.hcl`, including the editor hints `*.pg.hcl`, `*.my.hcl`, `*.lt.hcl`…).
 *
 * Reads `schema`, `table` (also the qualified form `table "schema" "name"`), `view`,
 * `materialized` and `enum` blocks:
 *  - `column "x" { type = varchar(255)  null = true  default = sql("now()")  comment = "…" }`
 *    (columns are NOT NULL unless `null = true`, as in Atlas; `auto_increment`, `identity {}`,
 *    `as` and the serial types mark generated columns; `type = enum.status` links the enum block,
 *    MySQL's inline `enum("a", "b")` becomes an enum named `<table>_<column>`, `sql("…")` types are
 *    unwrapped);
 *  - `primary_key { columns = [column.id] }`, `index "i" { columns = […]  unique = true }` (and
 *    `on { column = column.x }` parts), `foreign_key "fk" { columns  ref_columns = [table.t.column.id]
 *    on_delete = CASCADE }` (`table.<schema>.<t>.column.c` for qualified tables).
 *
 * `detect` only claims Atlas schema files: a `table` / `view` block with Atlas attributes, or a
 * `schema` block next to an `enum` block. Terraform, Terragrunt, Nomad, Packer and `atlas.hcl`
 * project files are rejected. The file-name hint (`.pg.hcl` → PostgreSQL…) gives the engine.
 *
 * In MySQL / MariaDB a `schema` is the database itself: when a file only uses one (and is a MySQL
 * file by its name hint, or by a `charset` / `collate` attribute on its schema block), its tables
 * are left unqualified, as Atlas' own migrations and the ORMs write them. An unqualified reference
 * (`table.users`) means the `users` table of the referencing table's schema when there is one.
 */

import type { Column, EngineId, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { emptyResult } from '../core/model';
import { baseName, column, sourceRef, type SchemaParser } from '../core/parser';
import { LineIndex } from '../core/text';
import { normalizeAction } from './shared/schemas';

/** Atlas' file-name suffixes for editor support (https://atlasgo.io/atlas-schema/hcl). */
const SUFFIX_ENGINES: Readonly<Record<string, EngineId>> = {
  pg: 'postgresql',
  my: 'mysql',
  ma: 'mariadb',
  lt: 'sqlite',
  ms: 'sqlserver',
  ch: 'clickhouse',
  oc: 'oracle',
  sf: 'snowflake',
};

const SERIAL_TYPES = /^(?:small|big)?serial\d?$/i;

export const atlasParser: SchemaParser = {
  kind: 'atlas',
  extensions: ['.hcl'],
  detect(file: SourceFile): boolean {
    const t = file.text;
    if (baseName(file.path).toLowerCase() === 'atlas.hcl') return false; // project configuration
    if (/^[ \t]*(?:resource|provider|module|data|output|job|source|build|dependency|remote_state)[ \t]+"/m.test(t)) return false;
    if (/^[ \t]*(?:terraform|inputs|build)[ \t]*[{=]/m.test(t)) return false;
    if (/^[ \t]*(?:table|view|materialized)(?:[ \t]+"[^"\n]*"){1,2}[ \t]*\{/m.test(t)) {
      return /\bschema[ \t]*=[ \t]*schema\.|^[ \t]*column[ \t]+"[^"\n]*"[ \t]*\{/m.test(t);
    }
    return /^[ \t]*schema[ \t]+"[^"\n]*"[ \t]*\{/m.test(t) && /^[ \t]*enum[ \t]+"[^"\n]*"[ \t]*\{/m.test(t);
  },
  parse,
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// HCL tokenizer and block parser (just enough of HCL's native syntax for Atlas schema files)
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Tok {
  /** `id` identifier, `str` string or heredoc (value unescaped), `num`, `p` punctuation. */
  k: 'id' | 'str' | 'num' | 'p';
  v: string;
  s: number;
  e: number;
  /** Lines of the first and last character. */
  line: number;
  endLine: number;
}

interface Attr {
  name: string;
  toks: Tok[];
  line: number;
}

interface Block {
  type: string;
  labels: string[];
  attrs: Map<string, Attr>;
  blocks: Block[];
  line: number;
}

const PUNCT2 = new Set(['==', '!=', '<=', '>=', '&&', '||', '=>', '...']);

function tokenize(t: string, lines: LineIndex): Tok[] {
  const out: Tok[] = [];
  const n = t.length;
  let i = 0;
  const push = (k: Tok['k'], v: string, s: number, e: number) =>
    out.push({ k, v, s, e, line: lines.lineAt(s), endLine: lines.lineAt(Math.max(s, e - 1)) });
  while (i < n) {
    const c = t[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
      i++;
    } else if (c === '#' || (c === '/' && t[i + 1] === '/')) {
      while (i < n && t[i] !== '\n' && t[i] !== '\r') i++;
    } else if (c === '/' && t[i + 1] === '*') {
      const e = t.indexOf('*/', i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"') {
      const s = i;
      let v = '';
      let j = i + 1;
      while (j < n && t[j] !== '"' && t[j] !== '\n') {
        if (t[j] === '\\' && j + 1 < n) {
          const x = t[j + 1];
          v += x === 'n' ? '\n' : x === 't' ? '\t' : x;
          j += 2;
        } else if ((t[j] === '$' || t[j] === '%') && t[j + 1] === '{') {
          const e = templateEnd(t, j + 2);
          v += t.slice(j, e);
          j = e;
        } else v += t[j++];
      }
      i = j < n && t[j] === '"' ? j + 1 : j;
      push('str', v, s, i);
    } else if (c === '<' && t[i + 1] === '<' && /^<<-?[A-Za-z_]\w*[ \t]*\r?\n/.test(t.slice(i, i + 80))) {
      const m = /^<<(-?)([A-Za-z_]\w*)[ \t]*\r?\n/.exec(t.slice(i, i + 80))!;
      const s = i;
      const bodyStart = i + m[0].length;
      let ls = bodyStart;
      let end = n;
      let bodyEnd = n;
      while (ls < n) {
        let le = t.indexOf('\n', ls);
        if (le < 0) le = n;
        if (t.slice(ls, le).trim() === m[2]) {
          bodyEnd = ls;
          end = le;
          break;
        }
        ls = le + 1;
      }
      i = end;
      push('str', t.slice(bodyStart, bodyEnd), s, end);
    } else if (/[A-Za-z_]/.test(c)) {
      const s = i;
      while (i < n && /[\w-]/.test(t[i])) i++;
      push('id', t.slice(s, i), s, i);
    } else if (/\d/.test(c)) {
      const s = i;
      while (i < n && /[\w.]/.test(t[i])) i++;
      push('num', t.slice(s, i), s, i);
    } else {
      const three = t.slice(i, i + 3);
      const v = three === '...' ? three : PUNCT2.has(t.slice(i, i + 2)) ? t.slice(i, i + 2) : c;
      push('p', v, i, i + v.length);
      i += v.length;
    }
  }
  return out;
}

/** End of a `${…}` / `%{…}` template sequence starting after the brace (nested strings allowed). */
function templateEnd(t: string, from: number): number {
  let depth = 1;
  let j = from;
  while (j < t.length && t[j] !== '\n') {
    const c = t[j];
    if (c === '"') {
      j++;
      while (j < t.length && t[j] !== '"' && t[j] !== '\n') j += t[j] === '\\' ? 2 : 1;
      j++;
    } else {
      if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return j + 1;
      j++;
    }
  }
  return j;
}

class BlockParser {
  i = 0;

  constructor(private readonly toks: Tok[]) {}

  private is(v: string, k = 0): boolean {
    const t = this.toks[this.i + k];
    return !!t && t.k === 'p' && t.v === v;
  }

  /** Attributes and blocks until a closing `}` (consumed; skipped at the top level) or the end. */
  body(type: string, labels: string[], line: number, root = false): Block {
    const b: Block = { type, labels, attrs: new Map(), blocks: [], line };
    while (this.i < this.toks.length) {
      const t = this.toks[this.i];
      if (t.k === 'p' && t.v === '}') {
        this.i++;
        if (root) continue;
        return b;
      }
      if (t.k !== 'id') {
        this.i++;
        continue;
      }
      if (this.is('=', 1)) {
        this.i += 2;
        const toks = this.expression(t.endLine);
        if (!b.attrs.has(t.v)) b.attrs.set(t.v, { name: t.v, toks, line: t.line });
        continue;
      }
      // Block: type, labels (strings or identifiers), `{`.
      let k = 1;
      const lbls: string[] = [];
      while (this.toks[this.i + k] && (this.toks[this.i + k].k === 'str' || this.toks[this.i + k].k === 'id') && this.toks[this.i + k].line === t.line) {
        lbls.push(this.toks[this.i + k].v);
        k++;
      }
      if (this.is('{', k)) {
        this.i += k + 1;
        b.blocks.push(this.body(t.v, lbls, t.line));
      } else {
        this.i++;
      }
    }
    return b;
  }

  /** Expression tokens: until a line break at bracket depth 0, or the `}` closing the block. */
  private expression(prevLine: number): Tok[] {
    const out: Tok[] = [];
    let depth = 0;
    let last = prevLine;
    while (this.i < this.toks.length) {
      const t = this.toks[this.i];
      if (depth === 0 && (t.line !== last || (t.k === 'p' && (t.v === '}' || t.v === ',')))) break;
      // `on { column = column.x  desc = true }`: a new attribute starts on the same line.
      if (depth === 0 && out.length && t.k === 'id' && this.is('=', 1)) break;
      if (t.k === 'p') {
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v === ')' || t.v === ']' || t.v === '}') {
          if (depth === 0) break;
          depth--;
        }
      }
      out.push(t);
      last = t.endLine;
      this.i++;
    }
    return out;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Expression helpers
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `a.b.c` traversal as segments, or `undefined`. */
function path(toks: Tok[]): string[] | undefined {
  if (!toks.length || toks[0].k !== 'id') return undefined;
  const out = [toks[0].v];
  let j = 1;
  while (j < toks.length) {
    if (toks[j].k === 'p' && toks[j].v === '.' && (toks[j + 1]?.k === 'id' || toks[j + 1]?.k === 'num')) {
      out.push(toks[j + 1].v);
      j += 2;
    } else if (toks[j].k === 'p' && toks[j].v === '[' && toks[j + 1]?.k === 'str' && toks[j + 2]?.v === ']') {
      out.push(toks[j + 1].v); // `table["my table"]`
      j += 3;
    } else return undefined;
  }
  return out;
}

/** Items of a `[a, b]` list. */
function listItems(toks: Tok[]): Tok[][] {
  if (!toks.length || toks[0].v !== '[' || toks[0].k !== 'p') return [];
  const items: Tok[][] = [];
  let cur: Tok[] = [];
  let depth = 0;
  for (let j = 1; j < toks.length; j++) {
    const t = toks[j];
    if (t.k === 'p' && (t.v === '(' || t.v === '[' || t.v === '{')) depth++;
    if (t.k === 'p' && (t.v === ')' || t.v === ']' || t.v === '}')) {
      if (depth === 0) break;
      depth--;
    }
    if (depth === 0 && t.k === 'p' && t.v === ',') {
      if (cur.length) items.push(cur);
      cur = [];
    } else cur.push(t);
  }
  if (cur.length) items.push(cur);
  return items;
}

/** `name(args…)` call: name and argument token lists. */
function call(toks: Tok[]): { name: string; args: Tok[][] } | undefined {
  if (toks.length < 3 || toks[0].k !== 'id' || toks[1].v !== '(' || toks[toks.length - 1].v !== ')') return undefined;
  const inner = [{ ...toks[1], v: '[' }, ...toks.slice(2, -1), { ...toks[toks.length - 1], v: ']' }];
  return { name: toks[0].v, args: listItems(inner) };
}

const str = (toks: Tok[] | undefined): string | undefined => (toks?.length === 1 && toks[0].k === 'str' ? toks[0].v : undefined);
const bool = (toks: Tok[] | undefined): boolean | undefined =>
  toks?.length === 1 && toks[0].k === 'id' && (toks[0].v === 'true' || toks[0].v === 'false') ? toks[0].v === 'true' : undefined;

/** Source text of an expression with whitespace collapsed. */
function text(src: string, toks: Tok[]): string {
  return toks.length ? src.slice(toks[0].s, toks[toks.length - 1].e).replace(/\s+/g, ' ').trim() : '';
}

/** Column names of `[column.a, column.b]`. */
function columnList(toks: Tok[] | undefined): string[] {
  return listItems(toks ?? [])
    .map((item) => path(item))
    .filter((p): p is string[] => !!p && p[0] === 'column' && p.length === 2)
    .map((p) => p[1]);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Atlas mapping
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Ctx {
  file: SourceFile;
  result: ParseResult;
  engine: EngineId | undefined;
  /** MySQL / MariaDB: the one schema (database) of the file, which tables are not qualified with. */
  implicitSchema?: string;
  /** Schemas of the file's tables, by lower-cased table name (`undefined` = unqualified). */
  tables: Map<string, (string | undefined)[]>;
}

const isTableBlock = (b: Block) => (b.type === 'table' || b.type === 'view' || b.type === 'materialized') && b.labels.length > 0;
const lower = (s: string | undefined) => (s ?? '').toLowerCase();

function parse(file: SourceFile): ParseResult {
  const result = emptyResult('definition');
  if (!file.text) return result;
  const lines = new LineIndex(file.text);
  const root = new BlockParser(tokenize(file.text, lines)).body('', [], 0, true);

  const suffix = /\.([a-z]{2})\.hcl$/i.exec(file.path)?.[1].toLowerCase();
  const engine = suffix ? SUFFIX_ENGINES[suffix] : undefined;
  const ctx: Ctx = { file, result, engine, tables: new Map() };

  // MySQL / MariaDB: `schema "app"` is the database the migrations run in, not a qualifier.
  const schemaBlocks = root.blocks.filter((b) => b.type === 'schema' && b.labels.length);
  const mysqlTell = schemaBlocks.some((b) => b.attrs.has('charset') || b.attrs.has('collate'));
  if (engine === 'mysql' || engine === 'mariadb' || (!engine && mysqlTell)) {
    const used = new Map<string, string>();
    for (const b of schemaBlocks) used.set(lower(b.labels[0]), b.labels[0]);
    for (const b of root.blocks) {
      const s = isTableBlock(b) || b.type === 'enum' ? schemaOf(b) : undefined;
      if (s) used.set(lower(s), s);
    }
    if (used.size === 1) ctx.implicitSchema = [...used.values()][0];
  }
  for (const b of root.blocks) {
    if (!isTableBlock(b)) continue;
    const key = lower(b.labels[b.labels.length - 1]);
    const list = ctx.tables.get(key) ?? [];
    list.push(qualify(ctx, schemaOf(b)));
    ctx.tables.set(key, list);
  }

  for (const b of root.blocks) {
    if (isTableBlock(b)) {
      readTable(ctx, b);
    } else if (b.type === 'enum' && b.labels.length) {
      const values = listItems(b.attrs.get('values')?.toks ?? []).map(str).filter((v): v is string => v !== undefined);
      if (!values.length) continue;
      const schema = qualify(ctx, schemaOf(b));
      result.enums.push({ name: b.labels[b.labels.length - 1], values, source: sourceRef(file, b.line), ...(schema ? { schema } : {}) });
    }
  }
  if (engine && result.entities.length) {
    result.engines = [{ engine, line: result.entities[0].source.line, detail: `Atlas schema file "${baseName(file.path)}"` }];
  }
  return result;
}

/** `schema = schema.x`, else the qualifier label of `table "x" "name"`. */
function schemaOf(b: Block): string | undefined {
  const p = path(b.attrs.get('schema')?.toks ?? []);
  if (p && p[0] === 'schema' && p.length === 2) return p[1];
  return b.labels.length > 1 ? b.labels[0] : undefined;
}

/** The schema as entities carry it: `undefined` for the implicit MySQL database. */
function qualify(ctx: Ctx, schema: string | undefined): string | undefined {
  return schema && ctx.implicitSchema && lower(schema) === lower(ctx.implicitSchema) ? undefined : schema;
}

function readTable(ctx: Ctx, b: Block): void {
  const { file, result, engine } = ctx;
  const name = b.labels[b.labels.length - 1];
  const schema = qualify(ctx, schemaOf(b));
  const columns: Column[] = [];
  const indexes: IndexDef[] = [];
  const entity: RawEntity = {
    name,
    kind: b.type === 'table' ? 'table' : 'view',
    columns,
    source: sourceRef(file, b.line),
  };
  if (schema) entity.schema = schema;
  if (engine) entity.engine = engine;
  const comment = str(b.attrs.get('comment')?.toks);
  if (comment) entity.comment = comment;

  for (const c of b.blocks) {
    if (c.type === 'column' && c.labels.length) columns.push(readColumn(file, result, name, schema, c));
  }

  const pk = b.blocks.find((c) => c.type === 'primary_key');
  for (const colName of columnList(pk?.attrs.get('columns')?.toks)) {
    const col = columns.find((c) => c.name === colName);
    if (col) {
      col.primaryKey = true;
      col.nullable = false;
    }
  }

  for (const c of b.blocks) {
    if (c.type === 'index') {
      let cols = columnList(c.attrs.get('columns')?.toks);
      if (!cols.length) {
        cols = c.blocks
          .filter((on) => on.type === 'on')
          .map((on) => path(on.attrs.get('column')?.toks ?? []))
          .filter((p): p is string[] => !!p && p[0] === 'column' && p.length === 2)
          .map((p) => p[1]);
      }
      if (!cols.length) continue;
      const ix: IndexDef = { columns: cols, unique: bool(c.attrs.get('unique')?.toks) === true, source: sourceRef(file, c.line) };
      if (c.labels[0]) ix.name = c.labels[0];
      indexes.push(ix);
    } else if (c.type === 'foreign_key') {
      const rel = readForeignKey(ctx, name, schema, c);
      if (rel) result.relations.push(rel);
    }
  }
  if (indexes.length) entity.indexes = indexes;
  result.entities.push(entity);
}

function readColumn(file: SourceFile, result: ParseResult, table: string, schema: string | undefined, c: Block): Column {
  const name = c.labels[c.labels.length - 1];
  const typeToks = c.attrs.get('type')?.toks ?? [];
  let type = text(file.text, typeToks);
  let isArray = false;
  let enumRef: string | undefined;
  const p = path(typeToks);
  const fn = call(typeToks);
  if (p && p[0] === 'enum' && p.length >= 2) {
    type = p[p.length - 1];
    enumRef = p.length === 3 ? `${p[1]}.${p[2]}` : p[1];
  } else if (fn?.name === 'sql') {
    type = str(fn.args[0]) ?? type;
  } else if (fn?.name === 'enum') {
    const values = fn.args.map(str).filter((v): v is string => v !== undefined);
    if (values.length) {
      enumRef = `${table}_${name}`;
      result.enums.push({ name: enumRef, values, source: sourceRef(file, c.line), ...(schema ? { schema } : {}) });
      type = 'enum';
    }
  }
  if (/\[\]$/.test(type)) {
    type = type.slice(0, -2).trim();
    isArray = true;
  }
  const col = column(name, type, { nullable: bool(c.attrs.get('null')?.toks) === true, source: sourceRef(file, c.line) });
  if (isArray) col.isArray = true;
  if (enumRef) col.enumRef = enumRef;
  const def = c.attrs.get('default')?.toks;
  if (def?.length) {
    const d = call(def);
    col.default = d?.name === 'sql' ? (str(d.args[0]) ?? text(file.text, def)) : (str(def) ?? text(file.text, def));
  }
  const comment = str(c.attrs.get('comment')?.toks);
  if (comment) col.comment = comment;
  const generated =
    bool(c.attrs.get('auto_increment')?.toks) === true ||
    c.blocks.some((x) => x.type === 'identity' || x.type === 'as') ||
    c.attrs.has('as') ||
    SERIAL_TYPES.test(type);
  if (generated) col.generated = true;
  return col;
}

function readForeignKey(ctx: Ctx, table: string, schema: string | undefined, fk: Block): RawRelation | undefined {
  const { file } = ctx;
  const fromColumns = columnList(fk.attrs.get('columns')?.toks);
  const refs = listItems(fk.attrs.get('ref_columns')?.toks ?? [])
    .map((item) => path(item))
    .filter((p): p is string[] => !!p);
  if (!fromColumns.length || !refs.length) return undefined;
  // `table.t.column.c`, `table.schema.t.column.c`, or `column.c` (same table).
  const first = refs[0];
  let to: { name: string; schema?: string };
  if (first[0] === 'column') to = schema ? { name: table, schema } : { name: table };
  else {
    const ci = first.length - 2;
    if (first[0] !== 'table' || ci < 2 || first[ci] !== 'column') return undefined;
    const target = first.slice(1, ci);
    const name = target[target.length - 1];
    const toSchema = target.length > 1 ? qualify(ctx, target[0]) : unqualifiedTarget(ctx, name, schema);
    to = toSchema ? { name, schema: toSchema } : { name };
  }
  const toColumns = refs.map((r) => (r[r.length - 2] === 'column' ? r[r.length - 1] : '')).filter(Boolean);
  const rel: RawRelation = {
    from: schema ? { name: table, schema } : { name: table },
    fromColumns,
    to,
    toColumns,
    cardinality: 'many-to-one',
    kind: 'foreign-key',
    source: sourceRef(file, fk.line),
  };
  if (fk.labels[0]) rel.name = fk.labels[0];
  const action = (key: string) => {
    const toks = fk.attrs.get(key)?.toks;
    return toks?.length === 1 && toks[0].k === 'id' ? normalizeAction(toks[0].v.replace(/_/g, ' ')) : undefined;
  };
  const onDelete = action('on_delete');
  const onUpdate = action('on_update');
  if (onDelete) rel.onDelete = onDelete;
  if (onUpdate) rel.onUpdate = onUpdate;
  return rel;
}

/**
 * Schema of the table an unqualified `table.<name>` reference points to: the one of this file in
 * the referencing table's schema, else the only one of that name in the file; a table defined in
 * another file is taken to share the referencing table's schema.
 */
function unqualifiedTarget(ctx: Ctx, name: string, from: string | undefined): string | undefined {
  const schemas = ctx.tables.get(lower(name));
  if (!schemas?.length || schemas.some((s) => lower(s) === lower(from))) return from;
  return schemas.length === 1 ? schemas[0] : from;
}
