/**
 * Gel / EdgeDB SDL parser (`dbschema/*.esdl`, `*.gel`).
 *
 * Reads `module m { … }` blocks (module → schema; `default` is the default namespace and is
 * omitted), `[abstract] type X extending A, B { … }` and `scalar type S extending enum<…>` in both
 * pointer syntaxes: the current one (`required name: str`, `multi friends: User`, `team: Team`) and
 * the legacy one (`required property name -> str`, `link owner -> User`, `multi link tags -> Tag`).
 *
 * Mapping (EdgeDB stores every object type in its own table with an implicit `id uuid` key):
 *  - properties → columns (`required` → NOT NULL, `constraint exclusive` → unique, `default :=` →
 *    default, `annotation description/title` → comment, `multi` / `array<T>` → array column);
 *  - single links → a `uuid` column named after the link (EdgeDB stores a single link inline in the
 *    source table, and EdgeQL addresses it by that name, e.g. `.team`) plus a many-to-one relation
 *    (`on target delete` → ON DELETE); exclusive single links become one-to-one;
 *  - multi links → many-to-many through EdgeDB's implicit link table, named `<Type>.<link>`;
 *  - computed pointers (`:=`, including backlinks `.<author[is Post]`) are not stored and skipped;
 *  - `index on (.a)` / `index on ((.a, .b))` → indexes, `constraint exclusive on (…)` → unique index;
 *  - `extending`: abstract bases are inherited through the resolver (also across files), concrete
 *    bases defined in the same file are flattened here (EdgeDB children carry every parent pointer).
 *
 * New-syntax pointers without a `property` / `link` keyword are classified by their target: object
 * types declared in the file, or capitalised names that are not scalars declared in the file, are
 * links; std / cal scalars, `array<…>`, `tuple<…>`, `enum<…>` and declared scalars are properties.
 * A custom scalar declared in ANOTHER file with a capitalised name is therefore read as a link.
 */

