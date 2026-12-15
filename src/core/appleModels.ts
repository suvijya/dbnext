/**
 * Cross-file rules for Apple platform models (Core Data, SwiftData), applied by `resolveSchema`
 * before anything is merged. Parsers see one file at a time; these rules need several:
 *  - Core Data: a `.xcdatamodeld` bundle keeps every model version (`Model.xcdatamodel`,
 *    `Model 2.xcdatamodel`…). Only the current one, named by the bundle's `.xccurrentversion` plist,
 *    describes the schema; without that plist the highest version number is used, with a warning.
 *  - SwiftData: `VersionedSchema` enums declare a `@Model` class once per schema version, often one
 *    file per version. Only the current declaration of each model is kept (`supersededDeclarations`).
 *  - SwiftData: the two sides of a relationship usually live in different files (one model per
 *    file). They are paired here the way the parser pairs them within one file (`inverse:` key path,
 *    else the only property of the other model pointing back), so the diagram does not depend on
 *    how the models are spread over files.
 *
 * Parsers hand over what these rules need in the `apple` field of their ParseResult
 * (`AppleParseResult`). It is removed here, and inputs are never mutated (the extension caches
 * parse results between scans).
 *
 * Pure TypeScript without Node APIs.
 */

import type { Column, FileResult, ParseResult, RawRelation, ScanWarning } from './model';
import { naturalCompare } from './naming';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Data handed over by the parsers
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A SwiftData relationship property whose target model is not declared in the same file. */
export interface SwiftSide {
  /** Index of the relation this property produced in `ParseResult.relations`. */
  relation: number;
  /** Index of the declaring model's entity in `ParseResult.entities`. */
  entity: number;
  model: string;
  /** Property name. */
  name: string;
  /** Element type: `Post` for `[Post]`, `User` for `User?`. */
  target: string;
  /** To-many (`[Post]`). */
  many: boolean;
  optional: boolean;
  /** ON DELETE of its own `deleteRule` (`CASCADE`…). */
  onDelete?: string;
  /** Property named by `@Relationship(inverse: \Target.prop)`. */
  inverse?: string;
  /** Column of a to-one property; missing from the entity when the parser left the key to the other side. */
  column?: Column;
  /** 0-based line of the property. */
  line: number;
}

export interface SwiftDataInfo {
  /** Enclosing type of each entity's `@Model` class (`SchemaV2`), `''` at top level. Same order as `entities`. */
  namespaces: string[];
  /** Entity index of the model that declared each relation. Same order as `relations`. */
  relationOwners: number[];
  /** Entity indexes of the models whose properties use each enum. Same order as `enums`. */
  enumUsers: number[][];
  /** `static var versionIdentifier = Schema.Version(2, 0, 0)` per namespace. */
  versions: Record<string, number[]>;
  /** Top-level `typealias Trip = SchemaV2.Trip`: model name → namespace. */
  aliases: Record<string, string>;
  /** `SchemaV1.Item` named by a typealias or a `models` list: keeps that declaration of an older schema. */
  qualified: string[];
  sides: SwiftSide[];
}

export interface AppleInfo {
  /** Core Data `.xccurrentversion`: `_XCCurrentVersionName` without `.xcdatamodel` (`Model 2`). */
  coreDataCurrentVersion?: string;
  swiftData?: SwiftDataInfo;
}

/** A ParseResult carrying data for the rules of this module (Core Data and SwiftData parsers only). */
export type AppleParseResult = ParseResult & { apple?: AppleInfo };

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Shared rules (also used by the SwiftData parser within one file)
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface ModelDeclaration {
  model: string;
  /** Enclosing type (`SchemaV2`), `''` at top level. */
  namespace: string;
  file: string;
  /** Position in the file (offset or line): later means declared later. */
  pos: number;
}

export interface VersionHints {
  versions: Readonly<Record<string, readonly number[]>>;
  aliases: Readonly<Record<string, string>>;
  qualified: readonly string[];
}

function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Indexes of `decls` that are older schema versions. For a model declared in several namespaces
 * the current declaration is the top-level class, else the one a top-level typealias points to
 * (`typealias Trip = SchemaV2.Trip`), else the one whose namespace has the highest
 * `versionIdentifier`, else the last declared. A namespace that only loses (an older
 * `VersionedSchema`) is dropped entirely: its other models were removed in the newer version,
 * unless a typealias or a `models` list names them (`SchemaV1.Item`).
 */
