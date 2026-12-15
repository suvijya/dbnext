/**
 * Core Data model parser (`Model.xcdatamodeld/Model.xcdatamodel/contents`, an XML file without an
 * extension; see `SchemaParser.extensions`).
 *
 * Reads `<entity name representedClassName parentEntity isAbstract>` with their `<attribute>`s
 * (`attributeType`, `optional`, `defaultValueString`, `transient`, `derived`, legacy `indexed`),
 * `<relationship>`s (`destinationEntity`, `toMany`, `optional`, `inverseName`, `deletionRule`),
 * `<fetchIndex>` / legacy `<compoundIndexes>` and `<uniquenessConstraints>`.
 *
 * Entity names are used as table and model names: the SQLite store's `ZENTITY` / `Z_PK` naming is an
 * implementation detail and not emulated. What is emulated is the store layout that matters for an
 * ER diagram:
 *  - a to-one relationship is a column named after the relationship on its entity (the store's
 *    `ZAUTHOR`); its type is the destination entity, since the stored key is Core Data's own
 *  - a relationship and its inverse are ONE relation: to-one + to-many is many-to-one from the to-one
 *    side, to-one on both sides is one-to-one (the key sits on the required / cascaded-to side),
 *    to-many on both sides is many-to-many
 *  - `deletionRule` of the parent side becomes ON DELETE (Cascade, Nullify → SET NULL, Deny →
 *    RESTRICT, No Action)
 *  - sub-entities (`parentEntity`) live in the table of their root entity, like Core Data's single
 *    table per entity hierarchy, whether the parent is `abstract` or not
 * `usesScalarValueType` only changes the generated Swift / Objective-C property type, not storage.
 *
 * A versioned model (`Model.xcdatamodeld/Model.xcdatamodel`, `Model 2.xcdatamodel`…) has one
 * `contents` file per version. The bundle's `.xccurrentversion` plist is read too: it names the
 * current version, and the resolver keeps only that one (see core/appleModels.ts).
 *
 * Pure, synchronous TypeScript — no Node APIs. Never throws.
 */

import type { AppleParseResult } from '../core/appleModels';
import type { Column, IndexDef, ParseResult, RawEntity, RawRelation, SourceFile } from '../core/model';
import { shortName } from '../core/naming';
import { column, sourceRef, type SchemaParser } from '../core/parser';
import { kids, parseXml, type XmlNode } from './shared/xmltree';

const DELETE_RULES: Readonly<Record<string, string>> = {
  Cascade: 'CASCADE',
  Nullify: 'SET NULL',
  Deny: 'RESTRICT',
  'No Action': 'NO ACTION',
};

const yes = (v: string | undefined): boolean => v === 'YES' || v === 'true' || v === '1';

interface Rel {
  node: XmlNode;
  owner: Ent;
  name: string;
  dest: string;
  toMany: boolean;
  optional: boolean;
  inverseName?: string;
  deletionRule?: string;
  /** Document order, to process each relationship / inverse pair once. */
  order: number;
}

interface Ent {
  node: XmlNode;
  name: string;
  parent?: string;
  rels: Rel[];
}

const CURRENT_VERSION_FILE = /(?:^|\/)\.xccurrentversion$/i;
const XML_ENTITIES: Readonly<Record<string, string>> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

/** `.xcdatamodeld/.xccurrentversion`: `<key>_XCCurrentVersionName</key><string>Model 2.xcdatamodel</string>`. */
function parseCurrentVersion(file: SourceFile): ParseResult {
  const result: AppleParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const text = file.text.replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ' '));
  const m = /<key>\s*_XCCurrentVersionName\s*<\/key>\s*<string>([^<]*)<\/string>/.exec(text);
  const name = m?.[1]
    .replace(/&(lt|gt|amp|quot|apos);/g, (_x, e: string) => XML_ENTITIES[e] ?? '')
    .trim()
    .replace(/\.xcdatamodel$/i, '');
  if (!m || !name) return result;
  const line = text.slice(0, m.index).split('\n').length - 1;
  // The engine hint keeps the result (parse results without output are dropped); the version goes to the resolver.
  result.engines = [{ engine: 'sqlite', line, detail: `Core Data model, current version "${name}"` }];
  result.apple = { coreDataCurrentVersion: name };
  return result;
}

