/**
 * SwiftData parser (`@Model` classes in `.swift` files that `import SwiftData`).
 *
 * Reads stored properties (`var` / `let`, with or without a type annotation), `@Attribute(.unique)`,
 * `@Attribute(.ephemeral)` / `@Transient` (not stored), `@Relationship(deleteRule:, inverse:)`,
 * the `#Unique<T>([\.a], [\.b, \.c])` and `#Index<T>(…)` macros, `@Model` subclasses (one table
 * per hierarchy, like Core Data underneath) and Codable enums of the same file (`RawEnum`s).
 *
 * Mapping: the table and model are the class name; an optional type (`String?`) is nullable, any
 * other is NOT NULL; arrays of value types are array columns. A to-one relationship is a column named
 * after the property (its type is the related model) holding the key, a to-many one is not a column.
 * A relationship and its inverse describe ONE relation: `inverse: \Post.author` on `posts: [Post]`
 * becomes `Post.author → User`, arrays on both sides are many-to-many, to-one on both sides is
 * one-to-one (the key is kept on one side). `deleteRule` of the parent side becomes ON DELETE.
 *
 * A file cannot tell whether `var team: Team?` refers to a `@Model` or to a Codable struct / enum
 * declared in another file, so such relations are `speculative`: the resolver keeps them only when
 * `Team` is a SwiftData model (the column stays either way). Types of the same file, Swift / Foundation
 * value types and `@Relationship` properties are certain.
 *
 * Pure, synchronous TypeScript — no Node APIs. Never throws.
 */

import type { Column, IndexDef, ParseResult, RawEntity, RawEnum, RawRelation, SourceFile } from '../core/model';
import { singularize } from '../core/naming';
import { column, sourceRef, type SchemaParser } from '../core/parser';
import { boolValue, cleanComment, Code, numberValue, stringValue } from '../core/text';

/** Swift / Foundation types SwiftData stores as plain attributes. */
const VALUE_TYPES = new Set([
  'String', 'Substring', 'Character', 'Bool', 'Int', 'Int8', 'Int16', 'Int32', 'Int64', 'UInt', 'UInt8', 'UInt16',
  'UInt32', 'UInt64', 'Double', 'Float', 'Float16', 'Float32', 'Float64', 'CGFloat', 'Decimal', 'Date', 'Data', 'UUID',
  'URL', 'TimeInterval', 'NSNumber', 'PersistentIdentifier', 'AttributedString', 'Duration', 'CGPoint', 'CGSize', 'CGRect',
]);
const DELETE_RULES: Readonly<Record<string, string>> = { cascade: 'CASCADE', nullify: 'SET NULL', deny: 'RESTRICT', noAction: 'NO ACTION' };
const MODIFIERS = new Set([
  'public', 'private', 'fileprivate', 'internal', 'open', 'final', 'override', 'required', 'convenience', 'nonisolated',
  'weak', 'unowned', 'dynamic', 'mutating', 'nonmutating', 'indirect', 'package', 'isolated', 'consuming', 'borrowing',
]);
const TYPE_KEYWORDS = new Set(['enum', 'struct', 'class', 'actor', 'protocol', 'extension']);

const WORD = /^[A-Za-z_]\w*/;