export function supersededDeclarations(decls: readonly ModelDeclaration[], hints: VersionHints): Set<number> {
  const dropped = new Set<number>();
  const byModel = new Map<string, number[]>();
  decls.forEach((d, i) => {
    const list = byModel.get(d.model);
    if (list) list.push(i);
    else byModel.set(d.model, [i]);
  });
  const version = (i: number) => (hasOwn(hints.versions, decls[i].namespace) ? hints.versions[decls[i].namespace] : undefined);
  const newer = (a: number, b: number): boolean => {
    const va = version(a);
    const vb = version(b);
    const v = va && vb ? compareVersions(va, vb) : 0;
    if (v) return v > 0;
    return (naturalCompare(decls[a].file, decls[b].file) || decls[a].pos - decls[b].pos) > 0;
  };
  const winners = new Set<string>();
  const losers = new Set<string>();
  for (const [model, idx] of byModel) {
    if (new Set(idx.map((i) => decls[i].namespace)).size < 2) continue;
    let keep: string;
    const alias = hasOwn(hints.aliases, model) ? hints.aliases[model] : undefined;
    if (idx.some((i) => !decls[i].namespace)) keep = '';
    else if (alias !== undefined && idx.some((i) => decls[i].namespace === alias)) keep = alias;
    else {
      const versioned = idx.filter((i) => version(i));
      const pool = versioned.length ? versioned : idx;
      keep = decls[pool.reduce((best, i) => (newer(i, best) ? i : best))].namespace;
    }
    for (const i of idx) {
      if (decls[i].namespace === keep) winners.add(keep);
      else {
        dropped.add(i);
        losers.add(decls[i].namespace);
      }
    }
  }
  if (!losers.size) return dropped;
  const named = new Set(hints.qualified);
  decls.forEach((d, i) => {
    if (dropped.has(i) || !losers.has(d.namespace) || winners.has(d.namespace)) return;
    if (named.has(`${d.namespace}.${d.model}`) || hints.aliases[d.model] === d.namespace) return;
    dropped.add(i);
  });
  return dropped;
}

/** The parts of a relationship side that decide which side of a one-to-one stores the key. */
export interface KeySide {
  optional: boolean;
  onDelete?: string;
  inverse?: string;
}

/**
 * Whether `p` stores the key of the one-to-one pair `p` / `q` (SwiftData): the required side, else
 * the side the other one cascades to, else the side without `@Relationship(inverse:)` (by convention
 * declared on the parent), else the first declared.
 */