import type { Column, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { emptyResult } from '../core/model';
import { column, sourceRef, type SchemaParser } from '../core/parser';
import { LineIndex } from '../core/text';

export const gelParser: SchemaParser = {
  kind: 'gel',
  extensions: ['.esdl', '.gel'],
  // Same files as the extensions, but listed so they are searched with the priority patterns.
  filePatterns: ['**/*.esdl', '**/*.gel'],
  detect(file: SourceFile): boolean {
    return /\b(?:module\s+[\w:]+\s*\{|type\s+[A-Za-z_][\w:]*)/.test(file.text);
  },
  parse,
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Tokenizer
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Tok {
  /** `id` identifier (backtick-quoted ones unquoted), `str` string, `num` number, `p` punctuation. */
  k: 'id' | 'str' | 'num' | 'p';
  v: string;
  s: number;
  e: number;
}

const PUNCT2 = new Set(['::', ':=', '->', '.<', '.>', '?=', '!=', '++', '??', '//', '<=', '>=', '+=', '-=']);

function tokenize(t: string, docComments: Map<number, string>, lines: LineIndex): Tok[] {
  const out: Tok[] = [];
  const n = t.length;
  let i = 0;
  let lineHasCode = -1; // last line that has a token
  while (i < n) {
    const c = t[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') {
      i++;
      continue;
    }
    if (c === '#') {
      let e = i;
      while (e < n && t[e] !== '\n' && t[e] !== '\r') e++;
      const line = lines.lineAt(i);
      if (line !== lineHasCode) docComments.set(line, t.slice(i + 1, e).trim());
      i = e;
      continue;
    }
    const s = i;
    const isPrefixedString = (c === 'r' || c === 'b') && (t[i + 1] === "'" || t[i + 1] === '"');
    if (c === "'" || c === '"' || isPrefixedString) {
      const q = isPrefixedString ? t[i + 1] : c;
      const raw = c === 'r';
      let j = isPrefixedString ? i + 2 : i + 1;
      let v = '';
      while (j < n && t[j] !== q) {
        if (t[j] === '\\' && !raw && j + 1 < n) {
          const x = t[j + 1];
          v += x === 'n' ? '\n' : x === 't' ? '\t' : x;
          j += 2;
        } else v += t[j++];
      }
      i = Math.min(n, j + 1);
      out.push({ k: 'str', v, s, e: i });
    } else if (c === '$') {
      // Dollar-quoted string `$$…$$` / `$tag$…$tag$` (function bodies).
      const m = /^\$([A-Za-z_]\w*)?\$/.exec(t.slice(i, i + 64));
      if (!m) {
        out.push({ k: 'p', v: '$', s, e: ++i });
        continue;
      }
      const end = t.indexOf(m[0], i + m[0].length);
      i = end < 0 ? n : end + m[0].length;
      out.push({ k: 'str', v: t.slice(s + m[0].length, end < 0 ? n : end), s, e: i });
    } else if (c === '`') {
      const end = t.indexOf('`', i + 1);
      i = end < 0 ? n : end + 1;
      out.push({ k: 'id', v: t.slice(s + 1, end < 0 ? n : end), s, e: i });
    } else if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /\w/.test(t[j])) j++;
      i = j;
      out.push({ k: 'id', v: t.slice(s, j), s, e: j });
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\w.]/.test(t[j])) j++;
      i = j;
      out.push({ k: 'num', v: t.slice(s, j), s, e: j });
    } else {
      const two = t.slice(i, i + 2);
      const v = PUNCT2.has(two) ? two : c;
      i += v.length;
      out.push({ k: 'p', v, s, e: i });
    }
    lineHasCode = lines.lineAt(i - 1);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Declarations
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Pointer {
  name: string;
  line: number;
  required: boolean;
  multi: boolean;
  keyword?: 'property' | 'link';
  /** Type expression as written, e.g. `array<str>`, `default::User`, `User | Team`. */
  type: string;
  defaultExpr?: string;
  unique: boolean;
  comment?: string;
  onDelete?: string;
}

interface TypeDecl {
  name: string;
  module: string;
  abstract: boolean;
  bases: string[];
  pointers: Pointer[];
  indexes: { columns: string[]; unique: boolean; line: number }[];
  comment?: string;
  line: number;
}

interface EnumDecl {
  name: string;
  module: string;
  values: string[];
  line: number;
}

const QUALIFIERS = new Set(['required', 'optional', 'single', 'multi', 'overloaded']);

const STD_SCALARS = new Set([
  'str', 'bool', 'int16', 'int32', 'int64', 'float32', 'float64', 'bigint', 'decimal', 'json', 'uuid', 'bytes',
  'datetime', 'duration', 'sequence', 'anyscalar', 'anyenum', 'anyint', 'anyfloat', 'anyreal', 'anynumeric',
]);

const SCALAR_MODULES = new Set(['std', 'cal', 'math', 'fts', 'cfg', 'sys', 'schema']);

const ON_TARGET_DELETE: Readonly<Record<string, string>> = {
  restrict: 'RESTRICT',
  'deferred restrict': 'RESTRICT',
  'delete source': 'CASCADE',
  allow: 'SET NULL',
};

class Parser {
  i = 0;
  readonly types: TypeDecl[] = [];
  readonly enums: EnumDecl[] = [];
  readonly scalars = new Set<string>();

  constructor(
    private readonly toks: Tok[],
    private readonly text: string,
    private readonly lines: LineIndex,
    private readonly docs: Map<number, string>,
  ) {}

  private peek(k = 0): Tok | undefined {
    return this.toks[this.i + k];
  }

  private isP(v: string, k = 0): boolean {
    const t = this.toks[this.i + k];
    return !!t && t.k === 'p' && t.v === v;
  }

  private isId(v?: string, k = 0): boolean {
    const t = this.toks[this.i + k];
    return !!t && t.k === 'id' && (v === undefined || t.v === v);
  }

  private line(t: Tok | undefined): number {
    return t ? this.lines.lineAt(t.s) : 0;
  }

  /** `a::b::C` → `['a', 'b', 'C']`. */
  private qualified(): string[] {
    const parts: string[] = [];
    while (this.isId()) {
      parts.push(this.toks[this.i++].v);
      if (!this.isP('::')) break;
      this.i++;
    }
    return parts;
  }

  /** Skips one statement: up to `;` at depth 0 (consumed), a closing `}` of the enclosing block (kept), or a balanced `{ … }`. */
  skipStatement(): void {
    let depth = 0;
    const start = this.i;
    while (this.i < this.toks.length) {
      const t = this.toks[this.i];
      if (t.k === 'p') {
        if (t.v === '{' || t.v === '(' || t.v === '[') depth++;
        else if (t.v === '}' || t.v === ')' || t.v === ']') {
          if (depth === 0) {
            if (this.i === start) this.i++; // stray closer: never loop forever
            return;
          }
          depth--;
          if (depth === 0 && t.v === '}') {
            this.i++;
            if (this.isP(';')) this.i++;
            return;
          }
        } else if (t.v === ';' && depth === 0) {
          this.i++;
          return;
        }
      }
      this.i++;
    }
  }

  /** Declarations until the closing `}` of the current block (not consumed) or the end. */
  decls(module: string): void {
    while (this.i < this.toks.length && !this.isP('}')) {
      const before = this.i;
      if (this.isId('module') && this.isId(undefined, 1)) {
        this.i++;
        const name = this.qualified().join('::');
        if (this.isP('{')) {
          this.i++;
          this.decls(module ? `${module}::${name}` : name);
          if (this.isP('}')) this.i++;
          if (this.isP(';')) this.i++;
        } else this.skipStatement();
      } else if (this.isId('abstract') || this.isId('type') || this.isId('scalar')) {
        this.declaration(module);
      } else {
        this.skipStatement();
      }
      if (this.i === before) this.i++;
    }
  }

  private declaration(module: string): void {
    const start = this.peek();
    let abstract = false;
    let scalar = false;
    while (this.isId('abstract') || this.isId('scalar')) {
      if (this.peek()!.v === 'abstract') abstract = true;
      else scalar = true;
      this.i++;
    }
    if (!this.isId('type') || !this.isId(undefined, 1)) {
      this.skipStatement(); // abstract link / property / constraint / annotation …
      return;
    }
    this.i++;
    const parts = this.qualified();
    const name = parts[parts.length - 1];
    const mod = parts.length > 1 ? parts.slice(0, -1).join('::') : module;
    if (scalar) {
      this.scalarType(name, mod, start);
      return;
    }
    const decl: TypeDecl = { name, module: mod, abstract, bases: [], pointers: [], indexes: [], line: this.line(start) };
    const doc = this.docAbove(decl.line);
    if (doc) decl.comment = doc;
    if (this.isId('extending')) {
      this.i++;
      for (;;) {
        const b = this.qualified();
        if (b.length) decl.bases.push(b[b.length - 1]);
        if (!this.isP(',')) break;
        this.i++;
      }
    }
    if (this.isP('{')) {
      this.i++;
      this.typeBody(decl);
      if (this.isP('}')) this.i++;
    }
    if (this.isP(';')) this.i++;
    this.types.push(decl);
  }

  private scalarType(name: string, module: string, start: Tok | undefined): void {
    this.scalars.add(name);
    if (this.isId('extending') && this.isId('enum', 1) && this.isP('<', 2)) {
      this.i += 3;
      const values: string[] = [];
      while (this.i < this.toks.length && !this.isP('>') && !this.isP(';') && !this.isP('{')) {
        const t = this.toks[this.i++];
        if (t.k === 'id' || t.k === 'str') values.push(t.v);
      }
      if (values.length) this.enums.push({ name, module, values, line: this.line(start) });
    }
    this.skipStatement();
  }

  private typeBody(decl: TypeDecl): void {
    while (this.i < this.toks.length && !this.isP('}')) {
      const before = this.i;
      if (!this.pointer(decl)) this.typeStatement(decl);
      if (this.i === before) this.i++;
    }
  }

  /** Reads a pointer declaration if one starts here: `[qualifiers] [property | link] name (: | -> | :=) …`. */
  private pointer(decl: TypeDecl): boolean {
    let k = 0;
    while (this.isId(undefined, k)) k++;
    if (k === 0) return false;
    // Legacy `link friends extending base -> User`: the name precedes `extending`.
    let nameAt = this.toks.slice(this.i + 1, this.i + k).findIndex((t) => t.v === 'extending');
    if (nameAt < 0) {
      if (!(this.isP(':', k) || this.isP('->', k) || this.isP(':=', k))) return false;
      nameAt = k - 1;
    }
    const words = this.toks.slice(this.i, this.i + nameAt).map((t) => t.v);
    if (!words.every((w) => QUALIFIERS.has(w) || w === 'property' || w === 'link')) return false;
    const nameTok = this.toks[this.i + nameAt];
    const p: Pointer = {
      name: nameTok.v,
      line: this.line(this.toks[this.i]),
      required: words.includes('required'),
      multi: words.includes('multi'),
      type: '',
      unique: false,
    };
    if (words.includes('link')) p.keyword = 'link';
    else if (words.includes('property')) p.keyword = 'property';
    this.i += nameAt + 1;
    if (this.isId('extending')) {
      this.i++;
      this.qualified();
    }
    if (this.isP(':=')) {
      this.skipStatement(); // computed: not stored
      return true;
    }
    if (this.isP(':') || this.isP('->')) this.i++;
    p.type = this.typeExpr();
    if (this.isP(':=')) {
      this.skipStatement(); // `property x: str := …` is computed as well
      return true;
    }
    if (this.isP('{')) {
      this.i++;
      this.pointerBody(p);
      if (this.isP('}')) this.i++;
    }
    if (this.isP(';')) this.i++;
    if (p.type) decl.pointers.push(p);
    return true;
  }

  /** Type expression up to `{`, `;`, `}` or `:=` at depth 0. */
  private typeExpr(): string {
    let depth = 0;
    let out = '';
    while (this.i < this.toks.length) {
      const t = this.toks[this.i];
      if (t.k === 'p') {
        if (depth === 0 && (t.v === '{' || t.v === ';' || t.v === '}' || t.v === ':=')) break;
        if (t.v === '<' || t.v === '(' || t.v === '[') depth++;
        else if (t.v === '>' || t.v === ')' || t.v === ']') depth = Math.max(0, depth - 1);
      }
      out += t.v === '|' ? ' | ' : t.v === ',' ? ', ' : t.k === 'str' ? `'${t.v}'` : t.v;
      this.i++;
    }
    return out.trim();
  }

  private pointerBody(p: Pointer): void {
    while (this.i < this.toks.length && !this.isP('}')) {
      const before = this.i;
      const t = this.peek()!;
      if (t.k === 'id' && t.v === 'default' && this.isP(':=', 1)) {
        const from = this.toks[this.i + 2];
        this.skipStatement();
        const last = this.toks[this.i - 1];
        if (from && last) {
          const end = last.k === 'p' && last.v === ';' ? last.s : last.e;
          if (end > from.s) p.defaultExpr = this.text.slice(from.s, end).replace(/\s+/g, ' ').trim();
        }
      } else if (t.k === 'id' && t.v === 'constraint' && this.isId('exclusive', 1) && (this.isP(';', 2) || this.isP('}', 2))) {
        p.unique = true;
        this.skipStatement();
      } else if (t.k === 'id' && t.v === 'annotation') {
        const c = this.annotation();
        if (c && (c.name === 'description' || !p.comment)) p.comment = c.value;
      } else if (t.k === 'id' && t.v === 'on' && this.isId('target', 1) && this.isId('delete', 2)) {
        this.i += 3;
        const words: string[] = [];
        while (this.isId()) words.push(this.toks[this.i++].v);
        p.onDelete = ON_TARGET_DELETE[words.join(' ')];
        this.skipStatement();
      } else {
        this.skipStatement(); // readonly, rewrite, link properties, other constraints …
      }
      if (this.i === before) this.i++;
    }
  }

  /** `annotation [std::]name := 'value';` */
  private annotation(): { name: string; value: string } | undefined {
    let k = 1;
    while (this.isId(undefined, k) && this.isP('::', k + 1)) k += 2;
    const name = this.peek(k);
    const val = this.peek(k + 2);
    const ok = name?.k === 'id' && this.isP(':=', k + 1) && val?.k === 'str';
    this.skipStatement();
    return ok ? { name: name!.v, value: val!.v.trim() } : undefined;
  }

  private typeStatement(decl: TypeDecl): void {
    const line = this.line(this.peek());
    let k = 0;
    if (this.isId('deferred')) k++;
    if (this.isId('index', k) || (this.isId('constraint', k) && this.isId('exclusive', k + 1))) {
      const unique = !this.isId('index', k);
      // Find `on (` before the statement ends.
      let j = this.i + k;
      while (j < this.toks.length && !(this.toks[j].k === 'id' && this.toks[j].v === 'on') && !this.endsAt(j)) j++;
      if (j < this.toks.length && this.toks[j].v === 'on' && this.toks[j + 1]?.v === '(') {
        this.i = j + 1;
        const cols = this.pathList();
        if (cols.length) decl.indexes.push({ columns: cols, unique, line });
      }
      this.skipStatement();
      return;
    }
    if (this.isId('annotation')) {
      const c = this.annotation();
      if (c && (c.name === 'description' || !decl.comment)) decl.comment = c.value;
      return;
    }
    this.skipStatement();
  }

  private endsAt(j: number): boolean {
    const t = this.toks[j];
    return t.k === 'p' && (t.v === ';' || t.v === '{' || t.v === '}');
  }

  /** `(.a)` or `((.a, .b))` starting at `(` → `['a', 'b']`; `[]` for expressions. */
  private pathList(): string[] {
    const open = this.i;
    let depth = 0;
    let end = open;
    for (; end < this.toks.length; end++) {
      const t = this.toks[end];
      if (t.k !== 'p') continue;
      if (t.v === '(') depth++;
      else if (t.v === ')' && --depth === 0) break;
    }
    const inner = this.toks.slice(open, end + 1).filter((t) => !(t.k === 'p' && (t.v === '(' || t.v === ')')));
    const cols: string[] = [];
    for (let j = 0; j < inner.length; j++) {
      const t = inner[j];
      if (t.k === 'p' && t.v === '.' && inner[j + 1]?.k === 'id') {
        cols.push(inner[++j].v);
        const next = inner[j + 1];
        if (next && !(next.k === 'p' && next.v === ',')) return []; // `.a.b`, `.a ++ .b` …
        j++;
      } else return [];
    }
    this.i = Math.min(end + 1, this.toks.length);
    return cols;
  }

  docAbove(line: number): string | undefined {
    const parts: string[] = [];
    for (let l = line - 1; l >= 0 && this.docs.has(l); l--) parts.unshift(this.docs.get(l)!);
    const s = parts.join('\n').trim();
    return s || undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Emission
// ─────────────────────────────────────────────────────────────────────────────────────────────

const schemaOf = (module: string): string | undefined => (module && module !== 'default' ? module : undefined);

/** `std::str` → `str`, `default::User` → `User`, `cal::local_date` stays qualified. */
function displayType(t: string): string {
  return t.replace(/\b(?:std|default)::/g, '');
}

function parse(file: SourceFile): ParseResult {
  const result = emptyResult('definition');
  if (!file.text) return result;
  const lines = new LineIndex(file.text);
  const docs = new Map<number, string>();
  const p = new Parser(tokenize(file.text, docs, lines), file.text, lines, docs);
  p.decls('');
  if (!p.types.length && !p.enums.length) return result;

  const objectTypes = new Set(p.types.map((t) => t.name));
  const byName = new Map<string, TypeDecl>();
  for (const t of p.types) if (!byName.has(t.name)) byName.set(t.name, t);
  const enumNames = new Set(p.enums.map((e) => e.name));

  for (const en of p.enums) {
    const raw = { name: en.name, values: en.values, source: sourceRef(file, en.line) };
    const schema = schemaOf(en.module);
    result.enums.push(schema ? { ...raw, schema } : raw);
  }

  const isLink = (ptr: Pointer): boolean => {
    if (ptr.keyword) return ptr.keyword === 'link';
    if (/^(?:array|tuple|range|multirange|enum)\s*</.test(ptr.type)) return false;
    return targets(ptr.type).every((tg) => {
      if (objectTypes.has(tg.name)) return true;
      if (p.scalars.has(tg.name) || enumNames.has(tg.name)) return false;
      if (tg.module && SCALAR_MODULES.has(tg.module.split('::')[0])) return false;
      if (!tg.module && STD_SCALARS.has(tg.name)) return false;
      return /^[A-Z]/.test(tg.name);
    });
  };

  for (const t of p.types) {
    const schema = schemaOf(t.module);
    const line = t.line;
    const self = { model: t.name, ...(t.abstract ? {} : { name: t.name }), ...(schema ? { schema } : {}) };
    // Pointers of concrete bases defined in this file (EdgeDB children carry every parent pointer).
    const { pointers, bases } = flatten(t, byName);
    const columns: Column[] = [];
    if (!t.abstract) columns.push(column('id', 'uuid', { nullable: false, primaryKey: true, generated: true, source: sourceRef(file, line) }));
    for (const ptr of pointers) {
      if (columns.some((c) => c.name === ptr.name)) continue;
      const src = sourceRef(file, ptr.line);
      if (isLink(ptr)) {
        const tgs = targets(ptr.type);
        if (ptr.multi) {
          for (const tg of tgs) {
            result.relations.push({
              from: self,
              fromColumns: [],
              to: ref(tg, t.module),
              toColumns: [],
              cardinality: 'many-to-many',
              kind: 'orm',
              through: { name: `${t.name}.${ptr.name}`, ...(schema ? { schema } : {}) },
              navigation: ptr.name,
              source: src,
            });
          }
          continue;
        }
        const col = column(ptr.name, 'uuid', { nullable: !ptr.required, unique: ptr.unique, source: src });
        if (ptr.comment) col.comment = ptr.comment;
        columns.push(col);
        for (const tg of tgs) {
          const rel: RawRelation = {
            from: self,
            fromColumns: [ptr.name],
            to: ref(tg, t.module),
            toColumns: ['id'],
            cardinality: ptr.unique ? 'one-to-one' : 'many-to-one',
            kind: 'orm',
            optional: !ptr.required,
            navigation: ptr.name,
            source: src,
          };
          if (ptr.onDelete) rel.onDelete = ptr.onDelete;
          result.relations.push(rel);
        }
        continue;
      }
      columns.push(propertyColumn(result, file, t, ptr));
    }
    const entity: RawEntity = {
      name: t.name,
      kind: 'table',
      modelName: t.name,
      nameCertainty: 2,
      columns,
      engine: 'gel',
      source: sourceRef(file, line),
    };
    if (schema) entity.schema = schema;
    if (t.abstract) entity.abstract = true;
    if (bases.length) entity.extends = bases;
    if (t.indexes.length) entity.indexes = t.indexes.map((ix): IndexDef => ({ columns: ix.columns, unique: ix.unique, source: sourceRef(file, ix.line) }));
    if (t.comment) entity.comment = t.comment;
    result.entities.push(entity);
  }
  if (p.types.length) result.engines = [{ engine: 'gel', line: p.types[0].line, detail: 'Gel / EdgeDB schema' }];
  return result;
}

function propertyColumn(result: ParseResult, file: SourceFile, t: TypeDecl, ptr: Pointer): Column {
  let type = ptr.type;
  let isArray = ptr.multi;
  const arr = /^array\s*<(.*)>$/.exec(type);
  if (arr) {
    type = arr[1].trim();
    isArray = true;
  }
  const col = column(ptr.name, displayType(type), { nullable: !ptr.required, unique: ptr.unique, source: sourceRef(file, ptr.line) });
  if (isArray) col.isArray = true;
  if (ptr.defaultExpr !== undefined) {
    col.default = ptr.defaultExpr;
    if (/^(?:std::)?uuid_generate_v[14]\(\)$|^(?:std::)?sequence_next\(/.test(ptr.defaultExpr)) col.generated = true;
  }
  if (ptr.comment) col.comment = ptr.comment;
  // Module-qualified scalar (`auth::Role`): hint the enum by its schema-qualified name.
  if (/^\w+(?:::\w+)+$/.test(col.type)) col.enumRef = col.type.replace(/::/g, '.');
  const inline = /^enum\s*<(.*)>$/.exec(type);
  if (inline) {
    const values = inline[1].split(',').map((v) => v.trim().replace(/^'|'$/g, '')).filter(Boolean);
    const enumName = `${t.name}_${ptr.name}`;
    col.type = 'enum';
    col.enumRef = enumName;
    const schema = schemaOf(t.module);
    result.enums.push({ name: enumName, values, source: sourceRef(file, ptr.line), ...(schema ? { schema } : {}) });
  }
  return col;
}

/** `User | default::Team` → link targets with optional module. */
function targets(type: string): { name: string; module?: string }[] {
  return type
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const parts = s.split('::');
      const name = parts[parts.length - 1];
      return parts.length > 1 ? { name, module: parts.slice(0, -1).join('::') } : { name };
    });
}

function ref(tg: { name: string; module?: string }, current: string): { model: string; name: string; schema?: string } {
  const schema = schemaOf(tg.module ?? current);
  return schema ? { model: tg.name, name: tg.name, schema } : { model: tg.name, name: tg.name };
}

/**
 * Pointers of `t` including those of concrete bases declared in the same file (own pointers win),
 * and the bases the resolver must handle: abstract or unknown ones, found directly or through
 * flattened concrete bases.
 */
function flatten(t: TypeDecl, byName: Map<string, TypeDecl>): { pointers: Pointer[]; bases: string[] } {
  const pointers: Pointer[] = [];
  const bases: string[] = [];
  const seen = new Set<string>([t.name]);
  const visit = (decl: TypeDecl) => {
    for (const b of decl.bases) {
      if (seen.has(b)) continue;
      seen.add(b);
      const bd = byName.get(b);
      if (bd && !bd.abstract) visit(bd);
      else if (!bases.includes(b)) bases.push(b);
    }
    if (decl !== t) {
      for (const ptr of decl.pointers) {
        const i = pointers.findIndex((x) => x.name === ptr.name);
        if (i >= 0) pointers[i] = ptr;
        else pointers.push(ptr);
      }
    }
  };
  visit(t);
  for (const ptr of t.pointers) {
    const i = pointers.findIndex((x) => x.name === ptr.name);
    if (i >= 0) pointers[i] = ptr;
    else pointers.push(ptr);
  }
  return { pointers, bases };
}