function isWs(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

interface Attr {
  name: string;
  /** Offset of `(`, or -1. */
  open: number;
}

/** Shape of a property type: `Post`, `Post?`, `[Post]`, `[String]?`, `Optional<Team>`. */
interface TypeInfo {
  /** Element / wrapped type name (`Post`), `''` when unknown. */
  base: string;
  optional: boolean;
  array: boolean;
  /** Dictionaries, tuples and closures: stored, never a relationship. */
  opaque: boolean;
  /** The type as written, without spaces and optionality (`[String:Int]`). */
  text: string;
}

interface Prop {
  name: string;
  type: TypeInfo;
  attrs: Attr[];
  initializer?: string;
  at: number;
  /** Document order. */
  order: number;
  model: Model;
}

interface Model {
  name: string;
  at: number;
  supers: string[];
  props: Prop[];
  uniques: string[][];
  indexes: string[][];
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Discovery
// ─────────────────────────────────────────────────────────────────────────────────────────────

function parse(file: SourceFile): ParseResult {
  const result: ParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const code = new Code(file.text, 'swift');
  const m = code.masked;
  const models: Model[] = [];
  const valueTypes = new Set<string>();
  let order = 0;

  for (const mt of m.matchAll(/\b(enum|struct|class|actor|protocol)\s+([A-Za-z_]\w*)/g)) {
    if (mt[1] !== 'class' || !isModelClass(code, mt.index)) valueTypes.add(mt[2]);
  }
  for (const en of findEnums(code)) {
    result.enums.push({ name: en.name, values: en.values, source: sourceRef(file, code.lineAt(en.at)) } satisfies RawEnum);
  }

  const re = /@Model\b/g;
  let mt: RegExpExecArray | null;
  while ((mt = re.exec(m))) {
    const decl = modelDecl(code, mt.index + mt[0].length);
    if (!decl) continue;
    const model: Model = { name: decl.name, at: mt.index, supers: decl.supers, props: [], uniques: [], indexes: [] };
    if (decl.open >= 0) {
      const close = code.closing(decl.open);
      readBody(code, model, decl.open + 1, close < 0 ? m.length : close, () => order++);
      re.lastIndex = Math.max(re.lastIndex, decl.open + 1); // nested @Model classes are found too
    }
    models.push(model);
  }
  if (!models.length) return result;

  const byName = new Map(models.map((x) => [x.name, x]));
  const ctx: Ctx = { file, code, byName, valueTypes, result, columns: new Map() };
  for (const model of models) ctx.columns.set(model, []);
  for (const model of models) for (const p of model.props) classify(ctx, p);

  for (const model of models) {
    const columns = ctx.columns.get(model)!;
    const indexes: IndexDef[] = [];
    const line = code.lineAt(model.at);
    for (const cols of model.uniques) {
      indexes.push({ columns: cols, unique: true, source: sourceRef(file, line) });
      const c = cols.length === 1 ? columns.find((x) => x.name === cols[0]) : undefined;
      if (c) c.unique = true;
    }
    for (const cols of model.indexes) indexes.push({ columns: cols, unique: false, source: sourceRef(file, line) });
    const entity: RawEntity = {
      name: model.name,
      kind: 'table',
      modelName: model.name,
      nameCertainty: 2, // the class name, by design
      columns,
      engine: 'sqlite',
      source: sourceRef(file, line),
    };
    if (indexes.length) entity.indexes = indexes;
    const doc = cleanComment(code.leadingComments(model.at).join('\n'));
    if (doc) entity.comment = doc;
    const parent = model.supers[0];
    if (parent && !VALUE_TYPES.has(parent)) {
      // `@Model class Dog: Animal`: one table per hierarchy when `Animal` is a model (else ignored).
      entity.extends = [parent];
      entity.sharedTable = true;
    }
    result.entities.push(entity);
  }
  result.engines = [{ engine: 'sqlite', line: code.lineAt(models[0].at), detail: `SwiftData @Model ${models[0].name}` }];
  return result;
}

/** After `@Model`: other attributes and modifiers, then `class Name: Super, Proto {`. */
function modelDecl(code: Code, from: number): { name: string; supers: string[]; open: number } | undefined {
  const m = code.masked;
  let i = skipAttributesAndModifiers(code, from);
  const kw = WORD.exec(m.slice(i, i + 16));
  if (!kw || kw[0] !== 'class') return undefined;
  i += kw[0].length;
  while (isWs(m[i])) i++;
  const nm = WORD.exec(m.slice(i, i + 128));
  if (!nm) return undefined;
  i += nm[0].length;
  let open = -1;
  let colon = -1;
  for (let j = i; j < m.length; j++) {
    const c = m[j];
    if (c === '{') {
      open = j;
      break;
    }
    if (c === '}' || c === ';') break;
    if (c === ':' && colon < 0) colon = j;
    if (c === '<' || c === '(' || c === '[') {
      const cl = code.closing(j);
      if (cl > j) j = cl;
    }
  }
  const supers =
    colon < 0
      ? []
      : code
          .split(colon + 1, open >= 0 ? open : colon + 1, ',', { angle: true })
          .map((s) => /^[A-Za-z_][\w.]*/.exec(s.text)?.[0].split('.').pop() ?? '')
          .filter(Boolean);
  return { name: nm[0], supers, open };
}

function isModelClass(code: Code, classAt: number): boolean {
  // Walk back over modifiers / attributes to see whether `@Model` precedes this `class`.
  const before = code.masked.slice(Math.max(0, classAt - 400), classAt);
  return /@Model\b(?:\s|@\w+(?:\([^)]*\))?|\b(?:public|private|fileprivate|internal|open|final|package)\b)*$/.test(before);
}

function skipAttributesAndModifiers(code: Code, from: number): number {
  const m = code.masked;
  let i = from;
  for (;;) {
    while (i < m.length && isWs(m[i])) i++;
    if (m[i] === '@') {
      const nm = /^@[A-Za-z_][\w.]*/.exec(m.slice(i, i + 128));
      if (!nm) return i;
      i += nm[0].length;
      let j = i;
      while (isWs(m[j])) j++;
      if (m[j] === '(') {
        const cl = code.closing(j);
        i = cl < 0 ? m.length : cl + 1;
      }
      continue;
    }
    const w = WORD.exec(m.slice(i, i + 24));
    if (w && MODIFIERS.has(w[0])) {
      i += w[0].length;
      continue;
    }
    return i;
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Class body
// ─────────────────────────────────────────────────────────────────────────────────────────────

function readBody(code: Code, model: Model, start: number, end: number, nextOrder: () => number): void {
  const m = code.masked;
  let pos = start;
  let attrs: Attr[] = [];
  let attrStart = -1;
  let isStatic = false;
  const reset = () => {
    attrs = [];
    attrStart = -1;
    isStatic = false;
  };
  while (pos < end) {
    while (pos < end && isWs(m[pos])) pos++;
    if (pos >= end) break;
    const c = m[pos];
    if (c === '@') {
      const nm = /^@([A-Za-z_][\w.]*)/.exec(m.slice(pos, pos + 128));
      if (!nm) {
        pos++;
        continue;
      }
      if (attrStart < 0) attrStart = pos;
      let j = pos + nm[0].length;
      while (j < end && (m[j] === ' ' || m[j] === '\t')) j++;
      const open = m[j] === '(' ? j : -1;
      attrs.push({ name: nm[1].split('.').pop()!, open });
      pos = open >= 0 ? closeOf(code, open, end) : pos + nm[0].length;
      continue;
    }
    if (c === '#') {
      pos = readMacro(code, model, pos, end);
      reset();
      continue;
    }
    if (c === '{' || c === '(' || c === '[') {
      pos = closeOf(code, pos, end);
      reset();
      continue;
    }
    const w = WORD.exec(m.slice(pos, pos + 32));
    if (!w) {
      pos++;
      continue;
    }
    const word = w[0];
    if (MODIFIERS.has(word)) {
      pos += word.length;
      if (m[pos] === '(') pos = closeOf(code, pos, end); // `private(set)`
      continue;
    }
    if (word === 'static' || (word === 'class' && /^class\s+(?:var|let|func)\b/.test(m.slice(pos, pos + 16)))) {
      isStatic = true;
      pos += word.length;
      continue;
    }
    if (word === 'lazy') {
      isStatic = true; // SwiftData does not persist lazy properties
      pos += word.length;
      continue;
    }
    if (word === 'var' || word === 'let') {
      const prop = readProperty(code, pos + word.length, end);
      if (prop && !isStatic && !prop.computed) {
        model.props.push({ ...prop.prop, attrs, at: attrStart >= 0 ? attrStart : pos, order: nextOrder(), model });
      }
      pos = prop ? prop.end : pos + word.length;
      reset();
      continue;
    }
    if (word === 'func' || word === 'init' || word === 'deinit' || word === 'subscript' || TYPE_KEYWORDS.has(word)) {
      pos = skipDeclaration(code, pos + word.length, end);
      reset();
      continue;
    }
    pos += word.length;
    reset();
  }
}

/** Offset after the bracket pair opening at `open` (or `limit` when unbalanced). */
function closeOf(code: Code, open: number, limit: number): number {
  const cl = code.closing(open);
  return cl < 0 || cl >= limit ? limit : cl + 1;
}

/** Skips a function / initializer / nested type: up to the end of its `{…}` body (or of the line). */
function skipDeclaration(code: Code, from: number, limit: number): number {
  const m = code.masked;
  for (let i = from; i < limit; i++) {
    const c = m[i];
    if (c === '(' || c === '[' || c === '<') {
      const cl = code.closing(i);
      if (cl > i && cl < limit) i = cl;
      continue;
    }
    if (c === '{') return closeOf(code, i, limit);
    if (c === '}' || c === ';') return i;
  }
  return limit;
}

/**
 * `name: Type = initializer` after `var` / `let`. `computed` is set for properties with a getter
 * block (no storage); `willSet` / `didSet` observers keep a property stored.
 */
function readProperty(
  code: Code,
  from: number,
  limit: number,
): { prop: { name: string; type: TypeInfo; initializer?: string }; computed: boolean; end: number } | undefined {
  const m = code.masked;
  let i = from;
  while (i < limit && isWs(m[i])) i++;
  const nm = /^`?([A-Za-z_]\w*)`?/.exec(m.slice(i, i + 128));
  if (!nm) return undefined;
  const name = nm[1];
  i += nm[0].length;
  while (i < limit && (m[i] === ' ' || m[i] === '\t')) i++;
  let typeText = '';
  if (m[i] === ':') {
    const tEnd = scan(code, i + 1, limit, '={\n;');
    typeText = code.slice(i + 1, tEnd).trim();
    i = tEnd;
    while (i < limit && (m[i] === ' ' || m[i] === '\t' || m[i] === '\r')) i++;
  }
  let initializer: string | undefined;
  if (m[i] === '=') {
    const vEnd = exprEnd(code, i + 1, limit);
    initializer = code.slice(i + 1, vEnd).trim();
    i = vEnd;
  }
  let j = i;
  while (j < limit && isWs(m[j])) j++;
  let computed = false;
  if (m[j] === '{') {
    const first = WORD.exec(m.slice(j + 1, j + 64).trimStart())?.[0];
    computed = first !== 'willSet' && first !== 'didSet';
    i = closeOf(code, j, limit);
  }
  const type = typeText ? typeInfo(typeText) : inferType(initializer);
  return { prop: { name, type, initializer }, computed, end: i };
}

/** First depth-0 offset in `[from, limit)` holding one of `stops` (generics, brackets and parens nest). */
function scan(code: Code, from: number, limit: number, stops: string): number {
  const m = code.masked;
  let depth = 0;
  for (let i = from; i < limit; i++) {
    const c = m[i];
    if (c === '(' || c === '[' || c === '<') depth++;
    else if (c === ')' || c === ']' || (c === '>' && m[i - 1] !== '-')) depth = Math.max(0, depth - 1);
    else if (depth === 0 && stops.includes(c)) return i;
  }
  return limit;
}

/** End of an initializer expression: a depth-0 line break that does not continue the expression. */
function exprEnd(code: Code, from: number, limit: number): number {
  const m = code.masked;
  let depth = 0;
  for (let i = from; i < limit; i++) {
    const c = m[i];
    if (c === '{' && depth === 0) {
      const first = WORD.exec(m.slice(i + 1, i + 64).trimStart())?.[0];
      if (first === 'willSet' || first === 'didSet') return i;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth--;
    } else if (depth === 0 && (c === '\n' || c === ';')) {
      let p = i - 1;
      while (p >= from && isWs(m[p])) p--;
      if (p >= from && /[=+\-*/,.(&|?:]/.test(m[p])) continue;
      let q = i + 1;
      while (q < limit && isWs(m[q])) q++;
      if (c === '\n' && (m[q] === '.' || m[q] === '?' || m[q] === ':')) continue;
      return i;
    }
  }
  return limit;
}

function typeInfo(text: string): TypeInfo {
  let t = text.replace(/\s+/g, '').replace(/^(?:inout|some|any)\b/, '');
  let optional = false;
  for (;;) {
    if (/[?!]$/.test(t)) {
      optional = true;
      t = t.slice(0, -1);
      continue;
    }
    const opt = /^(?:Swift\.)?Optional<(.+)>$/.exec(t);
    if (opt) {
      optional = true;
      t = opt[1];
      continue;
    }
    break;
  }
  let array = false;
  const arr = /^\[([^:]+)\]$/.exec(t) ?? /^(?:Swift\.)?Array<(.+)>$/.exec(t);
  if (arr) {
    array = true;
    t = arr[1].replace(/[?!]$/, '');
  }
  const opaque = /[:(),\->]/.test(t) || t.startsWith('[');
  const base = opaque ? t : (t.replace(/<.*$/, '').split('.').pop() ?? '');
  return { base: /^[A-Za-z_]\w*$/.test(base) ? base : '', optional, array, opaque, text: t };
}

/** Type of an unannotated property from its initializer: `""` → String, `0` → Int, `Date()` → Date. */
function inferType(init: string | undefined): TypeInfo {
  const none: TypeInfo = { base: '', optional: false, array: false, opaque: false, text: '' };
  const s = init?.trim();
  if (!s) return none;
  if (stringValue(s) !== undefined) return { ...none, base: 'String' };
  if (boolValue(s) !== undefined) return { ...none, base: 'Bool' };
  if (numberValue(s) !== undefined) return { ...none, base: /\./.test(s) ? 'Double' : 'Int' };
  if (/^\[\s*\]$/.test(s)) return { ...none, array: true };
  const call = /^([A-Z]\w*)(?:\s*\(|\.\w+)/.exec(s); // `Date()`, `Date.now`, `UUID()`, `Status.active`
  return call ? { ...none, base: call[1] } : none;
}

/** `#Unique<User>([\.email], [\.first, \.last])` / `#Index<User>([\.name])`. */
function readMacro(code: Code, model: Model, at: number, end: number): number {
  const m = code.masked;
  const nm = /^#(Unique|Index)\b\s*(?:<[^>]*>)?\s*\(/.exec(m.slice(at, at + 200));
  if (!nm) {
    const other = /^#\w+/.exec(m.slice(at, at + 64));
    return at + (other ? other[0].length : 1);
  }
  const open = at + nm[0].length - 1;
  const close = code.closing(open);
  const groups: string[][] = [];
  for (const g of m.slice(open + 1, close < 0 ? end : close).matchAll(/\[/g)) {
    const gOpen = open + 1 + g.index;
    const cols = code
      .items(gOpen)
      .map((p) => keyPath(p.text)?.prop)
      .filter((x): x is string => !!x);
    if (cols.length) groups.push(cols);
  }
  (nm[1] === 'Unique' ? model.uniques : model.indexes).push(...groups);
  return close < 0 ? end : close + 1;
}

/** `\Post.author` → `{ type: 'Post', prop: 'author' }`, `\.email` → `{ prop: 'email' }`. */
function keyPath(text: string | undefined): { type?: string; prop: string } | undefined {
  const m = text ? /\\(?:([A-Za-z_][\w.]*?))?\.([A-Za-z_]\w*)\s*$/.exec(text.trim()) : null;
  return m ? { type: m[1]?.split('.').pop(), prop: m[2] } : undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Columns and relations
// ─────────────────────────────────────────────────────────────────────────────────────────────

interface Ctx {
  file: SourceFile;
  code: Code;
  byName: Map<string, Model>;
  valueTypes: Set<string>;
  result: ParseResult;
  columns: Map<Model, Column[]>;
}

function attr(p: Prop, name: string): Attr | undefined {
  return p.attrs.find((a) => a.name === name);
}

function argsOf(ctx: Ctx, a: Attr | undefined) {
  return a && a.open >= 0 ? ctx.code.args(a.open) : undefined;
}

function classify(ctx: Ctx, p: Prop): void {
  if (attr(p, 'Transient')) return;
  const attribute = argsOf(ctx, attr(p, 'Attribute'));
  const options = attribute ? attribute.positional.map((s) => s.text.trim()) : [];
  if (options.includes('.ephemeral')) return; // tracked in memory, never stored
  const relationship = attr(p, 'Relationship');
  const t = p.type;
  const target = t.base;
  const knownModel = !!target && ctx.byName.has(target);
  const valueType =
    !target || t.opaque || VALUE_TYPES.has(target) || (ctx.valueTypes.has(target) && !knownModel && !relationship);
  if (valueType) {
    addColumn(ctx, p, options.includes('.unique'));
    return;
  }
  const certain = !!relationship || knownModel;
  const rel = argsOf(ctx, relationship);
  const ruleText = (rel?.named.get('deleteRule') ?? rel?.positional.find((s) => /^\.\w+$/.test(s.text.trim())))?.text.trim();
  const onDelete = ruleText ? DELETE_RULES[ruleText.replace(/^\./, '')] : undefined;
  const inverse = inverseOf(ctx, p, keyPath(rel?.named.get('inverse')?.text)?.prop);
  const src = sourceRef(ctx.file, ctx.code.lineAt(p.at));
  const self = p.model.name;
  const push = (r: RawRelation) => ctx.result.relations.push(certain ? r : { ...r, speculative: true });

  if (!t.array) {
    if (inverse && !inverse.many) {
      // One-to-one: keep the key on one side only.
      if (!holdsKey(ctx, p, inverse)) {
        if (inverse.prop) return; // the inverse property (same file) declares it
        push({ from: { model: target }, fromColumns: [inverse.name], to: { model: self }, toColumns: [], cardinality: 'one-to-one', kind: 'orm', ...(onDelete ? { onDelete } : {}), source: src });
        return;
      }
    }
    addColumn(ctx, p, options.includes('.unique'));
    const r: RawRelation = {
      from: { model: self },
      fromColumns: [p.name],
      to: { model: target },
      toColumns: [],
      cardinality: inverse && !inverse.many ? 'one-to-one' : 'many-to-one',
      kind: 'orm',
      optional: t.optional,
      navigation: p.name,
      source: src,
    };
    const parentRule = inverse?.prop ? deleteRuleOf(ctx, inverse.prop) : undefined;
    if (parentRule) r.onDelete = parentRule;
    push(r);
    return;
  }

  if (inverse?.many) {
    if (inverse.prop && inverse.prop.order < p.order && inverse.prop.model !== p.model) return; // declared by the other side
    push({ from: { model: self }, fromColumns: [], to: { model: target }, toColumns: [], cardinality: 'many-to-many', kind: 'orm', navigation: p.name, source: src });
    return;
  }
  push({
    from: { model: self },
    fromColumns: [],
    to: { model: target },
    toColumns: inverse ? [inverse.name] : [],
    cardinality: 'one-to-many',
    kind: 'orm',
    navigation: p.name,
    ...(onDelete ? { onDelete } : {}),
    source: src,
  });
}

/** The inverse property of `p`: explicit (`inverse: \T.x`), declared on the other side, or the only candidate of a model of this file. */
function inverseOf(ctx: Ctx, p: Prop, explicit: string | undefined): { name: string; many: boolean; prop?: Prop } | undefined {
  const other = ctx.byName.get(p.type.base);
  if (explicit) {
    const prop = other?.props.find((x) => x.name === explicit);
    // In another file: a plural name (`posts`) is taken for a to-many side.
    return { name: explicit, many: prop ? prop.type.array : singularize(explicit) !== explicit, prop };
  }
  if (!other) return undefined;
  const pointing = other.props.filter((x) => x.type.base === p.model.name && x !== p);
  const declared = pointing.find((x) => keyPath(argsOf(ctx, attr(x, 'Relationship'))?.named.get('inverse')?.text)?.prop === p.name);
  const only = pointing.length === 1 && !(p.model === other) ? pointing[0] : undefined;
  const prop = declared ?? only;
  return prop ? { name: prop.name, many: prop.type.array, prop } : undefined;
}

/**
 * One-to-one pairs keep the key on one side: the required one, else the one the other side cascades
 * to, else the one without `@Relationship(inverse:)` (by convention declared on the parent), else
 * the first declared.
 */
function holdsKey(ctx: Ctx, p: Prop, inverse: { prop?: Prop }): boolean {
  const q = inverse.prop;
  if (!q) return false; // in another file: the side with `@Relationship(inverse:)` is the parent
  if (p.type.optional !== q.type.optional) return !p.type.optional;
  const cascades = (x: Prop) => deleteRuleOf(ctx, x) === 'CASCADE';
  if (cascades(p) !== cascades(q)) return cascades(q);
  const declares = (x: Prop) => !!argsOf(ctx, attr(x, 'Relationship'))?.named.get('inverse');
  if (declares(p) !== declares(q)) return declares(q);
  return p.order < q.order;
}

function deleteRuleOf(ctx: Ctx, p: Prop): string | undefined {
  const rel = argsOf(ctx, attr(p, 'Relationship'));
  const text = (rel?.named.get('deleteRule') ?? rel?.positional.find((s) => /^\.\w+$/.test(s.text.trim())))?.text.trim();
  return text ? DELETE_RULES[text.replace(/^\./, '')] : undefined;
}

function addColumn(ctx: Ctx, p: Prop, unique: boolean): void {
  const columns = ctx.columns.get(p.model)!;
  if (columns.some((c) => c.name === p.name)) return;
  const t = p.type;
  const col = column(p.name, t.opaque ? t.text : t.base, { nullable: t.optional, unique, source: sourceRef(ctx.file, ctx.code.lineAt(p.at)) });
  if (t.array) col.isArray = true;
  const def = defaultOf(p.initializer);
  if (def !== undefined) col.default = def;
  const doc = cleanComment(ctx.code.leadingComments(p.at).join('\n'));
  if (doc) col.comment = doc;
  columns.push(col);
}

function defaultOf(init: string | undefined): string | undefined {
  const s = init?.trim();
  if (!s || s === 'nil') return undefined;
  const str = stringValue(s);
  if (str !== undefined) return str;
  if (numberValue(s) !== undefined || boolValue(s) !== undefined || /^\.[A-Za-z_]\w*$/.test(s)) return s;
  return undefined;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Enums
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** `enum Status: String, Codable { case active, archived; case pending = "p" }` → case names. */
function findEnums(code: Code): { name: string; values: string[]; at: number }[] {
  const m = code.masked;
  const out: { name: string; values: string[]; at: number }[] = [];
  for (const mt of m.matchAll(/\benum\s+([A-Za-z_]\w*)[^{};]*\{/g)) {
    const open = mt.index + mt[0].length - 1;
    const close = code.closing(open);
    if (close < 0) continue;
    const values: string[] = [];
    let depth = 0;
    for (let i = open + 1; i < close; i++) {
      const c = m[i];
      if (c === '{' || c === '(' || c === '[') depth++;
      else if (c === '}' || c === ')' || c === ']') depth = Math.max(0, depth - 1);
      else if (depth === 0 && c === 'c' && /^case\b/.test(m.slice(i, i + 5)) && !/[\w.]/.test(m[i - 1] ?? '')) {
        let e = i + 4;
        let d = 0;
        for (; e < close; e++) {
          const x = m[e];
          if (x === '(' || x === '[' || x === '{') d++;
          else if (x === ')' || x === ']' || x === '}') d = Math.max(0, d - 1);
          else if (d === 0 && (x === '\n' || x === ';')) break;
        }
        for (const part of code.split(i + 4, e, ',')) {
          const id = /^`?([A-Za-z_]\w*)/.exec(part.text);
          if (id) values.push(id[1]);
        }
        i = e;
      }
    }
    if (values.length) out.push({ name: mt[1], values, at: mt.index });
  }
  return out;
}

function detect(file: SourceFile): boolean {
  const t = file.text;
  return t.includes('@Model') && /\bimport\s+SwiftData\b/.test(t);
}

export const swiftdataParser: SchemaParser = {
  kind: 'swiftdata',
  extensions: ['.swift'],
  detect,
  parse,
};