function parse(file: SourceFile): ParseResult {
  if (CURRENT_VERSION_FILE.test(file.path)) return parseCurrentVersion(file);
  const result: ParseResult = { origin: 'definition', entities: [], relations: [], enums: [] };
  const root = parseXml(file.text);
  const model = root.children.find((c) => c.name === 'model');
  if (!model) return result;

  const ents: Ent[] = [];
  const byName = new Map<string, Ent>();
  let order = 0;
  for (const node of kids(model, 'entity')) {
    const name = node.attrs.name?.trim();
    if (!name || byName.has(name)) continue;
    const ent: Ent = { node, name, parent: node.attrs.parentEntity?.trim() || undefined, rels: [] };
    for (const r of kids(node, 'relationship')) {
      const rn = r.attrs.name?.trim();
      const dest = r.attrs.destinationEntity?.trim();
      if (!rn || !dest || yes(r.attrs.transient)) continue;
      ent.rels.push({
        node: r,
        owner: ent,
        name: rn,
        dest,
        toMany: yes(r.attrs.toMany),
        optional: yes(r.attrs.optional),
        inverseName: r.attrs.inverseName?.trim() || undefined,
        deletionRule: r.attrs.deletionRule,
        order: order++,
      });
    }
    ents.push(ent);
    byName.set(name, ent);
  }
  if (!ents.length) return result;

  /** The inverse of `r` when both sides agree (searched on the destination and its parents). */
  const inverseOf = (r: Rel): Rel | undefined => {
    if (!r.inverseName) return undefined;
    const seen = new Set<string>();
    for (let e = byName.get(r.dest); e && !seen.has(e.name); e = e.parent ? byName.get(e.parent) : undefined) {
      seen.add(e.name);
      const inv = e.rels.find((x) => x.name === r.inverseName);
      if (inv) return !inv.inverseName || inv.inverseName === r.name ? inv : undefined;
    }
    return undefined;
  };

  /** Whether the to-one `r` stores the key (one-to-one pairs keep it on one side only). */
  const holdsKey = (r: Rel, inv: Rel | undefined): boolean => {
    if (r.toMany) return false;
    if (!inv || inv === r || inv.toMany) return true;
    if (!r.optional !== !inv.optional) return !r.optional; // the required side depends on the other
    const cascadeHere = inv.deletionRule === 'Cascade';
    const cascadeThere = r.deletionRule === 'Cascade';
    if (cascadeHere !== cascadeThere) return cascadeHere; // deleting the other side deletes this one
    return r.order < inv.order;
  };

  const children = new Map<string, string[]>();
  for (const e of ents) if (e.parent && byName.has(e.parent)) children.set(e.parent, [...(children.get(e.parent) ?? []), e.name]);

  for (const e of ents) {
    const line = e.node.line;
    const columns: Column[] = [];
    const add = (c: Column) => {
      if (!columns.some((x) => x.name === c.name)) columns.push(c);
    };
    for (const a of kids(e.node, 'attribute')) for (const c of attributeColumn(file, a)) add(c);
    for (const r of e.rels) {
      if (!holdsKey(r, inverseOf(r))) continue;
      add(column(r.name, r.dest, { nullable: r.optional, source: sourceRef(file, r.node.line) }));
    }
    const entity: RawEntity = {
      name: e.name,
      kind: 'table',
      modelName: e.name,
      nameCertainty: 2, // the entity name, by design
      columns,
      engine: 'sqlite',
      source: sourceRef(file, line),
    };
    const indexes = entityIndexes(file, e.node, columns);
    if (indexes.length) entity.indexes = indexes;
    const notes: string[] = [];
    const cls = shortName(e.node.attrs.representedClassName ?? ''); // `.Book` / `MyApp.Book` → `Book`
    if (cls && cls !== e.name && cls !== 'NSManagedObject') notes.push(`Class ${cls}.`);
    if (yes(e.node.attrs.isAbstract) || yes(e.node.attrs.abstract)) notes.push('Abstract entity.');
    const subs = children.get(e.name);
    if (subs?.length) notes.push(`Sub-entities ${subs.join(', ')} are stored in this table.`);
    if (notes.length) entity.comment = notes.join(' ');
    if (e.parent && byName.has(e.parent)) {
      entity.extends = [e.parent];
      entity.sharedTable = true; // Core Data stores a whole entity hierarchy in its root's table
    }
    result.entities.push(entity);
  }

  const done = new Set<Rel>();
  for (const e of ents) {
    for (const r of e.rels) {
      if (done.has(r)) continue;
      const inv = inverseOf(r);
      done.add(r);
      if (inv) done.add(inv);
      const rel = relationOf(file, r, inv, holdsKey);
      if (rel) result.relations.push(rel);
    }
  }

  result.engines = [{ engine: 'sqlite', line: model.line, detail: 'Core Data model (SQLite store)' }];
  return result;
}