export function swiftHoldsKey(p: KeySide, q: KeySide, pFirst: boolean): boolean {
  if (p.optional !== q.optional) return !p.optional;
  const cascades = (x: KeySide) => x.onDelete === 'CASCADE';
  if (cascades(p) !== cascades(q)) return cascades(q);
  if (!!p.inverse !== !!q.inverse) return !!q.inverse;
  return pFirst;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Resolver hook
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Applies the Core Data and SwiftData cross-file rules; returns `results` itself when they do not apply. */
export function applyAppleModelRules(results: readonly FileResult[], warnings: ScanWarning[]): readonly FileResult[] {
  if (!results.some((r) => r.kind === 'coredata' || r.kind === 'swiftdata')) return results;
  return swiftDataAcrossFiles(selectCoreDataVersions(results, warnings));
}

const CONTENTS = /^(.*\.xcdatamodeld)\/([^/]+)\.xcdatamodel\/contents$/i;
const CURRENT_VERSION = /^(.*\.xcdatamodeld)\/\.xccurrentversion$/i;

/** `Model` → 1, `Model 2` → 2 (Xcode names new versions `<Name> <n>`). */
function versionNumber(name: string): number {
  const m = /(\d+)\s*$/.exec(name);
  return m ? Number(m[1]) : 1;
}

/** Keeps the current version of each `.xcdatamodeld` bundle (every version is a `contents` file). */
function selectCoreDataVersions(results: readonly FileResult[], warnings: ScanWarning[]): readonly FileResult[] {
  const bundles = new Map<string, { versions: Map<string, number[]>; current?: string; plist?: string }>();
  const bundle = (path: string) => {
    const key = path.toLowerCase();
    let b = bundles.get(key);
    if (!b) bundles.set(key, (b = { versions: new Map() }));
    return b;
  };
  results.forEach((r, i) => {
    if (r.kind !== 'coredata') return;
    const m = CONTENTS.exec(r.file);
    if (m) {
      const versions = bundle(m[1]).versions;
      versions.set(m[2], [...(versions.get(m[2]) ?? []), i]);
      return;
    }
    const p = CURRENT_VERSION.exec(r.file);
    const current = (r.result as AppleParseResult).apple?.coreDataCurrentVersion;
    if (p && current) Object.assign(bundle(p[1]), { current, plist: r.file });
  });
  const drop = new Set<number>();
  for (const b of bundles.values()) {
    if (b.versions.size < 2) continue;
    const names = [...b.versions.keys()];
    let keep = b.current !== undefined ? names.find((n) => n === b.current) ?? names.find((n) => n.toLowerCase() === b.current!.toLowerCase()) : undefined;
    if (keep === undefined) {
      keep = names.reduce((best, n) => {
        const d = versionNumber(n) - versionNumber(best) || naturalCompare(n, best);
        return d > 0 ? n : best;
      });
      const file = results[b.versions.get(keep)![0]].file;
      const bundleName = file.split('/').slice(-3, -2)[0];
      warnings.push({
        file: b.plist ?? file,
        message:
          b.current !== undefined
            ? `Core Data model ${bundleName}: the current version "${b.current}" named by .xccurrentversion was not found; showing the highest version, "${keep}".`
            : `Core Data model ${bundleName} has ${names.length} versions but no .xccurrentversion file; showing the highest version, "${keep}".`,
      });
    }
    for (const [name, idx] of b.versions) if (name !== keep) for (const i of idx) drop.add(i);
  }
  return drop.size ? results.filter((_, i) => !drop.has(i)) : results;
}

interface Side extends SwiftSide {
  /** Index of the file result. */
  at: number;
  path: string;
}

interface FileEdit {
  dropEntities: Set<number>;
  /** Relation index → replacement (`undefined` removes it). */
  relations: Map<number, RawRelation | undefined>;
  /** Entity index → columns it must have / must not have. */
  addColumns: Map<number, Column[]>;
  removeColumns: Map<number, Set<string>>;
}

/** SwiftData info of a result when it is consistent with the result (indexes line up), else undefined. */
function swiftInfo(r: FileResult): SwiftDataInfo | undefined {
  const info = r.kind === 'swiftdata' ? (r.result as AppleParseResult).apple?.swiftData : undefined;
  if (!info) return undefined;
  const res = r.result;
  const ok =
    info.namespaces.length === (res.entities?.length ?? 0) &&
    info.relationOwners.length === (res.relations?.length ?? 0) &&
    info.enumUsers.length === (res.enums?.length ?? 0);
  return ok ? info : undefined;
}

function swiftDataAcrossFiles(results: readonly FileResult[]): FileResult[] {
  const infos = results.map(swiftInfo);
  const edits = new Map<number, FileEdit>();
  const edit = (at: number): FileEdit => {
    let e = edits.get(at);
    if (!e) edits.set(at, (e = { dropEntities: new Set(), relations: new Map(), addColumns: new Map(), removeColumns: new Map() }));
    return e;
  };

  // 1. Older schema versions declared in other files.
  const decls: (ModelDeclaration & { at: number; entity: number })[] = [];
  const hints: { versions: Record<string, number[]>; aliases: Record<string, string>; qualified: string[] } = { versions: {}, aliases: {}, qualified: [] };
  results.forEach((r, at) => {
    if (r.kind !== 'swiftdata') return;
    const info = infos[at];
    (r.result.entities ?? []).forEach((e, entity) => {
      decls.push({ model: e.modelName ?? e.name, namespace: info?.namespaces[entity] ?? '', file: r.file, pos: e.source?.line ?? 0, at, entity });
    });
    if (!info) return;
    for (const [ns, v] of Object.entries(info.versions)) if (!hasOwn(hints.versions, ns)) hints.versions[ns] = v;
    for (const [model, ns] of Object.entries(info.aliases)) if (!hasOwn(hints.aliases, model)) hints.aliases[model] = ns;
    for (const q of info.qualified) hints.qualified.push(q);
  });
  for (const i of supersededDeclarations(decls, hints)) edit(decls[i].at).dropEntities.add(decls[i].entity);
  const dropped = (at: number, entity: number) => !!edits.get(at)?.dropEntities.has(entity);

  // 2. Relationship sides declared in different files.
  const models = new Set(decls.filter((d) => !dropped(d.at, d.entity)).map((d) => d.model));
  const sides: Side[] = [];
  infos.forEach((info, at) => {
    for (const s of info?.sides ?? []) {
      if (!dropped(at, s.entity) && models.has(s.model) && models.has(s.target) && results[at].result.relations[s.relation]) {
        sides.push({ ...s, at, path: results[at].file });
      }
    }
  });
  if (sides.length) pairSides(sides, results, edit);
  return results.map((r, at) => applyEdit(r, infos[at], edits.get(at)));
}

function pairSides(sides: Side[], results: readonly FileResult[], edit: (at: number) => FileEdit): void {
  const order = (a: Side, b: Side) => naturalCompare(a.path, b.path) || a.line - b.line;
  sides.sort(order);
  const byOwner = new Map<string, Side[]>();
  for (const s of sides) byOwner.set(s.model, [...(byOwner.get(s.model) ?? []), s]);

  // Same choice as the parser within one file: the property named by `inverse:`, else the property
  // of the other model that names this one as its inverse, else its only property pointing back.
  const inverseOf = (p: Side): Side | undefined => {
    const others = byOwner.get(p.target) ?? [];
    if (p.inverse) return others.find((x) => x.name === p.inverse && x.target === p.model);
    const pointing = others.filter((x) => x.target === p.model);
    return pointing.find((x) => x.inverse === p.name) ?? (pointing.length === 1 ? pointing[0] : undefined);
  };
  const source = (s: Side) => results[s.at].result.relations[s.relation].source;
  const replace = (s: Side, r: RawRelation | undefined) => edit(s.at).relations.set(s.relation, r);
  const ensureColumn = (s: Side) => {
    if (!s.column) return;
    const e = edit(s.at);
    e.addColumns.set(s.entity, [...(e.addColumns.get(s.entity) ?? []), s.column]);
  };

  const done = new Set<Side>();
  for (const p of sides) {
    if (done.has(p)) continue;
    const q = inverseOf(p);
    if (!q || done.has(q) || inverseOf(q) !== p) continue;
    done.add(p);
    done.add(q);
    if (p.many && q.many) {
      // `p` is declared first (sides are sorted): the parser emits the pair from the first side.
      replace(p, { from: { model: p.model }, fromColumns: [], to: { model: p.target }, toColumns: [], cardinality: 'many-to-many', kind: 'orm', navigation: p.name, source: source(p) });
      replace(q, undefined);
    } else if (p.many || q.many) {
      const [many, one] = p.many ? [p, q] : [q, p];
      ensureColumn(one);
      replace(one, {
        from: { model: one.model },
        fromColumns: [one.name],
        to: { model: one.target },
        toColumns: [],
        cardinality: 'many-to-one',
        kind: 'orm',
        optional: one.optional,
        navigation: one.name,
        ...(many.onDelete ? { onDelete: many.onDelete } : {}),
        source: source(one),
      });
      replace(many, {
        from: { model: many.model },
        fromColumns: [],
        to: { model: many.target },
        toColumns: [one.name],
        cardinality: 'one-to-many',
        kind: 'orm',
        navigation: many.name,
        ...(many.onDelete ? { onDelete: many.onDelete } : {}),
        source: source(many),
      });
    } else {
      const [holder, other] = swiftHoldsKey(p, q, true) ? [p, q] : [q, p];
      ensureColumn(holder);
      replace(holder, {
        from: { model: holder.model },
        fromColumns: [holder.name],
        to: { model: holder.target },
        toColumns: [],
        cardinality: 'one-to-one',
        kind: 'orm',
        optional: holder.optional,
        navigation: holder.name,
        ...(other.onDelete ? { onDelete: other.onDelete } : {}),
        source: source(holder),
      });
      replace(other, undefined);
      const e = edit(other.at);
      e.removeColumns.set(other.entity, new Set([...(e.removeColumns.get(other.entity) ?? []), other.name]));
    }
  }
}

/** Inserts `c` before the first column declared after it (columns keep property order). */
function insertColumn(columns: Column[], c: Column): Column[] {
  const line = c.source?.line;
  const i = line === undefined ? -1 : columns.findIndex((x) => x.source !== undefined && x.source.line > line);
  return i < 0 ? [...columns, c] : [...columns.slice(0, i), c, ...columns.slice(i)];
}

/** A copy of `r` with the edit applied and the hand-over data removed (`r` itself when there is nothing to do). */
function applyEdit(r: FileResult, info: SwiftDataInfo | undefined, e: FileEdit | undefined): FileResult {
  const res = r.result as AppleParseResult;
  if (!res.apple && !e) return r;
  const { apple: _apple, ...rest } = res;
  if (!e) return { ...r, result: rest };
  const entities = (res.entities ?? []).flatMap((ent, i) => {
    if (e.dropEntities.has(i)) return [];
    const add = e.addColumns.get(i);
    const remove = e.removeColumns.get(i);
    if (!add && !remove) return [ent];
    let columns = remove ? ent.columns.filter((c) => !remove.has(c.name)) : ent.columns;
    for (const c of add ?? []) if (!columns.some((x) => x.name === c.name)) columns = insertColumn(columns, { ...c });
    return [{ ...ent, columns }];
  });
  const relations = (res.relations ?? []).flatMap((rel, i) => {
    const owner = info?.relationOwners[i];
    if (owner !== undefined && e.dropEntities.has(owner)) return [];
    if (e.relations.has(i)) {
      const next = e.relations.get(i);
      return next ? [next] : [];
    }
    return [rel];
  });
  const enums = (res.enums ?? []).filter((_, i) => {
    const users = info?.enumUsers[i];
    return !users?.length || users.some((u) => !e.dropEntities.has(u));
  });
  return { ...r, result: { ...rest, entities, relations, enums } };
}