function relationOf(file: SourceFile, r: Rel, inv: Rel | undefined, holdsKey: (r: Rel, inv: Rel | undefined) => boolean): RawRelation | undefined {
  // Describe the pair from the side that stores the key, whichever was declared first.
  let holder: Rel | undefined;
  let other: Rel | undefined;
  if (holdsKey(r, inv)) [holder, other] = [r, inv];
  else if (inv && inv !== r && holdsKey(inv, r)) [holder, other] = [inv, r];
  if (holder) {
    const rel: RawRelation = {
      from: { model: holder.owner.name },
      fromColumns: [holder.name],
      to: { model: holder.dest },
      toColumns: [],
      cardinality: other && !other.toMany ? 'one-to-one' : 'many-to-one',
      kind: 'orm',
      optional: holder.optional,
      navigation: holder.name,
      source: sourceRef(file, holder.node.line),
    };
    const onDelete = other?.deletionRule ? DELETE_RULES[other.deletionRule] : undefined;
    if (onDelete) rel.onDelete = onDelete;
    return rel;
  }
  if (!r.toMany) return undefined;
  if (inv?.toMany) {
    return {
      from: { model: r.owner.name },
      fromColumns: [],
      to: { model: r.dest },
      toColumns: [],
      cardinality: 'many-to-many',
      kind: 'orm',
      navigation: r.name,
      source: sourceRef(file, r.node.line),
    };
  }
  // To-many without an inverse: the destination rows belong to this entity, key unknown.
  return {
    from: { model: r.owner.name },
    fromColumns: [],
    to: { model: r.dest },
    toColumns: [],
    cardinality: 'one-to-many',
    kind: 'orm',
    navigation: r.name,
    source: sourceRef(file, r.node.line),
  };
}

/** The column of an `<attribute>` (none for transient attributes, which are never stored). */
function attributeColumn(file: SourceFile, a: XmlNode): Column[] {
  const name = a.attrs.name?.trim();
  if (!name || yes(a.attrs.transient)) return [];
  const base = a.attrs.attributeType ?? '';
  const custom = a.attrs.customClassName?.trim();
  const col = column(name, custom && base === 'Transformable' ? `Transformable(${custom})` : base, {
    nullable: yes(a.attrs.optional),
    source: sourceRef(file, a.line),
  });
  const def = a.attrs.defaultValueString;
  if (def !== undefined) col.default = def;
  if (yes(a.attrs.derived)) col.generated = true; // computed by Core Data from derivationExpression
  return [col];
}

function entityIndexes(file: SourceFile, node: XmlNode, columns: Column[]): IndexDef[] {
  const out: IndexDef[] = [];
  for (const fi of kids(node, 'fetchIndex')) {
    const cols = kids(fi, 'fetchIndexElement')
      .map((x) => x.attrs.property?.trim() ?? '')
      .filter(Boolean);
    if (cols.length) out.push({ ...(fi.attrs.name ? { name: fi.attrs.name } : {}), columns: cols, unique: false, source: sourceRef(file, fi.line) });
  }
  for (const group of kids(node, 'compoundIndexes')) {
    for (const ci of kids(group, 'compoundIndex')) {
      const cols = kids(ci, 'index')
        .map((x) => x.attrs.value?.trim() ?? '')
        .filter(Boolean);
      if (cols.length) out.push({ columns: cols, unique: false, source: sourceRef(file, ci.line) });
    }
  }
  for (const a of kids(node, 'attribute')) {
    if (yes(a.attrs.indexed) && a.attrs.name && !yes(a.attrs.transient)) out.push({ columns: [a.attrs.name], unique: false, source: sourceRef(file, a.line) });
  }
  for (const group of kids(node, 'uniquenessConstraints')) {
    for (const uc of kids(group, 'uniquenessConstraint')) {
      const cols = kids(uc, 'constraint')
        .map((x) => x.attrs.value?.trim() ?? '')
        .filter(Boolean);
      if (!cols.length) continue;
      out.push({ columns: cols, unique: true, source: sourceRef(file, uc.line) });
      if (cols.length === 1) {
        const c = columns.find((x) => x.name === cols[0]);
        if (c) c.unique = true;
      }
    }
  }
  return out;
}

function detect(file: SourceFile): boolean {
  const t = file.text;
  if (CURRENT_VERSION_FILE.test(file.path)) return t.includes('_XCCurrentVersionName');
  return t.includes('<model') && t.includes('<entity');
}

export const coredataParser: SchemaParser = {
  kind: 'coredata',
  // `contents` and `.xccurrentversion` have no extension; `filePatterns` keeps every other extension-less file out.
  extensions: [''],
  filePatterns: ['**/*.xcdatamodel/contents', '**/*.xcdatamodeld/.xccurrentversion'],
  detect,
  parse,
};
